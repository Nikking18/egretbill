import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan } from '../../../../../../lib/entitlements';
import { getLatestInvoiceApprovals } from '../../../../../../lib/server/approvals';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import { getDb } from '../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  checkDualApprovalForSend,
  getLatestInvoiceEditorUserId,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from '../../../../../../lib/server/dualApproval';
import {
  ApiError,
  type ApiErrorCode,
  assertSameOrigin,
  extractPgErrorCode,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
  resolveAppOrigin,
} from '../../../../../../lib/server/http';
import {
  currencyMinorDigits,
  fromMinorUnits,
  toMinorUnits,
} from '../../../../../../lib/server/money';
import {
  PAYMENT_METHODS,
  computeNetPayableMu,
  ensureLegacyPaymentBackfill,
  getActiveLateFeeAmountMu,
  recomputeInvoiceSettlement,
  serializePayment,
  sumInvoiceSettledAmounts,
} from '../../../../../../lib/server/payments';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { dispatchPaymentReceiptEmail } from '../../../../../../lib/server/receipts';
import { isValidIsoCalendarDate } from '../../../../../../lib/server/schemas';
import { serializeInvoice } from '../../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

const RecordPaymentSchema = z.object({
  amount: z.number().finite().positive('Payment amount must be greater than 0.').max(1e11),
  method: z.enum(PAYMENT_METHODS).optional().default('bank_transfer'),
  reference: z.string().trim().max(200).optional().default(''),
  notes: z.string().trim().max(1000).optional().default(''),
  paidAt: z.string().trim().max(40).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  sendReceipt: z.boolean().optional().default(true),
});

function parsePaidAt(raw: string | undefined): Date {
  if (!raw) return new Date();
  const trimmed = raw.trim();
  if (!trimmed) return new Date();
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoPrefix && !isValidIsoCalendarDate(isoPrefix[1])) {
    throw new ApiError(400, 'validation_error', 'Invalid payment date.');
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, 'validation_error', 'Invalid payment date.');
  }
  return parsed;
}

export async function GET(req: Request, context: RouteContext) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = getDb();

    const record = await ctx.scoped.getInvoiceWithItems(validId);
    if (!record) {
      throw new ApiError(404, 'not_found', 'Invoice not found.');
    }

    const rows = await db
      .select()
      .from(schema.payments)
      .where(
        ctx.scoped.whereOrg(schema.payments, eq(schema.payments.invoiceId, validId))
      )
      .orderBy(desc(schema.payments.paidAt), desc(schema.payments.createdAt));

    const settled = await sumInvoiceSettledAmounts(db, ctx.organization.id, validId);
    const currencyCode = record.invoice.currencyCode.trim() || 'USD';

    return jsonNoStore({
      payments: rows.map(serializePayment),
      summary: {
        paymentNetMu: settled.paymentNetMu,
        creditAppliedMu: settled.creditAppliedMu,
        totalSettledMu: settled.totalSettledMu,
        balanceDueMu: record.invoice.balanceDueMu,
        currencyCode,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:privileged_state');
    await enforceRateLimit({
      key: `payments-write:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, RecordPaymentSchema, 32_000);
    const headerIdemKey = req.headers.get('idempotency-key')?.trim();
    const idempotencyKey = (input.idempotencyKey || headerIdemKey || `manual:${randomUUID()}`).slice(
      0,
      160
    );
    const paidAt = parsePaidAt(input.paidAt);
    const db = getDb();

    const txResult = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const record = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!record) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }

      const inv = record.invoice;
      const currencyCode = inv.currencyCode.trim() || 'USD';
      const amountMu = toMinorUnits(input.amount, currencyCode);

      // Safe idempotent replay (strictly scoped to THIS organization — no cross-org key oracle)
      const [existingPayment] = await tx
        .select()
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.organizationId, ctx.organization.id),
            eq(schema.payments.idempotencyKey, idempotencyKey)
          )
        )
        .limit(1);

      if (existingPayment) {
        if (existingPayment.invoiceId !== validId) {
          throw new ApiError(
            409,
            'conflict',
            'This idempotency key has already been used for another payment.'
          );
        }
        if (
          existingPayment.amountMu !== amountMu ||
          existingPayment.method !== input.method
        ) {
          throw new ApiError(
            409,
            'conflict',
            'This idempotency key has already been used with different payment parameters.'
          );
        }
        return {
          replayed: true,
          payment: existingPayment,
          invoice: inv,
          lineItems: record.lineItems,
          profile: await scoped.getDefaultProfile(),
        };
      }

      if (inv.voidedAt || inv.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Cannot record a payment against a voided invoice.'
        );
      }

      const activeOrg = lockedOrg ?? ctx.organization;
      const defaultProfile = await scoped.getDefaultProfile();
      if (getEffectivePlan(activeOrg) === 'business') {
        const dualPolicy = parseDualApprovalPolicy(activeOrg.metadata);
        const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        const sourceQuoteGrandTotalMu = await resolveSourceQuoteGrandTotalMu(
          tx,
          ctx.organization.id,
          inv
        );
        if (
          requiresDualApproval(
            dualPolicy,
            inv.grandTotalMu,
            inv.issuerSnapshot?.documentType,
            currencyCode,
            defaultCurrencyCode,
            sourceQuoteGrandTotalMu
          )
        ) {
          const [latestApprovals, lastEditorUserId] = await Promise.all([
            getLatestInvoiceApprovals(tx, ctx.organization.id, [validId]),
            getLatestInvoiceEditorUserId(tx, ctx.organization.id, validId),
          ]);
          const approvalCheck = checkDualApprovalForSend({
            policy: dualPolicy,
            invoice: inv,
            defaultCurrencyCode,
            lineItems: record.lineItems,
            latestApproval: latestApprovals.get(validId),
            lastEditorUserId,
            sourceQuoteGrandTotalMu,
          });
          if (!approvalCheck.ok) {
            throw new ApiError(
              403,
              'dual_approval_required' as ApiErrorCode,
              approvalCheck.reason
            );
          }
        }
      }

      if (
        amountMu <= 0 ||
        Math.abs(input.amount - fromMinorUnits(amountMu, currencyCode)) > 1e-9
      ) {
        throw new ApiError(
          400,
          'validation_error',
          currencyMinorDigits(currencyCode) === 0
            ? `${currencyCode} payment amount must be a whole number.`
            : `Payment amount has more decimal places than ${currencyCode} supports.`
        );
      }

      // Preserve any pre-ledger amountPaidMu before inserting the first payment row
      await ensureLegacyPaymentBackfill(tx, inv);

      const settledBefore = await sumInvoiceSettledAmounts(tx, ctx.organization.id, validId);
      const netPayableMu = computeNetPayableMu(
        inv.grandTotalMu,
        inv.withholdingRateBps,
        getActiveLateFeeAmountMu(inv.issuerSnapshot)
      );
      const remainingBeforeMu = Math.max(0, netPayableMu - settledBefore.totalSettledMu);
      if (amountMu > remainingBeforeMu) {
        throw new ApiError(
          400,
          'validation_error',
          'Payment amount exceeds the remaining invoice balance.'
        );
      }

      const [paymentRow] = await tx
        .insert(schema.payments)
        .values({
          organizationId: ctx.organization.id,
          direction: 'inbound',
          invoiceId: validId,
          provider: 'manual',
          providerPaymentId: null,
          idempotencyKey,
          amountMu,
          refundedMu: 0,
          currencyCode,
          method: input.method,
          reference: input.reference,
          status: 'succeeded',
          evidenceType: 'manual_recorded',
          recordedByUserId: ctx.user.id,
          notes: input.notes,
          paidAt,
        })
        .returning();

      const recomputed = await recomputeInvoiceSettlement(tx, ctx.organization.id, validId);
      if (!recomputed) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'payment.recorded',
          entityType: 'payment',
          entityId: paymentRow.id,
          diff: {
            invoiceId: validId,
            invoiceNumber: inv.invoiceNumber,
            amountMu,
            currencyCode,
            method: input.method,
            reference: input.reference,
            idempotencyKey,
            previousStatus: inv.status,
            nextStatus: recomputed.invoice.status,
            nextBalanceDueMu: recomputed.balanceDueMu,
          },
          req,
        },
        tx
      );

      return {
        replayed: false,
        payment: paymentRow,
        invoice: recomputed.invoice,
        lineItems: record.lineItems,
        profile: await scoped.getDefaultProfile(),
      };
    });

    let paymentRow = txResult.payment;
    let receiptSent = false;
    let receiptSkippedReason: string | null = null;

    // Send receipt email strictly AFTER database transaction commit — honoring plan, pause, rate-limit & warm-up cap
    if (!txResult.replayed && input.sendReceipt !== false) {
      const receiptRes = await dispatchPaymentReceiptEmail({
        organizationId: ctx.organization.id,
        invoiceId: validId,
        paymentId: paymentRow.id,
        origin: resolveAppOrigin(req),
        actorUserId: ctx.user.id,
        req,
        organization: ctx.organization,
        invoice: txResult.invoice,
        payment: paymentRow,
        profile: txResult.profile,
        db,
      });
      receiptSent = receiptRes.receiptSent;
      receiptSkippedReason = receiptRes.receiptSkippedReason;
      if (receiptRes.payment) {
        paymentRow = receiptRes.payment;
      }
    }

    return jsonNoStore(
      {
        payment: serializePayment(paymentRow),
        invoice: serializeInvoice(txResult.invoice, txResult.lineItems),
        replayed: txResult.replayed,
        receiptSent,
        receiptSkippedReason,
      },
      txResult.replayed ? 200 : 201
    );
  } catch (err) {
    if (extractPgErrorCode(err) === '23505') {
      return handleApiError(
        new ApiError(409, 'conflict', 'Duplicate payment request detected. Please retry.')
      );
    }
    return handleApiError(err);
  }
}
