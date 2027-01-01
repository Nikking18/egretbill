import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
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
  resolveAppOrigin,
  sanitizeErrorForLog,
} from '../../../../../../lib/server/http';
import {
  PAYMENT_METHODS,
  computeNetPayableMu,
  ensureLegacyPaymentBackfill,
  getActiveLateFeeAmountMu,
  recomputeInvoiceSettlement,
  sumInvoiceSettledAmounts,
} from '../../../../../../lib/server/payments';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { dispatchPaymentReceiptEmail } from '../../../../../../lib/server/receipts';
import { isValidIsoCalendarDate } from '../../../../../../lib/server/schemas';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const AllocationSchema = z.object({
  invoiceId: z.string().uuid('Invalid invoice ID.'),
  amountMu: z.number().int().positive('Allocation amount must be positive.').max(Number.MAX_SAFE_INTEGER),
});

const ReconcileItemSchema = z.object({
  depositFingerprint: z.string().trim().min(6).max(80),
  paidAt: z.string().trim().max(40).optional(),
  method: z.enum(PAYMENT_METHODS).default('bank_transfer'),
  reference: z.string().trim().max(200).optional().default(''),
  notes: z.string().trim().max(600).optional().default(''),
  allocations: z.array(AllocationSchema).min(1).max(10),
});

const ApplyReconcileSchema = z.object({
  sendReceipt: z.boolean().optional().default(true),
  items: z.array(ReconcileItemSchema).min(1).max(100),
});

function parsePaidAt(raw: string | undefined): Date {
  if (!raw) return new Date();
  const trimmed = raw.trim();
  if (!trimmed) return new Date();
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoPrefix && !isValidIsoCalendarDate(isoPrefix[1])) {
    throw new ApiError(400, 'validation_error', 'Invalid deposit date.');
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new ApiError(400, 'validation_error', 'Invalid deposit date.');
  }
  return parsed;
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:privileged_state');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Autopilot features require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `reconcile-apply:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, ApplyReconcileSchema, 250_000);
    const db = getDb();
    const now = new Date();
    const batchId = randomUUID();

    const uniqueInvoiceIds = Array.from(
      new Set(input.items.flatMap((item) => item.allocations.map((a) => a.invoiceId)))
    ).sort();

    const txOutcome = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const lockedRows = await tx
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, ctx.organization.id),
            inArray(schema.invoices.id, uniqueInvoiceIds)
          )
        )
        .orderBy(schema.invoices.id)
        .for('update');

      const invoiceMap = new Map<string, typeof schema.invoices.$inferSelect>();
      for (const row of lockedRows) {
        invoiceMap.set(row.id, row);
      }

      for (const invId of uniqueInvoiceIds) {
        const inv = invoiceMap.get(invId);
        if (!inv) {
          throw new ApiError(404, 'not_found', 'One or more selected invoices were not found.');
        }
        if (inv.voidedAt || inv.status === 'Cancelled') {
          throw new ApiError(
            409,
            'already_voided',
            `Cannot apply a payment to voided invoice ${inv.invoiceNumber}.`
          );
        }
      }

      const activeOrg = lockedOrg ?? ctx.organization;
      if (getEffectivePlan(activeOrg) === 'business') {
        const dualPolicy = parseDualApprovalPolicy(activeOrg.metadata);
        if (dualPolicy.enabled) {
          const defaultProfile = await scoped.getDefaultProfile();
          const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD')
            .trim()
            .toUpperCase();
          const sourceQuoteTotalByInvId = new Map<string, number | null>();
          const daInvoiceIds: string[] = [];
          for (const invId of uniqueInvoiceIds) {
            const inv = invoiceMap.get(invId)!;
            const sqTotal = await resolveSourceQuoteGrandTotalMu(
              tx,
              ctx.organization.id,
              inv
            );
            sourceQuoteTotalByInvId.set(invId, sqTotal);
            if (
              requiresDualApproval(
                dualPolicy,
                inv.grandTotalMu,
                inv.issuerSnapshot?.documentType,
                inv.currencyCode,
                defaultCurrencyCode,
                sqTotal
              )
            ) {
              daInvoiceIds.push(invId);
            }
          }
          if (daInvoiceIds.length > 0) {
            const [latestApprovals, lineItemRows] = await Promise.all([
              getLatestInvoiceApprovals(tx, ctx.organization.id, daInvoiceIds),
              tx
                .select()
                .from(schema.invoiceLineItems)
                .where(
                  and(
                    eq(schema.invoiceLineItems.organizationId, ctx.organization.id),
                    inArray(schema.invoiceLineItems.invoiceId, daInvoiceIds)
                  )
                )
                .orderBy(asc(schema.invoiceLineItems.position)),
            ]);
            const linesByInvoice = new Map<
              string,
              Array<typeof schema.invoiceLineItems.$inferSelect>
            >();
            for (const li of lineItemRows) {
              const bucket = linesByInvoice.get(li.invoiceId);
              if (bucket) bucket.push(li);
              else linesByInvoice.set(li.invoiceId, [li]);
            }

            for (const invId of daInvoiceIds) {
              const inv = invoiceMap.get(invId)!;
              const lastEditorUserId = await getLatestInvoiceEditorUserId(
                tx,
                ctx.organization.id,
                invId
              );
              const approvalCheck = checkDualApprovalForSend({
                policy: dualPolicy,
                invoice: inv,
                defaultCurrencyCode,
                lineItems: linesByInvoice.get(invId) ?? [],
                latestApproval: latestApprovals.get(invId),
                lastEditorUserId,
                sourceQuoteGrandTotalMu: sourceQuoteTotalByInvId.get(invId) ?? null,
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
        }
      }

      const backfilledIds = new Set<string>();
      const remainingByInvoice = new Map<string, number>();
      const createdPayments: Array<{
        payment: typeof schema.payments.$inferSelect;
        invoiceId: string;
      }> = [];
      const touchedInvoiceIds = new Set<string>();
      let replayedCount = 0;

      for (const item of input.items) {
        const paidAt = parsePaidAt(item.paidAt);

        for (const alloc of item.allocations) {
          const inv = invoiceMap.get(alloc.invoiceId)!;
          const idempotencyKey = `reconcile:${item.depositFingerprint}:${alloc.invoiceId}`.slice(
            0,
            160
          );

          const [existingPayment] = await tx
            .select()
            .from(schema.payments)
            .where(
              and(
                eq(schema.payments.organizationId, ctx.organization.id),
                eq(schema.payments.idempotencyKey, idempotencyKey),
                eq(schema.payments.status, 'succeeded')
              )
            )
            .limit(1);

          if (existingPayment) {
            replayedCount += 1;
            continue;
          }

          if (!backfilledIds.has(inv.id)) {
            await ensureLegacyPaymentBackfill(tx, inv);
            const settledBefore = await sumInvoiceSettledAmounts(
              tx,
              ctx.organization.id,
              inv.id
            );
            const netPayableMu = computeNetPayableMu(
              inv.grandTotalMu,
              inv.withholdingRateBps,
              getActiveLateFeeAmountMu(inv.issuerSnapshot)
            );
            remainingByInvoice.set(inv.id, Math.max(0, netPayableMu - settledBefore.totalSettledMu));
            backfilledIds.add(inv.id);
          }

          const remainingBeforeMu = remainingByInvoice.get(inv.id) ?? 0;
          if (alloc.amountMu > remainingBeforeMu) {
            throw new ApiError(
              400,
              'validation_error',
              `Allocation exceeds the remaining balance on invoice ${inv.invoiceNumber}.`
            );
          }

          const currencyCode = inv.currencyCode.trim().toUpperCase() || 'USD';
          const [paymentRow] = await tx
            .insert(schema.payments)
            .values({
              organizationId: ctx.organization.id,
              direction: 'inbound',
              invoiceId: inv.id,
              provider: 'manual',
              providerPaymentId: null,
              idempotencyKey,
              amountMu: alloc.amountMu,
              refundedMu: 0,
              currencyCode,
              method: item.method,
              reference: item.reference,
              status: 'succeeded',
              evidenceType: 'manual_recorded',
              recordedByUserId: ctx.user.id,
              notes: item.notes || 'Matched via Smart Payment Matcher',
              paidAt,
            })
            .returning();

          remainingByInvoice.set(inv.id, remainingBeforeMu - alloc.amountMu);
          createdPayments.push({ payment: paymentRow, invoiceId: inv.id });
          touchedInvoiceIds.add(inv.id);
        }
      }

      const invoicesUpdated: Array<{
        id: string;
        invoiceNumber: string;
        status: string;
        balanceDueMu: number;
      }> = [];
      const updatedInvoiceMap = new Map<string, typeof schema.invoices.$inferSelect>();

      for (const invId of touchedInvoiceIds) {
        const recomputed = await recomputeInvoiceSettlement(tx, ctx.organization.id, invId);
        if (recomputed) {
          updatedInvoiceMap.set(invId, recomputed.invoice);
          invoicesUpdated.push({
            id: recomputed.invoice.id,
            invoiceNumber: recomputed.invoice.invoiceNumber,
            status: recomputed.invoice.status,
            balanceDueMu: recomputed.balanceDueMu,
          });
        }
      }

      let agentActionId: string | null = null;
      if (createdPayments.length > 0) {
        const paymentIds = createdPayments.map((c) => c.payment.id);
        const invoiceIds = Array.from(touchedInvoiceIds);
        const auditRow = await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'payment.reconciled_batch',
            entityType: 'payment_batch',
            entityId: batchId,
            diff: {
              paymentCount: paymentIds.length,
              invoiceCount: invoiceIds.length,
              replayedCount,
              sendReceipt: input.sendReceipt,
            },
            req,
          },
          tx
        );

        const [actionRow] = await tx
          .insert(schema.agentActions)
          .values({
            organizationId: ctx.organization.id,
            actionType: 'payment.reconciled',
            entityType: 'payment_batch',
            entityId: batchId,
            trustMode: 'copilot',
            reasoning: `Applied ${paymentIds.length} matched payment(s) across ${invoiceIds.length} invoice(s).`,
            evidenceRefsJson: { batchId, paymentIds, invoiceIds },
            undoPayloadJson: {
              paymentIds,
              invoiceIds,
              sendReceipt: input.sendReceipt,
            },
            auditLogId: auditRow.id,
            status: 'executed',
            createdAt: now,
          })
          .returning({ id: schema.agentActions.id });
        agentActionId = actionRow.id;
      }

      const [defaultProfile] = await tx
        .select()
        .from(schema.businessProfiles)
        .where(
          and(
            eq(schema.businessProfiles.organizationId, ctx.organization.id),
            eq(schema.businessProfiles.isDefault, true)
          )
        )
        .limit(1);

      return {
        createdPayments,
        replayedCount,
        invoicesUpdated,
        updatedInvoiceMap,
        agentActionId,
        defaultProfile: defaultProfile ?? null,
      };
    });

    // Strictly post-commit receipt dispatch
    let receiptsSentCount = 0;
    let receiptsSkippedCount = 0;
    if (input.sendReceipt && txOutcome.createdPayments.length > 0) {
      const origin = resolveAppOrigin(req);
      for (const entry of txOutcome.createdPayments) {
        const inv = txOutcome.updatedInvoiceMap.get(entry.invoiceId);
        if (!inv) {
          receiptsSkippedCount += 1;
          continue;
        }
        try {
          const receiptRes = await dispatchPaymentReceiptEmail({
            organizationId: ctx.organization.id,
            invoiceId: entry.invoiceId,
            paymentId: entry.payment.id,
            origin,
            actorUserId: ctx.user.id,
            req,
            organization: ctx.organization,
            invoice: inv,
            payment: entry.payment,
            profile: txOutcome.defaultProfile,
            db,
          });
          if (receiptRes.receiptSent) receiptsSentCount += 1;
          else receiptsSkippedCount += 1;
        } catch (mailErr) {
          console.error('[reconcile][receipt] dispatch failed:', sanitizeErrorForLog(mailErr));
          receiptsSkippedCount += 1;
        }
      }
    }

    const appliedPaymentCount = txOutcome.createdPayments.length;
    return jsonNoStore(
      {
        batchId,
        agentActionId: txOutcome.agentActionId,
        appliedPaymentCount,
        replayedCount: txOutcome.replayedCount,
        receiptsSentCount,
        receiptsSkippedCount,
        invoicesUpdated: txOutcome.invoicesUpdated,
      },
      appliedPaymentCount > 0 ? 201 : 200
    );
  } catch (err) {
    if (extractPgErrorCode(err) === '23505') {
      return handleApiError(
        new ApiError(409, 'conflict', 'Duplicate reconciliation batch detected. Please retry.')
      );
    }
    return handleApiError(err);
  }
}
