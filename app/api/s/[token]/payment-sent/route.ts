import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getEntitlements } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { verifyStatementActionSig } from '../../../../../lib/server/clientActions';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  getResendClient,
  normalizeSingleRecipientEmail,
  sanitizeEmailHeaderValue,
  withResendTimeout,
} from '../../../../../lib/server/email';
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

const cleanText = (maxLen: number) =>
  z
    .string()
    .max(maxLen)
    .optional()
    .default('')
    .transform((v) =>
      v
        .replace(/\r\n/g, ' ')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
        .trim()
    );

const PaymentSentSchema = z.object({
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
  method: z.enum(['interac', 'zelle', 'ach', 'bank_transfer', 'other']),
  amountNote: cleanText(60),
  reference: cleanText(120),
  note: z
    .string()
    .max(500)
    .optional()
    .default('')
    .transform((v) =>
      v
        .replace(/\r\n/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
        .trim()
    ),
  invoiceId: z.string().uuid().optional(),
  sig: z.string().trim().min(1, 'Missing action signature.').max(120),
  exp: z.union([
    z.string().trim().min(1, 'Missing action expiration.').max(20),
    z.number().int().positive(),
  ]),
});

const METHOD_LABELS: Record<'interac' | 'zelle' | 'ach' | 'bank_transfer' | 'other', string> = {
  interac: 'Interac e-Transfer',
  zelle: 'Zelle',
  ach: 'US Bank Transfer (ACH)',
  bank_transfer: 'Bank Transfer / Wire',
  other: 'Other Payment Method',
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

    await enforceRateLimit({
      key: `pub-hub-paid:${ipRateLimitIdentifier(req)}`,
      limit: 5,
      windowSeconds: 900,
      req,
    });

    const { token } = await context.params;
    if (!token || token.length < 16 || token.length > 120) {
      throw new ApiError(404, 'not_found', 'Client Hub link not found.');
    }

    // Parse & verify HMAC signature BEFORE statement/entitlement lookups to prevent plan/status enumeration (SEC-03-F3).
    const input = await parseJsonBody(req, PaymentSentSchema, 8_000);

    if (!verifyStatementActionSig(token, 'payment_sent', input.sig, input.exp)) {
      throw new ApiError(
        403,
        'forbidden',
        'This payment confirmation link has expired or is invalid. Please refresh the Client Hub page and try again.'
      );
    }

    const bundle = await loadPublicStatementByToken(token);
    if (!bundle) {
      throw new ApiError(404, 'not_found', 'Client Hub link not found.');
    }
    if (!getEntitlements(bundle.effectivePlan).clientHub) {
      throw new ApiError(
        403,
        'plan_required',
        'Client Hub payment reporting requires a Pro or Business plan.'
      );
    }

    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 24);
    await enforceRateLimit({
      key: `pub-hub-paid-tok:${tokenHash}`,
      limit: 10,
      windowSeconds: 3600,
      req,
    });
    await enforceRateLimit({
      key: `pub-hub-paid-org:${bundle.organizationId}`,
      limit: 30,
      windowSeconds: 3600,
      req,
    });

    if (bundle.openInvoices.length === 0) {
      throw new ApiError(409, 'conflict', 'This statement has no open balance due.');
    }

    const sortedOpen = [...bundle.openInvoices].sort((a, b) =>
      b.issueDate.localeCompare(a.issueDate)
    );
    let selectedInvoice: (typeof bundle.openInvoices)[number] | null = null;
    if (input.invoiceId) {
      const matched = sortedOpen.find((inv) => inv.id === input.invoiceId);
      if (!matched) {
        throw new ApiError(404, 'not_found', 'Open invoice not found on this statement.');
      }
      selectedInvoice = matched;
    }
    const targetInvoice = selectedInvoice ?? sortedOpen[0] ?? null;

    const now = new Date();
    const snoozeUntil = addDaysIso(now, 14);
    const targetInvoiceIds = selectedInvoice
      ? [selectedInvoice.id]
      : bundle.openInvoices.map((inv) => inv.id);
    const fromEmail = (input.senderEmail || bundle.client.email || '').trim().toLowerCase();
    const methodLabel = METHOD_LABELS[input.method];
    const subjectLine = selectedInvoice
      ? `Client Reported Payment: ${methodLabel} (${selectedInvoice.invoiceNumber})`
      : `Client Reported Payment: ${methodLabel} (${bundle.client.name})`;

    const summaryLines = [
      `Method: ${methodLabel}`,
      `From: ${input.senderName}`,
      input.amountNote ? `Amount reported: ${input.amountNote}` : '',
      input.reference ? `Reference / Confirmation #: ${input.reference}` : '',
      input.note ? `Note: ${input.note}` : '',
    ].filter(Boolean);

    const db = await ensureDbReady();

    const result = await db.transaction(async (tx) => {
      // Lock target open, non-voided, unpaid invoices first to serialize concurrent claims and prevent Paid/Void TOCTOU.
      const lockedOpenRows = await tx
        .select({
          id: schema.invoices.id,
          reminderSnoozedUntil: schema.invoices.reminderSnoozedUntil,
        })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, bundle.organizationId),
            inArray(schema.invoices.id, targetInvoiceIds),
            isNull(schema.invoices.voidedAt),
            ne(schema.invoices.status, 'Paid'),
            ne(schema.invoices.status, 'Cancelled')
          )
        )
        .orderBy(asc(schema.invoices.id))
        .for('update');

      if (lockedOpenRows.length === 0) {
        throw new ApiError(409, 'conflict', 'This statement has no open balance due.');
      }

      const activeTargetIds = lockedOpenRows.map((r) => r.id);
      const effectiveTargetInvoiceId =
        targetInvoice && activeTargetIds.includes(targetInvoice.id)
          ? targetInvoice.id
          : activeTargetIds[0];

      let thread: typeof schema.arInboxThreads.$inferSelect | null = null;

      if (effectiveTargetInvoiceId) {
        const [existing] = await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, bundle.organizationId),
              eq(schema.arInboxThreads.invoiceId, effectiveTargetInvoiceId)
            )
          )
          .orderBy(asc(schema.arInboxThreads.createdAt))
          .for('update')
          .limit(1);
        thread = existing ?? null;
      }

      if (thread) {
        const isDisputed = thread.status === 'disputed';
        const isOpen = thread.status === 'open';
        const nextThreadSnooze =
          thread.snoozedUntil && thread.snoozedUntil > snoozeUntil
            ? thread.snoozedUntil
            : snoozeUntil;
        [thread] = await tx
          .update(schema.arInboxThreads)
          .set({
            status: isDisputed ? 'disputed' : isOpen ? 'open' : 'snoozed',
            lastIntent: 'payment_sent_claim',
            snoozedUntil: nextThreadSnooze,
            autoRemindersPaused: isDisputed ? true : thread.autoRemindersPaused === true,
            pauseReason: isDisputed
              ? thread.pauseReason
              : isOpen
                ? thread.pauseReason === 'client_hub_message'
                  ? 'client_hub_message'
                  : 'client_reported_payment'
                : 'client_reported_payment',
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
            invoiceId: effectiveTargetInvoiceId ?? null,
            clientId: bundle.client.id,
            clientEmail: fromEmail,
            subject: subjectLine.slice(0, 200),
            status: 'snoozed',
            lastIntent: 'payment_sent_claim',
            snoozedUntil: snoozeUntil,
            autoRemindersPaused: false,
            pauseReason: 'client_reported_payment',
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
        sanitizedText: summaryLines.join(' · ').slice(0, 2000),
        intentClassification: 'payment_sent_claim',
        confidenceBps: 10000,
        replyStatus: 'none',
        createdAt: now,
      });

      const pausedRows = await tx
        .update(schema.invoices)
        .set({
          reminderSnoozedUntil: sql`CASE WHEN ${schema.invoices.reminderSnoozedUntil} IS NOT NULL AND ${schema.invoices.reminderSnoozedUntil} > ${snoozeUntil} THEN ${schema.invoices.reminderSnoozedUntil} ELSE ${snoozeUntil} END`,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.invoices.organizationId, bundle.organizationId),
            inArray(schema.invoices.id, activeTargetIds),
            isNull(schema.invoices.voidedAt),
            ne(schema.invoices.status, 'Paid'),
            ne(schema.invoices.status, 'Cancelled')
          )
        )
        .returning({
          id: schema.invoices.id,
          reminderSnoozedUntil: schema.invoices.reminderSnoozedUntil,
        });

      const priorSnoozeById = new Map(
        lockedOpenRows.map((r) => [r.id, r.reminderSnoozedUntil ?? null])
      );
      const previousSnoozeByInvoiceId: Record<string, string | null> = {};
      for (const row of pausedRows) {
        previousSnoozeByInvoiceId[row.id] = priorSnoozeById.get(row.id) ?? null;
      }

      const effectiveSnoozeUntil = pausedRows.reduce((earliest, row) => {
        const val = row.reminderSnoozedUntil;
        if (!val) return earliest;
        return val < earliest ? val : earliest;
      }, pausedRows[0]?.reminderSnoozedUntil || snoozeUntil);

      const auditRow = await writeAuditLog(
        {
          organizationId: bundle.organizationId,
          actorUserId: null,
          actorType: 'system',
          actorRole: 'client_portal',
          action: 'client_hub.payment_sent_reported',
          entityType: selectedInvoice ? 'invoice' : 'client',
          entityId: selectedInvoice?.id ?? bundle.client.id,
          diff: {
            threadId: thread.id,
            method: input.method,
            senderName: input.senderName,
            amountNote: input.amountNote || null,
            reference: input.reference || null,
            pausedInvoiceCount: pausedRows.length,
            snoozedUntil: effectiveSnoozeUntil,
          },
          req,
        },
        tx
      );

      await tx.insert(schema.agentActions).values({
        organizationId: bundle.organizationId,
        actionType: 'ar.payment_sent_snooze',
        entityType: 'ar_inbox_thread',
        entityId: thread.id,
        trustMode: 'deterministic',
        reasoning: `Snoozed automated reminders on ${pausedRows.length} open invoice(s) until ${effectiveSnoozeUntil} after client reported payment.`,
        evidenceRefsJson: {
          method: input.method,
          selectedInvoiceId: input.invoiceId ?? null,
          snoozedUntil: effectiveSnoozeUntil,
        },
        undoPayloadJson: {
          resumeInvoiceIds: pausedRows.map((r) => r.id),
          selectedInvoiceId: input.invoiceId ?? null,
          threadId: thread.id,
          appliedSnoozeUntil: snoozeUntil,
          previousSnoozeByInvoiceId,
        },
        auditLogId: auditRow.id,
        status: 'executed',
        createdAt: now,
      });

      await tx.insert(schema.notifications).values({
        organizationId: bundle.organizationId,
        invoiceId: selectedInvoice?.id ?? null,
        channel: 'in_app',
        eventType: 'client_hub.payment_sent_reported',
        recipient: bundle.profile.email || bundle.organizationName,
        status: 'sent',
        dedupeKey: `client_hub_paid:${bundle.client.id}:${randomUUID()}`,
        attempts: 1,
        scheduledFor: now,
        sentAt: now,
      });

      return {
        threadId: thread.id,
        pausedInvoiceCount: pausedRows.length,
        snoozedUntil: effectiveSnoozeUntil,
      };
    });

    // Best-effort email alert to the verified business owner (never marks paid; asks owner to verify bank receipt).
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
            subject:
              sanitizeEmailHeaderValue(subjectLine, 180) || 'Client Reported Payment',
            text: [
              `${input.senderName}${fromEmail ? ` <${fromEmail}>` : ''} reported that they sent a payment from your Client Hub:`,
              selectedInvoice
                ? `Invoice: ${selectedInvoice.invoiceNumber}`
                : `Scope: Full open statement balance (${bundle.openInvoices.length} open ${bundle.openInvoices.length === 1 ? 'invoice' : 'invoices'})`,
              ...summaryLines,
              '',
              'Action required: Please verify receipt in your bank account or payment app, then record and confirm the payment inside EgretBill. EgretBill has NOT marked any invoice Paid automatically.',
              `Automated reminders and late fees are paused until ${result.snoozedUntil} while you verify.`,
            ]
              .filter(Boolean)
              .join('\n'),
            html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;padding:20px;color:#112A1F;">
              <h2 style="margin:0 0 10px;font-size:18px;">${escapeHtml(subjectLine)}</h2>
              <p style="margin:0 0 8px;font-size:13px;color:#475569;"><strong>Client:</strong> ${escapeHtml(bundle.client.name)}</p>
              <p style="margin:0 0 12px;font-size:13px;color:#475569;"><strong>Reported by:</strong> ${escapeHtml(input.senderName)}${fromEmail ? ` &lt;${escapeHtml(fromEmail)}&gt;` : ''}</p>
              <div style="padding:14px;border:1px solid #DCE6DF;border-radius:8px;background:#F5F8F5;white-space:pre-wrap;font-size:14px;">${escapeHtml(summaryLines.join('\n'))}</div>
              <p style="margin:14px 0 0;font-size:13px;color:#112A1F;font-weight:600;">Please verify the funds in your bank or payment app, then confirm and record the payment in EgretBill. No invoice was marked Paid automatically.</p>
              <p style="margin:8px 0 0;font-size:12px;color:#64748b;">Automated reminders and late fees are paused until ${escapeHtml(result.snoozedUntil)} while you verify.</p>
            </div>`,
          }),
          'client hub payment-sent alert'
        );
        if (error) {
          throw new Error(error.message || 'Resend email delivery failed.');
        }
      } catch (mailErr) {
        console.warn(
          '[client-hub] non-fatal payment-sent email alert failure:',
          sanitizeErrorForLog(mailErr)
        );
      }
    }

    return jsonNoStore({
      ok: true,
      pausedInvoiceCount: result.pausedInvoiceCount,
      snoozedUntil: result.snoozedUntil,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
