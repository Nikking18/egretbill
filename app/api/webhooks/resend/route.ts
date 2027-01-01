import { eq } from 'drizzle-orm';
import { ensureDbReady } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import {
  countRecentBounces,
  verifyResendWebhookSignature,
} from '../../../../lib/server/delivery';
import {
  forwardInboundSupportEmail,
  getResendClient,
  hasInboundRoutingPrefixRecipient,
  withResendTimeout,
} from '../../../../lib/server/email';
import {
  handleArInboundEmailReply,
  handleBillInboundEmail,
  parseInboundRoutingAddress,
  type InboundBillAttachmentMeta,
} from '../../../../lib/server/inboundRouting';
import {
  ApiError,
  handleApiError,
  jsonNoStore,
  readRequestTextWithLimit,
  resolveAppOrigin,
} from '../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../lib/server/rateLimit';
import {
  claimWebhookEvent,
  finalizeWebhookEvent,
  getLastProcessedEventTimestamp,
  hashWebhookFallbackId,
  isStaleEventTimestamp,
  parseSvixTimestamp,
  sanitizeErrorForLog,
} from '../../../../lib/server/webhooks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_RESEND_WEBHOOK_BYTES = 262_144;

const DELIVERY_STATUS_RANK: Record<string, number> = {
  sent: 1,
  delivered: 2,
  opened: 3,
  bounced: 4,
  complained: 5,
  failed: 4,
};

interface ResendWebhookPayload {
  type?: string;
  data?: {
    email_id?: string;
    from?: string;
    to?: string[];
    subject?: string;
    bounce?: { message?: string };
    tags?: Record<string, string> | Array<{ name?: string; value?: string }>;
  };
}

function extractTagCategory(
  tags: NonNullable<ResendWebhookPayload['data']>['tags']
): string | null {
  if (!tags) return null;
  if (Array.isArray(tags)) {
    for (const item of tags) {
      if (item?.name === 'category' && typeof item.value === 'string') {
        return item.value.trim();
      }
    }
    return null;
  }
  if (typeof tags === 'object') {
    const val = (tags as Record<string, unknown>).category;
    return typeof val === 'string' ? val.trim() : null;
  }
  return null;
}

function mapResendEventToStatus(
  type: string
): 'delivered' | 'opened' | 'bounced' | 'complained' | null {
  switch (type) {
    case 'email.delivered':
      return 'delivered';
    case 'email.opened':
      return 'opened';
    case 'email.bounced':
      return 'bounced';
    case 'email.complained':
      return 'complained';
    default:
      return null;
  }
}

export async function POST(req: Request) {
  try {
    await enforceRateLimit({
      key: `wh:resend:${ipRateLimitIdentifier(req)}`,
      limit: 300,
      windowSeconds: 60,
      req,
    });
  } catch (err) {
    return handleApiError(err);
  }

  let rawBody: string;
  try {
    rawBody = await readRequestTextWithLimit(
      req,
      MAX_RESEND_WEBHOOK_BYTES,
      'Webhook payload is too large.'
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return handleApiError(err);
    }
    return jsonNoStore({ error: 'invalid_body' }, 400);
  }

  const svixId = req.headers.get('svix-id');
  const svixTimestamp = req.headers.get('svix-timestamp');
  const svixSignature = req.headers.get('svix-signature');
  const rawSecret = process.env.RESEND_WEBHOOK_SECRET;
  const secret = rawSecret?.trim() ?? '';
  const secretBase64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const hasValidSecret = secret.length > 0 && Buffer.from(secretBase64, 'base64').length > 0;
  const allowUnsignedTest =
    rawSecret === undefined &&
    process.env.NODE_ENV === 'test' &&
    process.env.VITEST === 'true' &&
    !process.env.VERCEL_ENV &&
    process.env.REQUIRE_WEBHOOK_SIGNATURE_IN_TESTS !== 'true';

  if ((rawSecret !== undefined && !hasValidSecret) || (!hasValidSecret && !allowUnsignedTest)) {
    return jsonNoStore({ error: 'webhook_not_configured' }, 503);
  }
  if (!svixId || !svixTimestamp || !svixSignature) {
    return jsonNoStore({ error: 'missing_signature' }, 400);
  }
  if (hasValidSecret) {
    const valid = verifyResendWebhookSignature({
      rawBody,
      svixId,
      svixTimestamp,
      svixSignature,
      secret,
    });
    if (!valid) {
      return jsonNoStore({ error: 'invalid_signature' }, 400);
    }
  }

  let payload: ResendWebhookPayload;
  try {
    const rawParsed = JSON.parse(rawBody) as unknown;
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return jsonNoStore({ error: 'invalid_json' }, 400);
    }
    payload = rawParsed as ResendWebhookPayload;
  } catch {
    return jsonNoStore({ error: 'invalid_json' }, 400);
  }

  const emailId = payload.data?.email_id;
  const eventType = payload.type || 'unknown';
  const providerEventId = svixId?.trim() || hashWebhookFallbackId('resend', rawBody);
  const eventTimestamp = parseSvixTimestamp(svixTimestamp);
  const db = await ensureDbReady();
  const now = new Date();

  // Durable Postgres-backed webhook deduplication (no Redis dependency; retries allowed after 'failed').
  const claim = await claimWebhookEvent(
    {
      provider: 'resend',
      providerEventId,
      eventType,
      eventTimestamp,
      signatureValid: true,
      payloadSummary: {
        eventType,
        ...(emailId ? { emailId } : {}),
        recipientCount: Array.isArray(payload.data?.to) ? payload.data.to.length : 0,
        hasBounceMessage: Boolean(payload.data?.bounce?.message),
      },
      now,
    },
    db
  );

  if (!claim.claimed) {
    return jsonNoStore({ received: true, duplicate: true, status: 'ignored_dup' });
  }

  // Route signed Autopilot inbound addresses (ar+{slug}.{hmac}@mail.egretbill.com)
  // while leaving support@egretbill.com forwarding completely untouched.
  if (payload.type === 'email.received' && emailId) {
    const recipients = Array.isArray(payload.data?.to) ? payload.data.to : [];
    const routing = parseInboundRoutingAddress(recipients);

    if (routing?.kind === 'ar') {
      try {
        const apiKey = process.env.RESEND_API_KEY?.trim();
        if (!apiKey) {
          await finalizeWebhookEvent(
            claim.event.id,
            'failed',
            { lastError: 'resend_api_key_missing', processedAt: now },
            db
          );
          return jsonNoStore({ error: 'resend_not_configured' }, 503);
        }
        const resend = getResendClient(apiKey);
        const inbound = await withResendTimeout(
          resend.emails.receiving.get(emailId),
          'emails.receiving.get'
        );
        if (inbound.error || !inbound.data) {
          throw new Error(
            `Failed to fetch inbound AR reply ${emailId}: ${inbound.error?.message ?? 'empty response'}`
          );
        }
        const emailData = inbound.data as {
          from?: string;
          subject?: string;
          text?: string | null;
          html?: string | null;
          headers?: Record<string, string | string[] | undefined> | Array<{ name?: string; value?: string }> | null;
        };
        const handled = await handleArInboundEmailReply(db, {
          routing,
          emailId,
          from: emailData.from || payload.data?.from || '',
          subject: emailData.subject || payload.data?.subject || '',
          text: emailData.text,
          html: emailData.html,
          headers: emailData.headers ?? null,
          now,
        });
        await finalizeWebhookEvent(
          claim.event.id,
          'processed',
          { organizationId: handled.organizationId ?? null, processedAt: now },
          db
        );
        return jsonNoStore({ received: true, routed: 'ar_auto_pause', ...handled });
      } catch (err) {
        const msg = sanitizeErrorForLog(err);
        console.error('[resend-inbound][ar] processing failed:', msg);
        await finalizeWebhookEvent(
          claim.event.id,
          'failed',
          { lastError: msg, processedAt: now },
          db
        ).catch((finErr) => {
          console.error('[resend-inbound][ar] finalize failed:', sanitizeErrorForLog(finErr));
        });
        return jsonNoStore({ error: 'ar_reply_failed' }, 500);
      }
    }

    if (routing?.kind === 'bill') {
      if (
        process.env.AUTOPILOT_GLOBAL_KILL === 'true' ||
        process.env.AUTOPILOT_DISABLE_INBOUND === 'true'
      ) {
        await finalizeWebhookEvent(claim.event.id, 'processed', { processedAt: now }, db);
        return jsonNoStore({ received: true, routed: 'bill_inbound', skipped: 'kill_switch' });
      }
      try {
        const apiKey = process.env.RESEND_API_KEY?.trim();
        if (!apiKey) {
          await finalizeWebhookEvent(
            claim.event.id,
            'failed',
            { lastError: 'resend_api_key_missing', processedAt: now },
            db
          );
          return jsonNoStore({ error: 'resend_not_configured' }, 503);
        }
        const resend = getResendClient(apiKey);
        const inbound = await withResendTimeout(
          resend.emails.receiving.get(emailId),
          'emails.receiving.get'
        );
        if (inbound.error || !inbound.data) {
          throw new Error(
            `Failed to fetch inbound bill email ${emailId}: ${inbound.error?.message ?? 'empty response'}`
          );
        }
        const emailData = inbound.data as {
          from?: string;
          subject?: string;
          text?: string | null;
          html?: string | null;
          headers?: Record<string, string | string[] | undefined> | Array<{ name?: string; value?: string }> | null;
          attachments?: InboundBillAttachmentMeta[] | null;
        };
        const handled = await handleBillInboundEmail(db, {
          routing,
          emailId,
          from: emailData.from || payload.data?.from || '',
          subject: emailData.subject || payload.data?.subject || '',
          text: emailData.text,
          html: emailData.html,
          headers: emailData.headers ?? null,
          attachments: emailData.attachments ?? null,
          appOrigin: resolveAppOrigin(req),
          now,
        });
        await finalizeWebhookEvent(
          claim.event.id,
          'processed',
          { organizationId: handled.organizationId ?? null, processedAt: now },
          db
        );
        return jsonNoStore({ received: true, routed: 'bill_inbound', ...handled });
      } catch (err) {
        const msg = sanitizeErrorForLog(err);
        console.error('[resend-inbound][bill] processing failed:', msg);
        await finalizeWebhookEvent(
          claim.event.id,
          'failed',
          { lastError: msg, processedAt: now },
          db
        ).catch((finErr) => {
          console.error('[resend-inbound][bill] finalize failed:', sanitizeErrorForLog(finErr));
        });
        return jsonNoStore({ error: 'bill_inbound_failed' }, 500);
      }
    }

    if (hasInboundRoutingPrefixRecipient(recipients)) {
      await finalizeWebhookEvent(claim.event.id, 'processed', { processedAt: now }, db);
      return jsonNoStore({
        received: true,
        forwarded: false,
        reason: 'ignored_invalid_inbound_routing',
      });
    }

    try {
      const result = await forwardInboundSupportEmail({
        emailId,
        from: payload.data?.from || '',
        to: recipients,
        subject: payload.data?.subject,
      });
      await finalizeWebhookEvent(claim.event.id, 'processed', { processedAt: now }, db);
      return jsonNoStore({ received: true, ...result });
    } catch (err) {
      const msg = sanitizeErrorForLog(err);
      console.error('[resend-inbound] forward failed:', msg);
      await finalizeWebhookEvent(
        claim.event.id,
        'failed',
        { lastError: msg, processedAt: now },
        db
      ).catch((finErr) => {
        console.error('[resend-inbound] finalize failed:', sanitizeErrorForLog(finErr));
      });
      // Return 500 so Resend/Svix retries delivery and durable claim allows reclaim on 'failed'.
      return jsonNoStore({ error: 'forward_failed' }, 500);
    }
  }

  const nextStatus = payload.type ? mapResendEventToStatus(payload.type) : null;
  if (!nextStatus || !emailId) {
    await finalizeWebhookEvent(claim.event.id, 'processed', { processedAt: now }, db);
    return jsonNoStore({ received: true, ignored: true });
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.invoiceDeliveries)
        .where(eq(schema.invoiceDeliveries.providerMessageId, emailId))
        .for('update')
        .limit(1);

      if (!existing) {
        const category = extractTagCategory(payload.data?.tags);
        const isRecentInvoiceDelivery =
          category === 'invoice_delivery' &&
          eventTimestamp !== null &&
          now.getTime() - eventTimestamp.getTime() < 120_000 &&
          eventTimestamp.getTime() - now.getTime() <= 60_000;

        if (isRecentInvoiceDelivery) {
          await finalizeWebhookEvent(
            claim.event.id,
            'failed',
            { lastError: 'delivery_row_not_ready', processedAt: now },
            tx
          );
          return { matched: false as const, retryableRace: true as const };
        }

        await finalizeWebhookEvent(claim.event.id, 'processed', { processedAt: now }, tx);
        return { matched: false as const, retryableRace: false as const };
      }

      // Out-of-order guard inside row-locked tx: compare incoming Svix timestamp against last processed webhook for this emailId
      const lastProcessedTs = eventTimestamp
        ? await getLastProcessedEventTimestamp(
            {
              provider: 'resend',
              excludeEventId: claim.event.id,
              organizationId: existing.organizationId,
              summaryKey: 'emailId',
              summaryValue: emailId,
            },
            tx
          )
        : null;

      const timestampStale = isStaleEventTimestamp(eventTimestamp, lastProcessedTs);

      // Monotonic progression: never regress opened -> delivered or delivered -> sent on out-of-order webhooks
      const currentRank = DELIVERY_STATUS_RANK[existing.status] ?? 0;
      const nextRank = DELIVERY_STATUS_RANK[nextStatus] ?? 0;
      const rankAllowsUpdate =
        nextRank > currentRank || (nextStatus === 'complained' && existing.status !== 'complained');
      const shouldUpdateStatus = !timestampStale && rankAllowsUpdate;

      const updated = shouldUpdateStatus
        ? (
            await tx
              .update(schema.invoiceDeliveries)
              .set({
                status: nextStatus,
                ...(payload.data?.bounce?.message
                  ? { errorMessage: payload.data.bounce.message.slice(0, 400) }
                  : {}),
                updatedAt: now,
              })
              .where(eq(schema.invoiceDeliveries.id, existing.id))
              .returning()
          )[0] ?? existing
        : existing;

      // Anti-abuse auto-pause: pause workspace email sending immediately on spam complaint or >= 3 bounces/24h
      if (shouldUpdateStatus && nextStatus === 'complained' && existing.status !== 'complained') {
        await tx
          .update(schema.organization)
          .set({
            emailSendingPaused: true,
            emailPauseReason:
              'Email sending was paused automatically after a recipient reported spam. Contact support@egretbill.com to review.',
            updatedAt: now,
          })
          .where(eq(schema.organization.id, updated.organizationId));
      } else if (shouldUpdateStatus && nextStatus === 'bounced' && existing.status !== 'bounced') {
        const bounces24h = await countRecentBounces(updated.organizationId, now, tx);
        if (bounces24h >= 3) {
          await tx
            .update(schema.organization)
            .set({
              emailSendingPaused: true,
              emailPauseReason:
                'Email sending was paused automatically after multiple bounced recipient emails in 24 hours. Contact support@egretbill.com to review.',
              updatedAt: now,
            })
            .where(eq(schema.organization.id, updated.organizationId));
        }
      }

      await finalizeWebhookEvent(
        claim.event.id,
        shouldUpdateStatus ? 'processed' : 'ignored_stale',
        { organizationId: existing.organizationId, processedAt: now },
        tx
      );

      return {
        matched: true as const,
        status: updated.status,
        ignoredOutOfOrder: !shouldUpdateStatus,
      };
    });

    if (!outcome.matched) {
      if (outcome.retryableRace) {
        return jsonNoStore({ error: 'delivery_not_ready' }, 500);
      }
      return jsonNoStore({ received: true, matched: false });
    }
    return jsonNoStore({
      received: true,
      matched: true,
      status: outcome.status,
      ignoredOutOfOrder: outcome.ignoredOutOfOrder,
    });
  } catch (err) {
    const msg = sanitizeErrorForLog(err);
    console.error('[resend-webhook] processing failed:', msg);
    await finalizeWebhookEvent(
      claim.event.id,
      'failed',
      { lastError: msg, processedAt: now },
      db
    ).catch((finErr) => {
      console.error('[resend-webhook] finalize failed:', sanitizeErrorForLog(finErr));
    });
    return jsonNoStore({ error: 'webhook_processing_error' }, 500);
  }
}
