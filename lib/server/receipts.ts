import { and, eq, sql } from 'drizzle-orm';
import { formatCurrency } from '../calculations';
import { getEffectivePlan, getEntitlements } from '../entitlements';
import { renderPaymentReceiptPdf } from '../pdf/ReceiptDocument';
import { sanitizeErrorForLog } from './arAutomation';
import { getDb, type AppDb } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import { countEmailsSentToday, getDailyEmailLimit } from './delivery';
import { normalizeSingleRecipientEmail, sendPaymentReceiptEmail } from './email';
import { ApiError } from './http';
import { fromMinorUnits } from './money';
import { formatPaymentMethodLabel } from './payments';
import { enforceRateLimit } from './rateLimit';

export interface DispatchPaymentReceiptInput {
  organizationId: string;
  invoiceId: string;
  paymentId: string;
  origin: string;
  actorUserId?: string | null;
  req?: Request;
  /** Optional pre-loaded records to avoid extra reads after commit. */
  organization?: typeof schema.organization.$inferSelect;
  invoice?: typeof schema.invoices.$inferSelect;
  payment?: typeof schema.payments.$inferSelect;
  profile?: typeof schema.businessProfiles.$inferSelect | null;
  db?: AppDb;
}

export interface DispatchPaymentReceiptResult {
  receiptSent: boolean;
  receiptSkippedReason: string | null;
  payment: typeof schema.payments.$inferSelect | null;
}

function safeReceiptFilename(invoiceNumber: string): string {
  const cleaned = invoiceNumber
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return `Receipt-${cleaned || 'invoice'}.pdf`;
}

/**
 * Post-commit auto-receipt dispatcher shared across manual recorded payments
 * and verified Stripe Connect webhooks.
 *
 * Guarantees:
 * - Plan, sending-pause, daily warm-up cap, and rate-limit checks run BEFORE claim/send.
 * - Atomic `notifications` row claim (`dedupeKey: pay_receipt:${paymentId}`) prevents duplicate emails.
 * - Receipt PDF rendering is non-fatal (falls back cleanly to HTML-only receipt email).
 */
export async function dispatchPaymentReceiptEmail(
  input: DispatchPaymentReceiptInput
): Promise<DispatchPaymentReceiptResult> {
  const db = input.db ?? getDb();

  const org =
    input.organization ??
    (
      await db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, input.organizationId))
        .limit(1)
    )[0];

  const invoice =
    input.invoice ??
    (
      await db
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, input.organizationId),
            eq(schema.invoices.id, input.invoiceId)
          )
        )
        .limit(1)
    )[0];

  const payment =
    input.payment ??
    (
      await db
        .select()
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.organizationId, input.organizationId),
            eq(schema.payments.id, input.paymentId)
          )
        )
        .limit(1)
    )[0];

  if (!org || !invoice || !payment) {
    return {
      receiptSent: false,
      receiptSkippedReason: 'missing_record',
      payment: payment ?? null,
    };
  }

  if (payment.receiptSentAt) {
    return {
      receiptSent: false,
      receiptSkippedReason: 'already_sent',
      payment,
    };
  }

  if (payment.status !== 'succeeded') {
    return {
      receiptSent: false,
      receiptSkippedReason: 'payment_not_succeeded',
      payment,
    };
  }

  const rawClientEmail = invoice.clientSnapshot?.email || '';
  if (!rawClientEmail.trim()) {
    return {
      receiptSent: false,
      receiptSkippedReason: null,
      payment,
    };
  }
  const clientEmail = normalizeSingleRecipientEmail(rawClientEmail.trim());
  if (!clientEmail) {
    return {
      receiptSent: false,
      receiptSkippedReason: 'invalid_recipient_email',
      payment,
    };
  }

  const effectivePlan = getEffectivePlan(org);
  const canSendEmail = getEntitlements(effectivePlan).email;
  const now = new Date();

  if (!canSendEmail) {
    return {
      receiptSent: false,
      receiptSkippedReason: 'plan_required',
      payment,
    };
  }

  if (org.emailSendingPaused) {
    return {
      receiptSent: false,
      receiptSkippedReason: 'sending_paused',
      payment,
    };
  }

  try {
    await enforceRateLimit({
      key: `receipt-email:${org.id}`,
      limit: 30,
      windowSeconds: 300,
      req: input.req,
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      return {
        receiptSent: false,
        receiptSkippedReason: 'rate_limited',
        payment,
      };
    }
    throw err;
  }

  const dedupeKey = `pay_receipt:${payment.id}`;
  const methodLabel = formatPaymentMethodLabel(payment.method);

  // Atomically lock workspace FOR UPDATE, verify plan/pause/daily warm-up cap,
  // claim notification dedupe key, and reserve the invoiceDeliveries slot BEFORE sending.
  const reservation = await db.transaction(async (tx) => {
    const scoped = withOrgScope(org.id, tx);
    const lockedOrg = await scoped.lockOrgForUpdate();
    if (!lockedOrg) {
      return { kind: 'blocked' as const, reason: 'missing_record' };
    }
    if (lockedOrg.emailSendingPaused || org.emailSendingPaused) {
      return { kind: 'blocked' as const, reason: 'sending_paused' };
    }
    if (!getEntitlements(getEffectivePlan(lockedOrg, now)).email) {
      return { kind: 'blocked' as const, reason: 'plan_required' };
    }

    const [freshPayment] = await tx
      .select({ receiptSentAt: schema.payments.receiptSentAt, status: schema.payments.status })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.organizationId, org.id),
          eq(schema.payments.id, payment.id)
        )
      )
      .limit(1);
    if (!freshPayment || freshPayment.status !== 'succeeded') {
      return { kind: 'blocked' as const, reason: 'payment_not_succeeded' };
    }
    if (freshPayment.receiptSentAt) {
      return { kind: 'blocked' as const, reason: 'already_sent' };
    }

    const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
    const sentToday = await countEmailsSentToday(org.id, now, tx);
    if (sentToday >= dailyLimit) {
      return { kind: 'blocked' as const, reason: 'daily_send_limit' };
    }

    const [insertedNotif] = await tx
      .insert(schema.notifications)
      .values({
        organizationId: org.id,
        invoiceId: invoice.id,
        channel: 'email',
        eventType: 'payment.receipt',
        recipient: clientEmail,
        status: 'queued',
        dedupeKey,
        attempts: 1,
        scheduledFor: now,
        createdAt: now,
      })
      .onConflictDoNothing({ target: schema.notifications.dedupeKey })
      .returning();

    let claimedNotif = insertedNotif;
    if (!claimedNotif) {
      // Allow reclaiming only if a prior attempt ended in 'failed' and receipt was never sent
      const [reclaimed] = await tx
        .update(schema.notifications)
        .set({
          status: 'queued',
          attempts: sql`${schema.notifications.attempts} + 1`,
          lastError: null,
          scheduledFor: now,
        })
        .where(
          and(
            eq(schema.notifications.dedupeKey, dedupeKey),
            eq(schema.notifications.status, 'failed')
          )
        )
        .returning();

      if (!reclaimed) {
        return { kind: 'blocked' as const, reason: 'already_claimed' };
      }
      claimedNotif = reclaimed;
    }

    const [reservedDelivery] = await tx
      .insert(schema.invoiceDeliveries)
      .values({
        organizationId: org.id,
        invoiceId: invoice.id,
        channel: 'email',
        recipient: clientEmail,
        providerMessageId: null,
        status: 'sent',
        note: `Payment receipt (${methodLabel})`,
        createdByUserId: input.actorUserId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return {
      kind: 'reserved' as const,
      claimedNotif,
      reservedDelivery,
    };
  });

  if (reservation.kind === 'blocked') {
    return {
      receiptSent: false,
      receiptSkippedReason: reservation.reason,
      payment,
    };
  }

  const { claimedNotif, reservedDelivery } = reservation;

  const refundReservedDelivery = async () => {
    await db
      .delete(schema.invoiceDeliveries)
      .where(
        and(
          eq(schema.invoiceDeliveries.organizationId, org.id),
          eq(schema.invoiceDeliveries.id, reservedDelivery.id)
        )
      )
      .catch((cleanupErr) => {
        console.error(
          '[receipts] failed to refund reserved delivery row:',
          sanitizeErrorForLog(cleanupErr)
        );
      });
  };

  const profile =
    input.profile !== undefined
      ? input.profile
      : (
          await db
            .select()
            .from(schema.businessProfiles)
            .where(
              and(
                eq(schema.businessProfiles.organizationId, org.id),
                eq(schema.businessProfiles.isDefault, true)
              )
            )
            .limit(1)
        )[0] ?? null;

  const currencyCode = invoice.currencyCode.trim() || 'USD';
  const symbol = invoice.currencySymbol || '$';
  const businessName =
    invoice.issuerSnapshot?.name?.trim() ||
    profile?.name?.trim() ||
    org.name ||
    'Your Vendor';
  const replyTo =
    profile?.emailVerified && profile.email ? profile.email : undefined;
  const hostedUrl = invoice.sentAt
    ? `${input.origin}/i/${invoice.publicToken}`
    : undefined;

  const paymentAmountFormatted = formatCurrency(
    fromMinorUnits(payment.amountMu, currencyCode),
    currencyCode,
    symbol
  );
  const remainingBalanceFormatted = formatCurrency(
    fromMinorUnits(invoice.balanceDueMu, currencyCode),
    currencyCode,
    symbol
  );
  const paidAtFormatted = payment.paidAt.toISOString().slice(0, 10);

  let pdfBuffer: Buffer | undefined;
  let pdfFilename: string | undefined;
  try {
    pdfBuffer = await renderPaymentReceiptPdf({
      businessName,
      businessEmail: invoice.issuerSnapshot?.email || profile?.email || undefined,
      businessAddress: invoice.issuerSnapshot?.address || profile?.address || undefined,
      clientName: invoice.clientSnapshot?.name || 'Client',
      invoiceNumber: invoice.invoiceNumber,
      paymentAmountFormatted,
      remainingBalanceFormatted,
      isPaidInFull: invoice.balanceDueMu <= 0 || invoice.status === 'Paid',
      paidAtFormatted,
      methodLabel,
      reference: payment.reference || undefined,
      receiptId: payment.id.slice(0, 8).toUpperCase(),
    });
    pdfFilename = safeReceiptFilename(invoice.invoiceNumber);
  } catch (pdfErr) {
    console.warn(
      '[receipts] PDF generation failed, falling back to HTML receipt:',
      sanitizeErrorForLog(pdfErr)
    );
  }

  let emailRes: Awaited<ReturnType<typeof sendPaymentReceiptEmail>>;
  try {
    emailRes = await sendPaymentReceiptEmail({
      to: clientEmail,
      replyTo,
      businessName,
      invoiceNumber: invoice.invoiceNumber,
      paymentAmountFormatted,
      remainingBalanceFormatted,
      paidAtFormatted,
      methodLabel,
      reference: payment.reference,
      hostedUrl,
      ...(pdfFilename && pdfBuffer ? { pdfFilename, pdfBuffer } : {}),
    });
  } catch (emailErr) {
    await refundReservedDelivery();
    await db
      .update(schema.notifications)
      .set({ status: 'failed', lastError: sanitizeErrorForLog(emailErr) })
      .where(eq(schema.notifications.id, claimedNotif.id))
      .catch(() => {});

    console.error(
      '[payments] receipt email failed after commit:',
      sanitizeErrorForLog(emailErr)
    );
    return {
      receiptSent: false,
      receiptSkippedReason: 'send_failed',
      payment,
    };
  }

  if (!emailRes.delivered) {
    await refundReservedDelivery();
    await db
      .update(schema.notifications)
      .set({ status: 'failed', lastError: 'provider_skipped' })
      .where(eq(schema.notifications.id, claimedNotif.id))
      .catch(() => {});

    return {
      receiptSent: false,
      receiptSkippedReason: 'provider_skipped',
      payment,
    };
  }

  const sentAt = new Date();
  let updatedPayment: typeof schema.payments.$inferSelect | undefined;
  try {
    updatedPayment = await db.transaction(async (tx) => {
      await tx
        .update(schema.notifications)
        .set({ status: 'sent', sentAt, lastError: null })
        .where(eq(schema.notifications.id, claimedNotif.id));

      await tx
        .update(schema.invoiceDeliveries)
        .set({
          providerMessageId: emailRes.id,
          status: 'sent',
          updatedAt: sentAt,
        })
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, org.id),
            eq(schema.invoiceDeliveries.id, reservedDelivery.id)
          )
        );

      const [updated] = await tx
        .update(schema.payments)
        .set({ receiptSentAt: sentAt, updatedAt: sentAt })
        .where(
          and(
            eq(schema.payments.organizationId, org.id),
            eq(schema.payments.id, payment.id)
          )
        )
        .returning();

      return updated;
    });
  } catch (finalizeErr) {
    console.error(
      '[receipts] post-send DB finalization failed:',
      sanitizeErrorForLog(finalizeErr)
    );
    await db
      .update(schema.notifications)
      .set({ status: 'sent', sentAt, lastError: null })
      .where(eq(schema.notifications.id, claimedNotif.id))
      .catch(() => {});
    await db
      .update(schema.invoiceDeliveries)
      .set({
        providerMessageId: emailRes.id,
        status: 'sent',
        updatedAt: sentAt,
      })
      .where(
        and(
          eq(schema.invoiceDeliveries.organizationId, org.id),
          eq(schema.invoiceDeliveries.id, reservedDelivery.id)
        )
      )
      .catch(() => {});
    try {
      const [bestEffortUpdated] = await db
        .update(schema.payments)
        .set({ receiptSentAt: sentAt, updatedAt: sentAt })
        .where(
          and(
            eq(schema.payments.organizationId, org.id),
            eq(schema.payments.id, payment.id)
          )
        )
        .returning();
      updatedPayment = bestEffortUpdated;
    } catch {}
  }

  return {
    receiptSent: true,
    receiptSkippedReason: null,
    payment: updatedPayment ?? payment,
  };
}
