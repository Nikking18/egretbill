import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEntitlements } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import {
  verifyClientActionSig,
  type ClientEmailActionKind,
} from '../../../../../lib/server/clientActions';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { loadPublicInvoiceByToken, sanitizePlainTextNote } from '../../../../../lib/server/delivery';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ClientActionExpSchema = z
  .union([z.string().trim().max(20), z.number().int().positive()])
  .optional();

const ClientActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('snooze'),
    payDate: z.string().trim().regex(ISO_DATE_RE, 'Choose a valid YYYY-MM-DD pay date.'),
    note: z.string().trim().max(500).optional().default(''),
    sig: z.string().trim().max(128).optional(),
    exp: ClientActionExpSchema,
  }),
  z.object({
    action: z.literal('request_w9'),
    note: z.string().trim().max(500).optional().default(''),
    sig: z.string().trim().max(128).optional(),
    exp: ClientActionExpSchema,
  }),
  z.object({
    action: z.literal('dispute'),
    reason: z
      .string()
      .trim()
      .min(3, 'Please share a brief note describing your question or dispute.')
      .max(1000),
    sig: z.string().trim().max(128).optional(),
    exp: ClientActionExpSchema,
  }),
]);

function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export async function POST(
  req: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    assertSameOrigin(req);

    const { token } = await context.params;
    await enforceRateLimit({
      key: `pub-client-action:${ipRateLimitIdentifier(req)}`,
      limit: 20,
      windowSeconds: 300,
      req,
    });

    if (!token || token.length < 16 || token.length > 120) {
      throw new ApiError(404, 'not_found', 'Invoice not found.');
    }

    const bundle = await loadPublicInvoiceByToken(token);
    if (!bundle || bundle.invoice.status === 'Draft') {
      throw new ApiError(404, 'not_found', 'Invoice not found.');
    }

    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 24);
    await enforceRateLimit({
      key: `pub-client-action-tok:${tokenHash}`,
      limit: 10,
      windowSeconds: 3600,
      req,
    });
    await enforceRateLimit({
      key: `pub-client-action-org:${bundle.organizationId}`,
      limit: 30,
      windowSeconds: 3600,
      req,
    });

    const docType = bundle.invoice.documentType ?? 'invoice';
    if (docType === 'quote' || docType === 'estimate') {
      throw new ApiError(
        400,
        'validation_error',
        'Client actions are not available for quotes or estimates.'
      );
    }

    const input = await parseJsonBody(req, ClientActionSchema, 8_000);
    const sigAction: ClientEmailActionKind =
      input.action === 'request_w9' ? 'w9' : input.action;
    if (input.sig && !verifyClientActionSig(token, sigAction, input.sig, input.exp ?? null)) {
      throw new ApiError(403, 'forbidden', 'Invalid action link signature.');
    }

    if (bundle.invoice.voidedAt || bundle.invoice.status === 'Cancelled') {
      throw new ApiError(409, 'already_voided', 'This invoice is cancelled.');
    }
    if (bundle.invoice.status === 'Paid') {
      throw new ApiError(409, 'conflict', 'This invoice is already paid in full.');
    }

    const clientId = bundle.clientId ?? bundle.invoice.clientId ?? null;
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);
    const db = await ensureDbReady();

    if (input.action === 'snooze') {
      const safeNote = sanitizePlainTextNote(input.note);
      if (!isValidIsoCalendarDate(input.payDate)) {
        throw new ApiError(400, 'validation_error', 'Pay date must be a valid calendar date.');
      }
      const maxDt = new Date(Date.parse(`${todayIso}T00:00:00.000Z`) + 60 * 86_400_000);
      const maxIso = maxDt.toISOString().slice(0, 10);
      if (input.payDate < todayIso || input.payDate > maxIso) {
        throw new ApiError(
          400,
          'validation_error',
          `Choose a pay date between ${todayIso} and ${maxIso}.`
        );
      }

      const result = await db.transaction(async (tx) => {
        await tx
          .update(schema.invoices)
          .set({
            reminderSnoozedUntil: input.payDate,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoices.organizationId, bundle.organizationId),
              eq(schema.invoices.id, bundle.invoice.id)
            )
          );

        const [existingThread] = await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, bundle.organizationId),
              eq(schema.arInboxThreads.invoiceId, bundle.invoice.id)
            )
          )
          .limit(1);

        let thread = existingThread ?? null;
        if (thread) {
          const keepDisputed = thread.status === 'disputed';
          [thread] = await tx
            .update(schema.arInboxThreads)
            .set({
              status: keepDisputed ? 'disputed' : 'snoozed',
              lastIntent: keepDisputed ? thread.lastIntent || 'dispute' : 'promise_to_pay',
              snoozedUntil: input.payDate,
              autoRemindersPaused: keepDisputed ? true : thread.autoRemindersPaused,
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
              invoiceId: bundle.invoice.id,
              clientId,
              clientEmail: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
              subject: `Invoice ${bundle.invoice.invoiceNumber} — Pay date scheduled`,
              status: 'snoozed',
              lastIntent: 'promise_to_pay',
              snoozedUntil: input.payDate,
              autoRemindersPaused: false,
              lastMessageAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
        }

        const msgText = safeNote
          ? `Client scheduled payment for ${input.payDate}. Note: ${safeNote}`
          : `Client scheduled payment for ${input.payDate}.`;

        await tx.insert(schema.arThreadMessages).values({
          organizationId: bundle.organizationId,
          threadId: thread.id,
          direction: 'inbound',
          channel: 'portal_action',
          fromAddress: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
          sanitizedText: msgText,
          intentClassification: 'promise_to_pay',
          confidenceBps: 10000,
          replyStatus: 'none',
          createdAt: now,
        });

        const auditRow = await writeAuditLog(
          {
            organizationId: bundle.organizationId,
            actorType: 'system',
            actorRole: 'client_portal',
            action: 'ar.snooze_by_client',
            entityType: 'invoice',
            entityId: bundle.invoice.id,
            diff: { payDate: input.payDate, threadId: thread.id },
            req,
          },
          tx
        );

        await tx.insert(schema.agentActions).values({
          organizationId: bundle.organizationId,
          actionType: 'ar.snooze_by_client',
          entityType: 'invoice',
          entityId: bundle.invoice.id,
          trustMode: 'deterministic',
          confidenceBps: 10000,
          reasoning: `Client picked pay date ${input.payDate} via hosted invoice portal; automated reminders snoozed until ${input.payDate}.`,
          evidenceRefsJson: { threadId: thread.id, payDate: input.payDate },
          auditLogId: auditRow.id,
          status: 'executed',
          createdAt: now,
        });

        return { threadId: thread.id };
      });

      return jsonNoStore({
        ok: true,
        action: 'snooze',
        snoozedUntil: input.payDate,
        threadId: result.threadId,
        message: `Got it! Automated reminders are paused until ${input.payDate}.`,
      });
    }

    if (input.action === 'request_w9') {
      const safeNote = sanitizePlainTextNote(input.note);
      let statementUrl: string | null = null;
      if (getEntitlements(bundle.effectivePlan).clientHub && clientId) {
        const [clientRow] = await db
          .select({ statementToken: schema.clients.statementToken })
          .from(schema.clients)
          .where(
            and(
              eq(schema.clients.organizationId, bundle.organizationId),
              eq(schema.clients.id, clientId)
            )
          )
          .limit(1);
        if (clientRow?.statementToken) {
          statementUrl = `/s/${encodeURIComponent(clientRow.statementToken)}`;
        }
      }

      const result = await db.transaction(async (tx) => {
        const [existingThread] = await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, bundle.organizationId),
              eq(schema.arInboxThreads.invoiceId, bundle.invoice.id)
            )
          )
          .limit(1);

        let thread = existingThread ?? null;
        if (thread) {
          [thread] = await tx
            .update(schema.arInboxThreads)
            .set({
              status: thread.status === 'disputed' ? 'disputed' : 'open',
              lastIntent: 'request_w9_or_statement',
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
              invoiceId: bundle.invoice.id,
              clientId,
              clientEmail: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
              subject: `Invoice ${bundle.invoice.invoiceNumber} — W-9 / Statement requested`,
              status: 'open',
              lastIntent: 'request_w9_or_statement',
              autoRemindersPaused: false,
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
          fromAddress: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
          sanitizedText: safeNote
            ? `Client requested W-9 / account statement. Note: ${safeNote}`
            : 'Client requested W-9 / account statement via hosted invoice portal.',
          intentClassification: 'request_w9_or_statement',
          confidenceBps: 10000,
          replyStatus: 'none',
          createdAt: now,
        });

        const auditRow = await writeAuditLog(
          {
            organizationId: bundle.organizationId,
            actorType: 'system',
            actorRole: 'client_portal',
            action: 'ar.request_w9_or_statement',
            entityType: 'invoice',
            entityId: bundle.invoice.id,
            diff: { threadId: thread.id, hasStatementLink: Boolean(statementUrl) },
            req,
          },
          tx
        );

        await tx.insert(schema.agentActions).values({
          organizationId: bundle.organizationId,
          actionType: 'ar.request_w9_or_statement',
          entityType: 'invoice',
          entityId: bundle.invoice.id,
          trustMode: 'deterministic',
          confidenceBps: 10000,
          reasoning: 'Client requested W-9 or account statement via hosted invoice portal.',
          evidenceRefsJson: { threadId: thread.id, hasStatementLink: Boolean(statementUrl) },
          auditLogId: auditRow.id,
          status: 'executed',
          createdAt: now,
        });

        return { threadId: thread.id };
      });

      return jsonNoStore({
        ok: true,
        action: 'request_w9',
        statementUrl,
        threadId: result.threadId,
        message: statementUrl
          ? 'Your vendor has been notified for a W-9. You can view your live account statement right away below.'
          : 'Your vendor has been notified of your W-9 / statement request.',
      });
    }

    // action === 'dispute': freeze automated reminders immediately!
    const safeReason = sanitizePlainTextNote(input.reason);
    if (safeReason.length < 3) {
      throw new ApiError(
        400,
        'validation_error',
        'Please share a brief note describing your question or dispute.'
      );
    }
    const result = await db.transaction(async (tx) => {
      await tx
        .update(schema.invoices)
        .set({
          reminderEnabled: false,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.invoices.organizationId, bundle.organizationId),
            eq(schema.invoices.id, bundle.invoice.id)
          )
        );

      const [existingThread] = await tx
        .select()
        .from(schema.arInboxThreads)
        .where(
          and(
            eq(schema.arInboxThreads.organizationId, bundle.organizationId),
            eq(schema.arInboxThreads.invoiceId, bundle.invoice.id)
          )
        )
        .limit(1);

      const pauseReason = 'Client submitted a question/dispute via hosted invoice portal';
      let thread = existingThread ?? null;
      if (thread) {
        [thread] = await tx
          .update(schema.arInboxThreads)
          .set({
            status: 'disputed',
            lastIntent: 'dispute',
            autoRemindersPaused: true,
            pauseReason,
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
            invoiceId: bundle.invoice.id,
            clientId,
            clientEmail: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
            subject: `Invoice ${bundle.invoice.invoiceNumber} — Question / Dispute`,
            status: 'disputed',
            lastIntent: 'dispute',
            autoRemindersPaused: true,
            pauseReason,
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
        fromAddress: (bundle.invoice.clientEmail || '').trim().toLowerCase(),
        sanitizedText: safeReason,
        intentClassification: 'dispute',
        confidenceBps: 10000,
        replyStatus: 'none',
        createdAt: now,
      });

      const auditRow = await writeAuditLog(
        {
          organizationId: bundle.organizationId,
          actorType: 'system',
          actorRole: 'client_portal',
          action: 'ar.pause_on_dispute',
          entityType: 'invoice',
          entityId: bundle.invoice.id,
          diff: { threadId: thread.id, pauseReason },
          req,
        },
        tx
      );

      await tx.insert(schema.agentActions).values({
        organizationId: bundle.organizationId,
        actionType: 'ar.pause_on_dispute',
        entityType: 'invoice',
        entityId: bundle.invoice.id,
        trustMode: 'deterministic',
        confidenceBps: 10000,
        reasoning: 'Immediately paused automated reminders after client opened a question or dispute.',
        evidenceRefsJson: { threadId: thread.id },
        auditLogId: auditRow.id,
        status: 'executed',
        createdAt: now,
      });

      return { threadId: thread.id };
    });

    return jsonNoStore({
      ok: true,
      action: 'dispute',
      remindersPaused: true,
      threadId: result.threadId,
      message: 'Automated reminders are paused right away and your vendor has been notified.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
