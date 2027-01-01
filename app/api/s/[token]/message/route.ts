import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getEntitlements } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { getResendClient, normalizeSingleRecipientEmail, sanitizeEmailHeaderValue, withResendTimeout } from '../../../../../lib/server/email';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  sanitizeErrorForLog,
} from '../../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';
import { CONTROL_CHARS_RE, SINGLE_EMAIL_RE } from '../../../../../lib/server/schemas';
import { loadPublicStatementByToken } from '../../../../../lib/server/statements';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ClientHubMessageSchema = z.object({
  senderName: z
    .string()
    .transform((v) =>
      v
        .replace(/\r\n/g, ' ')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
        .trim()
    )
    .pipe(z.string().min(1, 'Please enter your name.').max(200)),
  senderEmail: z
    .string()
    .max(320)
    .optional()
    .default('')
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v),
      'Email cannot contain line breaks or control characters.'
    )
    .transform((v) => v.trim())
    .refine(
      (v) => v === '' || (v.length <= 254 && SINGLE_EMAIL_RE.test(v)),
      'Please enter a valid email address.'
    ),
  topic: z.enum(['question', 'w9', 'statement']),
  message: z
    .string()
    .trim()
    .min(3, 'Please write a short message (at least 3 characters).')
    .max(1500),
  invoiceId: z.string().uuid().optional(),
});

const TOPIC_LABELS: Record<'question' | 'w9' | 'statement', string> = {
  question: 'Question about an invoice',
  w9: 'Request W-9 / Tax form',
  statement: 'Request updated statement',
};

function addDaysIso(now: Date, days: number): string {
  const dt = new Date(now.getTime() + days * 86_400_000);
  return dt.toISOString().slice(0, 10);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function POST(
  req: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    assertSameOrigin(req);

    const { token } = await context.params;
    await enforceRateLimit({
      key: `pub-hub-msg:${ipRateLimitIdentifier(req)}`,
      limit: 5,
      windowSeconds: 900,
      req,
    });

    if (!token || token.length < 16 || token.length > 120) {
      throw new ApiError(404, 'not_found', 'Client Hub link not found.');
    }

    const input = await parseJsonBody(req, ClientHubMessageSchema, 8_000);
    const bundle = await loadPublicStatementByToken(token);
    if (!bundle) {
      throw new ApiError(404, 'not_found', 'Client Hub link not found.');
    }
    if (!getEntitlements(bundle.effectivePlan).clientHub) {
      throw new ApiError(
        403,
        'plan_required',
        'Client Hub messaging requires a Pro or Business plan.'
      );
    }

    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 24);
    await enforceRateLimit({
      key: `pub-hub-msg-tok:${tokenHash}`,
      limit: 10,
      windowSeconds: 3600,
      req,
    });
    await enforceRateLimit({
      key: `pub-hub-msg-org:${bundle.organizationId}`,
      limit: 30,
      windowSeconds: 3600,
      req,
    });

    const now = new Date();
    const snoozeUntil = addDaysIso(now, 14);
    const db = await ensureDbReady();

    // Pick target open invoice (explicit match within this client's open invoices, else newest).
    const sortedOpen = [...bundle.openInvoices].sort((a, b) =>
      b.issueDate.localeCompare(a.issueDate)
    );
    let targetInvoice = sortedOpen[0] ?? null;
    if (input.invoiceId) {
      const matched = sortedOpen.find((inv) => inv.id === input.invoiceId);
      if (!matched) {
        throw new ApiError(404, 'not_found', 'Open invoice not found on this statement.');
      }
      targetInvoice = matched;
    }
    const openIds = bundle.openInvoices.map((inv) => inv.id);
    const fromEmail = (input.senderEmail || bundle.client.email || '').trim().toLowerCase();
    const topicLabel = TOPIC_LABELS[input.topic];
    const subjectLine = targetInvoice
      ? `Client Hub: ${topicLabel} (${targetInvoice.invoiceNumber})`
      : `Client Hub: ${topicLabel} (${bundle.client.name})`;

    const result = await db.transaction(async (tx) => {
      // Lock client row to serialize concurrent thread creation when openInvoices.length === 0.
      await tx
        .select({ id: schema.clients.id })
        .from(schema.clients)
        .where(
          and(
            eq(schema.clients.id, bundle.client.id),
            eq(schema.clients.organizationId, bundle.organizationId)
          )
        )
        .for('update');

      let thread: typeof schema.arInboxThreads.$inferSelect | null = null;

      if (targetInvoice) {
        const [existing] = await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, bundle.organizationId),
              eq(schema.arInboxThreads.invoiceId, targetInvoice.id)
            )
          )
          .orderBy(asc(schema.arInboxThreads.createdAt))
          .for('update')
          .limit(1);
        thread = existing ?? null;
      } else {
        const [existingClientThread] = await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, bundle.organizationId),
              eq(schema.arInboxThreads.clientId, bundle.client.id),
              inArray(schema.arInboxThreads.status, ['open', 'snoozed', 'disputed'])
            )
          )
          .orderBy(desc(schema.arInboxThreads.lastMessageAt))
          .for('update')
          .limit(1);
        thread = existingClientThread ?? null;
      }

      if (thread) {
        const isDisputed = thread.status === 'disputed';
        const nextThreadSnooze =
          thread.snoozedUntil && thread.snoozedUntil > snoozeUntil
            ? thread.snoozedUntil
            : snoozeUntil;
        [thread] = await tx
          .update(schema.arInboxThreads)
          .set({
            status: isDisputed ? 'disputed' : 'open',
            lastIntent:
              input.topic === 'w9' || input.topic === 'statement'
                ? 'request_w9_or_statement'
                : 'client_question',
            snoozedUntil: nextThreadSnooze,
            autoRemindersPaused: true,
            pauseReason: isDisputed ? thread.pauseReason : 'client_hub_message',
            lastMessageAt: now,
            updatedAt: now,
          })
          .where(eq(schema.arInboxThreads.id, thread.id))
          .returning();
      } else {
        [thread] = await tx
          .insert(schema.arInboxThreads)
          .values({
            organizationId: bundle.organizationId,
            invoiceId: targetInvoice?.id ?? null,
            clientId: bundle.client.id,
            clientEmail: fromEmail,
            subject: subjectLine.slice(0, 200),
            status: 'open',
            lastIntent:
              input.topic === 'w9' || input.topic === 'statement'
                ? 'request_w9_or_statement'
                : 'client_question',
            snoozedUntil: snoozeUntil,
            autoRemindersPaused: true,
            pauseReason: 'client_hub_message',
            lastMessageAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
      }

      await tx.insert(schema.arThreadMessages).values({
        organizationId: bundle.organizationId,
        threadId: thread.id,
        direction: 'inbound',
        channel: 'portal_action',
        fromAddress: fromEmail,
        sanitizedText: `${topicLabel} — ${input.senderName}: ${input.message}`.slice(0, 2000),
        intentClassification:
          input.topic === 'w9' || input.topic === 'statement'
            ? 'request_w9_or_statement'
            : 'client_question',
        confidenceBps: 10000,
        replyStatus: 'none',
        createdAt: now,
      });

      let pausedInvoiceIds: string[] = [];
      const previousSnoozeByInvoiceId: Record<string, string | null> = {};
      if (openIds.length > 0) {
        const lockedOpenRows = await tx
          .select({
            id: schema.invoices.id,
            reminderSnoozedUntil: schema.invoices.reminderSnoozedUntil,
          })
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.organizationId, bundle.organizationId),
              inArray(schema.invoices.id, openIds),
              isNull(schema.invoices.voidedAt),
              ne(schema.invoices.status, 'Paid'),
              ne(schema.invoices.status, 'Cancelled')
            )
          )
          .orderBy(asc(schema.invoices.id))
          .for('update');
        const priorSnoozeById = new Map(
          lockedOpenRows.map((r) => [r.id, r.reminderSnoozedUntil ?? null])
        );
        const activeOpenIds = lockedOpenRows.map((r) => r.id);
        if (activeOpenIds.length > 0) {
          const pausedRows = await tx
            .update(schema.invoices)
            .set({
              reminderSnoozedUntil: sql`CASE WHEN ${schema.invoices.reminderSnoozedUntil} IS NOT NULL AND ${schema.invoices.reminderSnoozedUntil} > ${snoozeUntil} THEN ${schema.invoices.reminderSnoozedUntil} ELSE ${snoozeUntil} END`,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.invoices.organizationId, bundle.organizationId),
                inArray(schema.invoices.id, activeOpenIds),
                isNull(schema.invoices.voidedAt),
                ne(schema.invoices.status, 'Paid'),
                ne(schema.invoices.status, 'Cancelled')
              )
            )
            .returning({ id: schema.invoices.id });
          pausedInvoiceIds = pausedRows.map((r) => r.id);
          for (const invId of pausedInvoiceIds) {
            previousSnoozeByInvoiceId[invId] = priorSnoozeById.get(invId) ?? null;
          }
        }
      }

      const auditRow = await writeAuditLog(
        {
          organizationId: bundle.organizationId,
          actorUserId: null,
          actorType: 'system',
          actorRole: 'client_portal',
          action: 'client_hub.message',
          entityType: targetInvoice ? 'invoice' : 'client',
          entityId: targetInvoice?.id ?? bundle.client.id,
          diff: {
            threadId: thread.id,
            topic: input.topic,
            senderName: input.senderName,
            pausedInvoiceCount: pausedInvoiceIds.length,
            snoozedUntil: snoozeUntil,
          },
          req,
        },
        tx
      );

      if (pausedInvoiceIds.length > 0) {
        await tx.insert(schema.agentActions).values({
          organizationId: bundle.organizationId,
          actionType: 'ar.client_hub_snooze',
          entityType: 'ar_inbox_thread',
          entityId: thread.id,
          trustMode: 'deterministic',
          reasoning: `Snoozed automated reminders on ${pausedInvoiceIds.length} open invoice(s) until ${snoozeUntil} after Client Hub message.`,
          evidenceRefsJson: {
            topic: input.topic,
            selectedInvoiceId: input.invoiceId ?? null,
            snoozedUntil: snoozeUntil,
          },
          undoPayloadJson: {
            resumeInvoiceIds: pausedInvoiceIds,
            threadId: thread.id,
            appliedSnoozeUntil: snoozeUntil,
            previousSnoozeByInvoiceId,
          },
          auditLogId: auditRow.id,
          status: 'executed',
          createdAt: now,
        });
      }

      await tx.insert(schema.notifications).values({
        organizationId: bundle.organizationId,
        invoiceId: targetInvoice?.id ?? null,
        channel: 'in_app',
        eventType: 'client_hub.message',
        recipient: bundle.profile.email || bundle.organizationName,
        status: 'sent',
        dedupeKey: `client_hub_msg:${bundle.client.id}:${randomUUID()}`,
        attempts: 1,
        scheduledFor: now,
        sentAt: now,
      });

      return { threadId: thread.id, pausedInvoiceCount: pausedInvoiceIds.length };
    });

    // Best-effort email notification to the verified business owner (non-fatal if mail fails or unconfigured).
    const apiKey = process.env.RESEND_API_KEY?.trim();
    const [orgRow] = apiKey
      ? await db
          .select({ emailSendingPaused: schema.organization.emailSendingPaused })
          .from(schema.organization)
          .where(eq(schema.organization.id, bundle.organizationId))
          .limit(1)
      : [];

    let notifyTo: string | null = null;
    if (apiKey && !orgRow?.emailSendingPaused) {
      if (bundle.profile.emailVerified === true) {
        notifyTo = normalizeSingleRecipientEmail(bundle.profile.email?.trim());
      } else {
        const [verifiedProfile] = await db
          .select({
            email: schema.businessProfiles.email,
            emailVerified: schema.businessProfiles.emailVerified,
          })
          .from(schema.businessProfiles)
          .where(
            and(
              eq(schema.businessProfiles.organizationId, bundle.organizationId),
              eq(schema.businessProfiles.isDefault, true),
              eq(schema.businessProfiles.emailVerified, true)
            )
          )
          .limit(1);
        notifyTo = normalizeSingleRecipientEmail(verifiedProfile?.email?.trim());
      }

      if (!notifyTo) {
        const [ownerMember] = await db
          .select({ email: schema.user.email })
          .from(schema.member)
          .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
          .where(
            and(
              eq(schema.member.organizationId, bundle.organizationId),
              eq(schema.member.role, 'owner'),
              eq(schema.user.emailVerified, true)
            )
          )
          .limit(1);
        notifyTo = normalizeSingleRecipientEmail(ownerMember?.email?.trim());
      }
    }

    if (apiKey && !orgRow?.emailSendingPaused && notifyTo) {
      try {
        const resend = getResendClient(apiKey);
        const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
        const from =
          process.env.RESEND_FROM_EMAIL?.trim() ||
          `EgretBill Alerts <invoices@${fromDomain}>`;
        const clientEmailNorm = bundle.client.email.trim().toLowerCase();
        const inputEmailNorm = input.senderEmail.trim().toLowerCase();
        const replyTo =
          inputEmailNorm && clientEmailNorm && inputEmailNorm === clientEmailNorm
            ? (normalizeSingleRecipientEmail(clientEmailNorm) ?? undefined)
            : undefined;
        const { error } = await withResendTimeout(
          resend.emails.send({
            from,
            to: notifyTo,
            ...(replyTo ? { replyTo } : {}),
            subject: sanitizeEmailHeaderValue(subjectLine, 180) || 'Client Hub Message',
            text: [
              `${input.senderName}${fromEmail ? ` <${fromEmail}>` : ''} sent a message from your Client Hub:`,
              `Topic: ${topicLabel}`,
              targetInvoice ? `Invoice: ${targetInvoice.invoiceNumber}` : '',
              '',
              input.message,
              '',
              `Automated reminders and late fees are paused until ${snoozeUntil} while you review.`,
            ]
              .filter(Boolean)
              .join('\n'),
            html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;padding:20px;color:#112A1F;">
              <h2 style="margin:0 0 10px;font-size:18px;">${escapeHtml(subjectLine)}</h2>
              <p style="margin:0 0 8px;font-size:13px;color:#475569;"><strong>From:</strong> ${escapeHtml(input.senderName)}${fromEmail ? ` &lt;${escapeHtml(fromEmail)}&gt;` : ''}</p>
              <p style="margin:0 0 14px;font-size:13px;color:#475569;"><strong>Topic:</strong> ${escapeHtml(topicLabel)}</p>
              <div style="padding:14px;border:1px solid #DCE6DF;border-radius:8px;background:#F5F8F5;white-space:pre-wrap;font-size:14px;">${escapeHtml(input.message)}</div>
              <p style="margin:14px 0 0;font-size:12px;color:#64748b;">Automated reminders and late fees are paused until ${escapeHtml(snoozeUntil)} while you review.</p>
            </div>`,
          }),
          'client hub message alert'
        );
        if (error) {
          throw new Error(error.message || 'Resend email delivery failed.');
        }
      } catch (mailErr) {
        console.warn(
          '[client-hub] non-fatal email alert failure:',
          sanitizeErrorForLog(mailErr)
        );
      }
    }

    return jsonNoStore({
      ok: true,
      pausedInvoiceCount: result.pausedInvoiceCount,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
