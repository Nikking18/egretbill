import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, isNull, ne } from 'drizzle-orm';
import { getEffectivePlan, getEntitlements } from '../../../../../lib/entitlements';
import { getLatestInvoiceApprovals } from '../../../../../lib/server/approvals';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb, type DbOrTx } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import {
  checkDualApprovalForSend,
  getLatestInvoiceEditorUserId,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from '../../../../../lib/server/dualApproval';
import {
  ApiError,
  type ApiErrorCode,
  assertSameOrigin,
  extractPgErrorCode,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
  sanitizeErrorForLog,
} from '../../../../../lib/server/http';
import { validateInvoiceStatusAndPayment } from '../../../../../lib/server/invoiceStatus';
import { quantityToMilli, toMinorUnits } from '../../../../../lib/server/money';
import {
  computeNetPayableMu,
  getActiveLateFeeAmountMu,
  recomputeInvoiceSettlement,
  sumInvoiceSettledAmounts,
} from '../../../../../lib/server/payments';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { InvoicePatchSchema, InvoiceWriteSchema } from '../../../../../lib/server/schemas';
import { encodeInvoiceWrite, serializeInvoice } from '../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../lib/server/session';
import { getObjectStorage } from '../../../../../lib/server/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

const LIVE_STATUSES = new Set(['Sent', 'Viewed', 'Overdue', 'Paid']);

function haveLineItemsChanged(
  existingLines: Array<typeof schema.invoiceLineItems.$inferSelect>,
  nextLines: Array<
    Omit<typeof schema.invoiceLineItems.$inferInsert, 'id' | 'invoiceId' | 'organizationId'>
  >
): boolean {
  if (existingLines.length !== nextLines.length) return true;
  for (let i = 0; i < existingLines.length; i += 1) {
    const a = existingLines[i];
    const b = nextLines[i];
    if (
      a.description !== (b.description ?? '') ||
      a.quantityMilli !== (b.quantityMilli ?? 1000) ||
      a.unitType !== (b.unitType ?? 'hour') ||
      a.unitPriceMu !== (b.unitPriceMu ?? 0) ||
      a.discountMu !== (b.discountMu ?? 0) ||
      a.taxable !== Boolean(b.taxable)
    ) {
      return true;
    }
  }
  return false;
}

function haveClientSnapshotsChanged(
  a: schema.ClientSnapshot | null | undefined,
  b: schema.ClientSnapshot | null | undefined
): boolean {
  return (
    (a?.name ?? '') !== (b?.name ?? '') ||
    (a?.company ?? '') !== (b?.company ?? '') ||
    (a?.email ?? '') !== (b?.email ?? '') ||
    (a?.phone ?? '') !== (b?.phone ?? '') ||
    (a?.taxId ?? '') !== (b?.taxId ?? '') ||
    (a?.address ?? '') !== (b?.address ?? '')
  );
}

const ISSUER_SERVER_MANAGED_EXCLUDED_KEYS = new Set([
  'lateFeeAppliedAt',
  'lateFeeLineItemId',
  'lateFeeAmountMu',
  'lateFeeWaivedAt',
  'agreementAcceptedAt',
]);

function normalizeIssuerSnapshotForMaterialCheck(
  snap: schema.IssuerSnapshot | null | undefined
): string {
  if (!snap) {
    return JSON.stringify({
      name: '',
      ownerName: '',
      email: '',
      phone: '',
      website: '',
      address: '',
      taxId: '',
      documentType: 'invoice',
      serviceDate: '',
      reverseCharge: false,
      smallBusinessExempt: false,
      secondaryTaxLabel: '',
      secondaryTaxRate: 0,
      lateFeeOptOut: false,
      agreementTitle: '',
      agreementBody: '',
      isChangeOrder: false,
      progressDraw: null,
      lateFeeRule: null,
    });
  }
  const normalized: Record<string, unknown> = {
    name: snap.name ?? '',
    ownerName: snap.ownerName ?? '',
    email: snap.email ?? '',
    phone: snap.phone ?? '',
    website: snap.website ?? '',
    address: snap.address ?? '',
    taxId: snap.taxId ?? '',
    documentType: snap.documentType ?? 'invoice',
    serviceDate: snap.serviceDate ?? '',
    reverseCharge: Boolean(snap.reverseCharge),
    smallBusinessExempt: Boolean(snap.smallBusinessExempt),
    secondaryTaxLabel: snap.secondaryTaxLabel ?? '',
    secondaryTaxRate:
      typeof snap.secondaryTaxRate === 'number' && Number.isFinite(snap.secondaryTaxRate)
        ? snap.secondaryTaxRate
        : 0,
    lateFeeOptOut: Boolean(snap.lateFeeOptOut),
    agreementTitle: snap.agreementTitle ?? '',
    agreementBody: snap.agreementBody ?? '',
    isChangeOrder: Boolean(snap.isChangeOrder),
    progressDraw: snap.progressDraw ?? null,
    lateFeeRule: snap.lateFeeRule ?? null,
  };
  for (const key of Object.keys(snap).sort()) {
    if (ISSUER_SERVER_MANAGED_EXCLUDED_KEYS.has(key) || key in normalized) continue;
    normalized[key] = (snap as unknown as Record<string, unknown>)[key];
  }
  return JSON.stringify(normalized);
}

function haveIssuerSnapshotsChanged(
  a: schema.IssuerSnapshot | null | undefined,
  b: schema.IssuerSnapshot | null | undefined
): boolean {
  return (
    normalizeIssuerSnapshotForMaterialCheck(a) !==
    normalizeIssuerSnapshotForMaterialCheck(b)
  );
}

async function hasLedgerRows(
  tx: DbOrTx,
  organizationId: string,
  invoiceId: string
): Promise<boolean> {
  const [payRow] = await tx
    .select({ total: count() })
    .from(schema.payments)
    .where(
      and(
        eq(schema.payments.organizationId, organizationId),
        eq(schema.payments.invoiceId, invoiceId)
      )
    );
  if (Number(payRow?.total ?? 0) > 0) return true;

  const [cnRow] = await tx
    .select({ total: count() })
    .from(schema.creditNotes)
    .where(
      and(
        eq(schema.creditNotes.organizationId, organizationId),
        eq(schema.creditNotes.invoiceId, invoiceId)
      )
    );
  return Number(cnRow?.total ?? 0) > 0;
}

export async function GET(req: Request, context: RouteContext) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    await enforceRateLimit({
      key: `invoice-read:${ctx.organization.id}`,
      limit: 240,
      windowSeconds: 60,
      req,
    });
    const { id } = await context.params;
    const validId = parseUuidParam(id);

    const record = await ctx.scoped.getInvoiceWithItems(validId);
    if (!record) {
      throw new ApiError(404, 'not_found', 'Invoice not found.');
    }

    const [attachmentRows, approvalsMap] = await Promise.all([
      getDb()
        .select()
        .from(schema.invoiceAttachments)
        .where(
          ctx.scoped.whereOrg(
            schema.invoiceAttachments,
            eq(schema.invoiceAttachments.invoiceId, validId)
          )
        )
        .orderBy(asc(schema.invoiceAttachments.createdAt)),
      getLatestInvoiceApprovals(getDb(), ctx.organization.id, [validId]),
    ]);

    return jsonNoStore({
      invoice: serializeInvoice(
        record.invoice,
        record.lineItems,
        attachmentRows,
        approvalsMap.get(validId)
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    await enforceRateLimit({
      key: `invoice-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, InvoiceWriteSchema, 512_000);
    const db = getDb();

    const updated = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const existing = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!existing) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }
      if (existing.invoice.voidedAt || existing.invoice.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Voided or cancelled invoices cannot be modified. Create a new invoice instead.'
        );
      }

      const existingCurrency = existing.invoice.currencyCode.trim() || 'USD';
      const incomingAmountPaidMu = toMinorUnits(input.amountPaid, input.currencyCode || existingCurrency);
      const touchesPrivilegedState =
        existing.invoice.status !== 'Draft' ||
        input.status === 'Paid' ||
        input.status === 'Cancelled' ||
        incomingAmountPaidMu !== existing.invoice.amountPaidMu;
      if (touchesPrivilegedState) {
        assertPermission(ctx, 'invoice:privileged_state');
      }

      const verifiedClientId = await scoped.assertClientBelongsToOrg(input.clientId);
      const defaultProfile = await scoped.getDefaultProfile();
      const prevSnap = existing.invoice.issuerSnapshot;
      const entitlements = getEntitlements(
        getEffectivePlan(lockedOrg ?? ctx.organization)
      );
      if (!entitlements.estimateAgreements) {
        const prevAgreementTitle = (prevSnap?.agreementTitle ?? '').trim();
        const prevAgreementBody = (prevSnap?.agreementBody ?? '').trim();
        const nextAgreementTitle = (input.agreementTitle ?? '').trim();
        const nextAgreementBody = (input.agreementBody ?? '').trim();
        if (
          (nextAgreementTitle !== '' && nextAgreementTitle !== prevAgreementTitle) ||
          (nextAgreementBody !== '' && nextAgreementBody !== prevAgreementBody)
        ) {
          throw new ApiError(
            403,
            'plan_required',
            'Estimate scope agreements require a Pro or Business plan.'
          );
        }
      }
      const trackedLateFeeLineId =
        prevSnap?.lateFeeAppliedAt && !prevSnap?.lateFeeWaivedAt && prevSnap?.lateFeeLineItemId
          ? prevSnap.lateFeeLineItemId
          : null;
      const existingLateFeeLine = trackedLateFeeLineId
        ? existing.lineItems.find((li) => li.id === trackedLateFeeLineId) ?? null
        : null;
      const previewCurrency = (input.currencyCode || existingCurrency).toUpperCase();

      let matchedLateFeeIndex = -1;
      if (trackedLateFeeLineId) {
        const matchedByIdIndex = input.lineItems.findIndex(
          (li) => Boolean(li.id) && li.id === trackedLateFeeLineId
        );
        if (matchedByIdIndex !== -1) {
          if (!existingLateFeeLine) {
            throw new ApiError(
              409,
              'conflict',
              'Server-managed late fee line item is out of sync with invoice state.'
            );
          }
          if (previewCurrency !== existingCurrency.toUpperCase()) {
            throw new ApiError(
              409,
              'conflict',
              'Cannot change currency while a late fee is active; waive or remove the late fee first.'
            );
          }
          const submittedLf = input.lineItems[matchedByIdIndex];
          if (
            quantityToMilli(submittedLf.quantity) !== existingLateFeeLine.quantityMilli ||
            toMinorUnits(submittedLf.unitPrice, previewCurrency) !==
              existingLateFeeLine.unitPriceMu ||
            toMinorUnits(submittedLf.discount, previewCurrency) !==
              existingLateFeeLine.discountMu ||
            Boolean(submittedLf.taxable) !== existingLateFeeLine.taxable ||
            submittedLf.description !== existingLateFeeLine.description
          ) {
            throw new ApiError(
              403,
              'forbidden',
              'Server-managed late fee line items cannot be altered directly. Remove or waive the late fee instead.'
            );
          }
          matchedLateFeeIndex = matchedByIdIndex;
        } else if (
          existingLateFeeLine &&
          previewCurrency === existingCurrency.toUpperCase()
        ) {
          matchedLateFeeIndex = input.lineItems.findIndex(
            (li) =>
              !li.id &&
              li.description === existingLateFeeLine.description &&
              quantityToMilli(li.quantity) === existingLateFeeLine.quantityMilli &&
              toMinorUnits(li.unitPrice, previewCurrency) === existingLateFeeLine.unitPriceMu &&
              toMinorUnits(li.discount, previewCurrency) === existingLateFeeLine.discountMu &&
              Boolean(li.taxable) === existingLateFeeLine.taxable
          );
        }
      }
      const lateFeeStillPresent = trackedLateFeeLineId !== null && matchedLateFeeIndex !== -1;
      const lateFeeDeletedByUser = trackedLateFeeLineId !== null && !lateFeeStillPresent;
      const normalizedInput =
        lateFeeStillPresent && !input.lineItems[matchedLateFeeIndex]?.id
          ? {
              ...input,
              lineItems: input.lineItems.map((li, idx) =>
                idx === matchedLateFeeIndex ? { ...li, id: trackedLateFeeLineId! } : li
              ),
            }
          : input;

      const encoded = encodeInvoiceWrite(normalizedInput, {
        defaultProfile,
        verifiedClientId,
        activeLateFeeLineItemId: lateFeeStillPresent ? trackedLateFeeLineId : null,
      });

      const targetCurrency =
        encoded.invoiceValues.currencyCode || existingCurrency;
      const requestedAmountPaidMu = toMinorUnits(input.amountPaid, targetCurrency);
      const nextGrandTotalMu = encoded.invoiceValues.grandTotalMu ?? 0;
      const nextWithholdingBps = encoded.invoiceValues.withholdingRateBps ?? 0;
      const activeLateFeeMu =
        lateFeeStillPresent && matchedLateFeeIndex !== -1
          ? (() => {
              const li = encoded.lineItemValues[matchedLateFeeIndex];
              if (!li) return 0;
              return Math.max(
                0,
                Math.round(((li.quantityMilli ?? 1000) * (li.unitPriceMu ?? 0)) / 1000) -
                  (li.discountMu ?? 0)
              );
            })()
          : 0;
      const nextNetPayableMu = computeNetPayableMu(
        nextGrandTotalMu,
        nextWithholdingBps,
        activeLateFeeMu
      );
      const ledgerExists = await hasLedgerRows(tx, ctx.organization.id, validId);

      if (
        (ledgerExists || existing.invoice.amountPaidMu > 0) &&
        targetCurrency.toUpperCase() !== existingCurrency.toUpperCase()
      ) {
        throw new ApiError(
          409,
          'conflict',
          'Cannot change currency on an invoice that already has recorded payments or credit notes.'
        );
      }

      const progressDrawMeta = prevSnap?.progressDraw;
      if (progressDrawMeta) {
        const sourceQuoteId =
          progressDrawMeta.sourceQuoteId || existing.invoice.convertedFromId;
        if (sourceQuoteId) {
          const [sourceQuoteRow] = await tx
            .select({ grandTotalMu: schema.invoices.grandTotalMu })
            .from(schema.invoices)
            .where(
              scoped.whereOrg(schema.invoices, eq(schema.invoices.id, sourceQuoteId))
            )
            .limit(1);
          const linkedDrawRows = await tx
            .select({
              id: schema.invoices.id,
              status: schema.invoices.status,
              voidedAt: schema.invoices.voidedAt,
              grandTotalMu: schema.invoices.grandTotalMu,
              issuerSnapshot: schema.invoices.issuerSnapshot,
            })
            .from(schema.invoices)
            .where(
              scoped.whereOrg(
                schema.invoices,
                eq(schema.invoices.convertedFromId, sourceQuoteId),
                ne(schema.invoices.id, validId)
              )
            );
          const otherBilledMu = linkedDrawRows
            .filter(
              (inv) =>
                !inv.voidedAt &&
                inv.status !== 'Cancelled' &&
                inv.issuerSnapshot?.isChangeOrder !== true &&
                Boolean(inv.issuerSnapshot?.progressDraw)
            )
            .reduce((sum, inv) => sum + Math.max(0, inv.grandTotalMu), 0);
          const metaQuoteTotalMu = (
            progressDrawMeta as schema.ProgressDrawMeta & {
              sourceQuoteGrandTotalMu?: unknown;
            }
          ).sourceQuoteGrandTotalMu;
          const sourceQuoteGrandTotalMu =
            sourceQuoteRow?.grandTotalMu ??
            (typeof metaQuoteTotalMu === 'number' && Number.isFinite(metaQuoteTotalMu)
              ? Math.round(metaQuoteTotalMu)
              : null);
          if (
            typeof sourceQuoteGrandTotalMu === 'number' &&
            sourceQuoteGrandTotalMu > 0
          ) {
            const maxAllowedGrandTotalMu = Math.max(
              0,
              sourceQuoteGrandTotalMu - otherBilledMu
            );
            if (nextGrandTotalMu > maxAllowedGrandTotalMu) {
              throw new ApiError(
                409,
                'conflict',
                'Progress draw total cannot exceed the remaining unbilled balance of the source quote.'
              );
            }
          }
        }
      }

      let targetStatus = input.status;
      let targetAmountPaidMu = existing.invoice.amountPaidMu;
      let targetBalanceDueMu = existing.invoice.balanceDueMu;
      let settledBeforeMu = 0;

      if (!ledgerExists) {
        const validatedState = validateInvoiceStatusAndPayment({
          currentStatus: existing.invoice.status,
          requestedStatus: input.status,
          grandTotalMu: nextGrandTotalMu,
          withholdingRateBps: nextWithholdingBps,
          activeLateFeeMu,
          currentAmountPaidMu: existing.invoice.amountPaidMu,
          requestedAmountPaidMu,
        });
        targetStatus = validatedState.status;
        targetAmountPaidMu = validatedState.amountPaidMu;
        targetBalanceDueMu = validatedState.balanceDueMu;
      } else {
        if (
          input.status !== 'Paid' &&
          requestedAmountPaidMu > 0 &&
          requestedAmountPaidMu !== existing.invoice.amountPaidMu
        ) {
          throw new ApiError(
            400,
            'validation_error',
            'Cannot edit amount paid directly when payments or credit notes exist. Use the Payments & Credits drawer instead.'
          );
        }

        const settled = await sumInvoiceSettledAmounts(tx, ctx.organization.id, validId);
        settledBeforeMu = settled.totalSettledMu;

        if (
          input.status === 'Paid' &&
          requestedAmountPaidMu > 0 &&
          requestedAmountPaidMu !== nextNetPayableMu &&
          requestedAmountPaidMu !== settledBeforeMu
        ) {
          throw new ApiError(
            400,
            'validation_error',
            'Cannot set a mismatched amountPaid when payments or credit notes exist. Omit amountPaid to settle the remaining balance via the Payments & Credits ledger.'
          );
        }

        const bypassSettledRejection =
          input.status !== 'Paid' && nextNetPayableMu <= settledBeforeMu;
        if (bypassSettledRejection) {
          assertPermission(ctx, 'invoice:privileged_state');
        }

        const validatedState = validateInvoiceStatusAndPayment({
          currentStatus: existing.invoice.status,
          requestedStatus: input.status,
          grandTotalMu: nextGrandTotalMu,
          withholdingRateBps: nextWithholdingBps,
          activeLateFeeMu,
          currentAmountPaidMu: settledBeforeMu,
          requestedAmountPaidMu: bypassSettledRejection ? 0 : undefined,
        });
        targetStatus = validatedState.status;
        targetAmountPaidMu = settledBeforeMu;
        targetBalanceDueMu = Math.max(0, nextNetPayableMu - settledBeforeMu);
      }

      const approvalInvalidated =
        existing.invoice.estimateApprovedAt != null &&
        (haveLineItemsChanged(existing.lineItems, encoded.lineItemValues) ||
          (encoded.invoiceValues.grandTotalMu ?? 0) !== existing.invoice.grandTotalMu ||
          (encoded.invoiceValues.taxRateBps ?? 0) !== existing.invoice.taxRateBps ||
          (encoded.invoiceValues.taxRatePpm ?? (encoded.invoiceValues.taxRateBps ?? 0) * 100) !==
            (existing.invoice.taxRatePpm ?? existing.invoice.taxRateBps * 100) ||
          (encoded.invoiceValues.discountType ?? 'flat') !== existing.invoice.discountType ||
          (encoded.invoiceValues.discountValue ?? 0) !== existing.invoice.discountValue ||
          (encoded.invoiceValues.shippingFeeMu ?? 0) !== existing.invoice.shippingFeeMu ||
          (encoded.invoiceValues.withholdingRateBps ?? 0) !==
            (existing.invoice.withholdingRateBps ?? 0) ||
          (encoded.invoiceValues.depositRequiredMu ?? null) !==
            (existing.invoice.depositRequiredMu ?? null) ||
          targetCurrency !== existingCurrency ||
          (encoded.invoiceValues.terms ?? '') !== (existing.invoice.terms ?? '') ||
          (encoded.invoiceValues.notes ?? '') !== (existing.invoice.notes ?? '') ||
          (encoded.invoiceValues.paymentLink ?? '') !== (existing.invoice.paymentLink ?? '') ||
          (encoded.invoiceValues.issuerSnapshot?.documentType ?? 'invoice') !==
            (existing.invoice.issuerSnapshot?.documentType ?? 'invoice') ||
          (encoded.invoiceValues.issuerSnapshot?.agreementTitle ?? '') !==
            (existing.invoice.issuerSnapshot?.agreementTitle ?? '') ||
          (encoded.invoiceValues.issuerSnapshot?.agreementBody ?? '') !==
            (existing.invoice.issuerSnapshot?.agreementBody ?? ''));

      // Preserve frozen issuer identity fields on already-issued invoices, and ALWAYS
      // preserve server-managed JSONB metadata so Builder edits never wipe them.
      // If an approved estimate was invalidated, clear agreementAcceptedAt; if the user
      // deleted an active late-fee line item, clear active late-fee applied metadata.
      const nextSnap = encoded.invoiceValues.issuerSnapshot;
      const serverManagedSnap = prevSnap
        ? {
            ...(prevSnap.progressDraw ? { progressDraw: prevSnap.progressDraw } : {}),
            ...(prevSnap.isChangeOrder === true ? { isChangeOrder: true } : {}),
            ...(prevSnap.lateFeeRule ? { lateFeeRule: prevSnap.lateFeeRule } : {}),
            ...(!lateFeeDeletedByUser && prevSnap.lateFeeAppliedAt
              ? { lateFeeAppliedAt: prevSnap.lateFeeAppliedAt }
              : {}),
            ...(!lateFeeDeletedByUser && prevSnap.lateFeeLineItemId
              ? { lateFeeLineItemId: prevSnap.lateFeeLineItemId }
              : {}),
            ...(!lateFeeDeletedByUser &&
            (activeLateFeeMu > 0 || typeof prevSnap.lateFeeAmountMu === 'number')
              ? {
                  lateFeeAmountMu:
                    activeLateFeeMu > 0 ? activeLateFeeMu : prevSnap.lateFeeAmountMu,
                }
              : {}),
            ...(prevSnap.lateFeeWaivedAt ? { lateFeeWaivedAt: prevSnap.lateFeeWaivedAt } : {}),
            ...(!approvalInvalidated && prevSnap.agreementAcceptedAt
              ? { agreementAcceptedAt: prevSnap.agreementAcceptedAt }
              : {}),
          }
        : {};
      const hasServerManaged = Object.keys(serverManagedSnap).length > 0;
      const preservedIssuerSnapshot =
        existing.invoice.status !== 'Draft' && prevSnap
          ? {
              ...nextSnap,
              name: prevSnap.name,
              ownerName: prevSnap.ownerName,
              email: prevSnap.email,
              phone: prevSnap.phone,
              website: prevSnap.website,
              address: prevSnap.address,
              ...('taxId' in prevSnap ? { taxId: prevSnap.taxId ?? '' } : {}),
              ...serverManagedSnap,
            }
          : hasServerManaged
            ? {
                ...(nextSnap ?? {
                  name: '',
                  ownerName: '',
                  email: '',
                  phone: '',
                  website: '',
                  address: '',
                }),
                ...serverManagedSnap,
              }
            : nextSnap;

      const effectiveTargetStatus =
        ledgerExists && nextNetPayableMu <= settledBeforeMu ? 'Paid' : targetStatus;

      if (
        getEffectivePlan(lockedOrg ?? ctx.organization) === 'business' &&
        LIVE_STATUSES.has(effectiveTargetStatus)
      ) {
        const dualPolicy = parseDualApprovalPolicy((lockedOrg ?? ctx.organization).metadata);
        const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        const sourceQuoteGrandTotalMu = await resolveSourceQuoteGrandTotalMu(
          tx,
          ctx.organization.id,
          {
            convertedFromId: existing.invoice.convertedFromId,
            issuerSnapshot: preservedIssuerSnapshot ?? existing.invoice.issuerSnapshot,
          }
        );
        if (
          requiresDualApproval(
            dualPolicy,
            nextGrandTotalMu,
            preservedIssuerSnapshot?.documentType,
            targetCurrency,
            defaultCurrencyCode,
            sourceQuoteGrandTotalMu
          )
        ) {
          const [latestApprovals, lastEditorUserId] = await Promise.all([
            getLatestInvoiceApprovals(tx, ctx.organization.id, [validId]),
            getLatestInvoiceEditorUserId(tx, ctx.organization.id, validId),
          ]);
          const candidateLineItems = encoded.lineItemValues.map((li, idx) => ({
            ...(lateFeeStillPresent && idx === matchedLateFeeIndex && trackedLateFeeLineId
              ? { id: trackedLateFeeLineId }
              : normalizedInput.lineItems[idx]?.id
                ? { id: normalizedInput.lineItems[idx].id }
                : {}),
            position: li.position,
            description: li.description ?? '',
            quantityMilli: li.quantityMilli ?? 1000,
            unitType: li.unitType ?? 'hour',
            unitPriceMu: li.unitPriceMu ?? 0,
            discountMu: li.discountMu ?? 0,
            taxable: Boolean(li.taxable),
          }));
          const approvalCheck = checkDualApprovalForSend({
            policy: dualPolicy,
            invoice: {
              ...existing.invoice,
              ...encoded.invoiceValues,
              currencyCode: targetCurrency,
              issuerSnapshot: preservedIssuerSnapshot,
              grandTotalMu: nextGrandTotalMu,
              createdByUserId: existing.invoice.createdByUserId,
            },
            defaultCurrencyCode,
            lineItems: candidateLineItems,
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

      const [updatedInv] = await tx
        .update(schema.invoices)
        .set({
          ...encoded.invoiceValues,
          status: targetStatus,
          amountPaidMu: targetAmountPaidMu,
          balanceDueMu: targetBalanceDueMu,
          issuerSnapshot: preservedIssuerSnapshot,
          ...(approvalInvalidated
            ? {
                estimateApprovedAt: null,
                estimateApprovedBy: null,
                estimateSignatureType: null,
                estimateSignatureData: null,
                estimateSignerTitle: null,
                estimateSignerEmail: null,
                estimateSignedIpHash: null,
              }
            : {}),
          cachedPdfStorageKey: null,
          pdfContentHash: null,
          updatedAt: new Date(),
        })
        .where(
          scoped.whereOrg(
            schema.invoices,
            eq(schema.invoices.id, validId),
            isNull(schema.invoices.voidedAt),
            ne(schema.invoices.status, 'Cancelled')
          )
        )
        .returning();

      if (!updatedInv) {
        throw new ApiError(409, 'already_voided', 'This invoice can no longer be edited.');
      }

      let finalInv = updatedInv;
      if (ledgerExists) {
        if (input.status === 'Paid' && settledBeforeMu < nextNetPayableMu) {
          await tx.insert(schema.payments).values({
            organizationId: ctx.organization.id,
            direction: 'inbound',
            invoiceId: validId,
            provider: 'manual',
            providerPaymentId: null,
            idempotencyKey: `manual_settle:${validId}:${randomUUID()}`,
            amountMu: nextNetPayableMu - settledBeforeMu,
            refundedMu: 0,
            currencyCode: targetCurrency,
            method: 'other',
            reference: 'Marked Paid',
            status: 'succeeded',
            evidenceType: 'manual_recorded',
            recordedByUserId: ctx.user.id,
            notes: 'Manual settlement recorded via invoice update.',
            paidAt: new Date(),
          });
        }
        const recomputed = await recomputeInvoiceSettlement(tx, ctx.organization.id, validId);
        if (recomputed) {
          finalInv = recomputed.invoice;
        }
      }

      await tx
        .delete(schema.invoiceLineItems)
        .where(
          scoped.whereOrg(
            schema.invoiceLineItems,
            eq(schema.invoiceLineItems.invoiceId, validId)
          )
        );

      let newLines: (typeof schema.invoiceLineItems.$inferSelect)[] = [];
      if (encoded.lineItemValues.length > 0) {
        newLines = await tx
          .insert(schema.invoiceLineItems)
          .values(
            encoded.lineItemValues.map((li, idx) => ({
              ...li,
              ...(lateFeeStillPresent && idx === matchedLateFeeIndex && trackedLateFeeLineId
                ? { id: trackedLateFeeLineId }
                : {}),
              invoiceId: validId,
              organizationId: ctx.organization.id,
            }))
          )
          .returning();
      }

      if (approvalInvalidated) {
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'estimate.approval_invalidated',
            entityType: 'invoice',
            entityId: validId,
            diff: {
              invoiceNumber: finalInv.invoiceNumber,
              previousApprovedBy: existing.invoice.estimateApprovedBy ?? null,
              previousApprovedAt: existing.invoice.estimateApprovedAt
                ? existing.invoice.estimateApprovedAt.toISOString()
                : null,
            },
            req,
          },
          tx
        );
      }

      const hasMaterialChanges =
        haveLineItemsChanged(existing.lineItems, encoded.lineItemValues) ||
        (encoded.invoiceValues.invoiceNumber ?? '') !==
          (existing.invoice.invoiceNumber ?? '') ||
        (encoded.invoiceValues.clientId ?? null) !== (existing.invoice.clientId ?? null) ||
        (encoded.invoiceValues.issueDate ?? '') !== (existing.invoice.issueDate ?? '') ||
        (encoded.invoiceValues.dueDate ?? null) !== (existing.invoice.dueDate ?? null) ||
        (encoded.invoiceValues.paymentTerms ?? '') !==
          (existing.invoice.paymentTerms ?? '') ||
        targetCurrency.trim().toUpperCase() !== existingCurrency.trim().toUpperCase() ||
        (encoded.invoiceValues.currencySymbol ?? '') !==
          (existing.invoice.currencySymbol ?? '') ||
        (encoded.invoiceValues.taxRateBps ?? 0) !== (existing.invoice.taxRateBps ?? 0) ||
        (encoded.invoiceValues.taxRatePpm ??
          (encoded.invoiceValues.taxRateBps ?? 0) * 100) !==
          (existing.invoice.taxRatePpm ?? existing.invoice.taxRateBps * 100) ||
        (encoded.invoiceValues.discountType ?? 'flat') !==
          (existing.invoice.discountType ?? 'flat') ||
        (encoded.invoiceValues.discountValue ?? 0) !==
          (existing.invoice.discountValue ?? 0) ||
        (encoded.invoiceValues.shippingFeeMu ?? 0) !==
          (existing.invoice.shippingFeeMu ?? 0) ||
        (encoded.invoiceValues.withholdingRateBps ?? 0) !==
          (existing.invoice.withholdingRateBps ?? 0) ||
        (encoded.invoiceValues.depositRequiredMu ?? null) !==
          (existing.invoice.depositRequiredMu ?? null) ||
        finalInv.grandTotalMu !== existing.invoice.grandTotalMu ||
        finalInv.taxTotalMu !== existing.invoice.taxTotalMu ||
        finalInv.subtotalMu !== existing.invoice.subtotalMu ||
        (encoded.invoiceValues.notes ?? '') !== (existing.invoice.notes ?? '') ||
        (encoded.invoiceValues.terms ?? '') !== (existing.invoice.terms ?? '') ||
        (encoded.invoiceValues.paymentInstructions ?? '') !==
          (existing.invoice.paymentInstructions ?? '') ||
        (encoded.invoiceValues.paymentLink ?? '') !==
          (existing.invoice.paymentLink ?? '') ||
        (encoded.invoiceValues.templateStyle ?? 'classic') !==
          (existing.invoice.templateStyle ?? 'classic') ||
        (encoded.invoiceValues.invoiceLanguage?.trim() || 'en') !==
          (existing.invoice.invoiceLanguage?.trim() || 'en') ||
        (encoded.invoiceValues.projectTitle ?? '') !==
          (existing.invoice.projectTitle ?? '') ||
        (encoded.invoiceValues.poNumber ?? '') !== (existing.invoice.poNumber ?? '') ||
        (encoded.invoiceValues.taxMode ?? 'exclusive') !==
          (existing.invoice.taxMode ?? 'exclusive') ||
        haveClientSnapshotsChanged(
          existing.invoice.clientSnapshot,
          encoded.invoiceValues.clientSnapshot
        ) ||
        haveIssuerSnapshotsChanged(
          existing.invoice.issuerSnapshot,
          finalInv.issuerSnapshot
        );

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'invoice.updated',
          entityType: 'invoice',
          entityId: validId,
          diff: {
            invoiceNumber: finalInv.invoiceNumber,
            previousStatus: existing.invoice.status,
            nextStatus: finalInv.status,
            previousGrandTotalMu: existing.invoice.grandTotalMu,
            nextGrandTotalMu: finalInv.grandTotalMu,
            previousAmountPaidMu: existing.invoice.amountPaidMu,
            nextAmountPaidMu: finalInv.amountPaidMu,
            statusOrPaymentOnly: !hasMaterialChanges,
          },
          req,
        },
        tx
      );

      return { invoice: finalInv, lineItems: newLines };
    });

    const approvalsMap = await getLatestInvoiceApprovals(
      db,
      ctx.organization.id,
      [validId]
    );

    return jsonNoStore({
      invoice: serializeInvoice(
        updated.invoice,
        updated.lineItems,
        undefined,
        approvalsMap.get(validId)
      ),
    });
  } catch (err) {
    if (extractPgErrorCode(err) === '23505') {
      return handleApiError(
        new ApiError(
          409,
          'conflict',
          'An invoice with this invoice number already exists.'
        )
      );
    }
    return handleApiError(err);
  }
}

export async function PATCH(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    await enforceRateLimit({
      key: `invoice-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, InvoicePatchSchema, 32_000);
    const db = getDb();

    const result = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const record = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!record) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }

      const existing = record.invoice;
      if (existing.voidedAt || existing.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Voided or cancelled invoices cannot be modified. Create a new invoice instead.'
        );
      }

      const touchesPrivilegedState =
        input.amountPaid !== undefined ||
        input.status === 'Paid' ||
        existing.status === 'Paid' ||
        input.status === 'Cancelled' ||
        (existing.status !== 'Draft' && input.status !== undefined);
      if (touchesPrivilegedState) {
        assertPermission(ctx, 'invoice:privileged_state');
      }

      const normalizedSnooze =
        input.reminderSnoozedUntil === undefined
          ? undefined
          : input.reminderSnoozedUntil && input.reminderSnoozedUntil.trim()
            ? input.reminderSnoozedUntil.trim()
            : null;

      const clearSnoozedArThreads = async (now: Date) => {
        await tx
          .update(schema.arInboxThreads)
          .set({
            status: 'resolved',
            snoozedUntil: null,
            pauseReason: null,
            updatedAt: now,
          })
          .where(
            scoped.whereOrg(
              schema.arInboxThreads,
              eq(schema.arInboxThreads.invoiceId, validId),
              eq(schema.arInboxThreads.status, 'snoozed'),
              eq(schema.arInboxThreads.autoRemindersPaused, false)
            )
          );
      };

      // Pure reminder snooze update (no status/payment state transition)
      if (
        normalizedSnooze !== undefined &&
        input.status === undefined &&
        input.amountPaid === undefined
      ) {
        const now = new Date();
        const [snoozedRow] = await tx
          .update(schema.invoices)
          .set({
            reminderSnoozedUntil: normalizedSnooze,
            updatedAt: now,
          })
          .where(
            scoped.whereOrg(
              schema.invoices,
              eq(schema.invoices.id, validId),
              isNull(schema.invoices.voidedAt)
            )
          )
          .returning();

        if (!snoozedRow) {
          throw new ApiError(409, 'already_voided', 'This invoice can no longer be edited.');
        }

        if (normalizedSnooze === null) {
          await clearSnoozedArThreads(now);
        }

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'invoice.reminder_snoozed',
            entityType: 'invoice',
            entityId: validId,
            diff: {
              invoiceNumber: existing.invoiceNumber,
              previousSnoozedUntil: existing.reminderSnoozedUntil ?? null,
              nextSnoozedUntil: normalizedSnooze,
              ...(input.reason ? { reason: input.reason } : {}),
            },
            req,
          },
          tx
        );

        return { invoice: snoozedRow, lineItems: record.lineItems };
      }

      const currencyCode = existing.currencyCode.trim() || 'USD';
      const activeLateFeeMu = getActiveLateFeeAmountMu(existing.issuerSnapshot);
      const ledgerExists = await hasLedgerRows(tx, ctx.organization.id, validId);
      let row: typeof schema.invoices.$inferSelect | undefined;

      const enforcePatchDualApproval = async (candidateStatus: string) => {
        if (getEffectivePlan(lockedOrg ?? ctx.organization) !== 'business') return;
        if (!LIVE_STATUSES.has(candidateStatus)) return;
        const dualPolicy = parseDualApprovalPolicy((lockedOrg ?? ctx.organization).metadata);
        if (!dualPolicy.enabled) return;
        const defaultProfile = await scoped.getDefaultProfile();
        const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        const sourceQuoteGrandTotalMu = await resolveSourceQuoteGrandTotalMu(
          tx,
          ctx.organization.id,
          existing
        );
        if (
          !requiresDualApproval(
            dualPolicy,
            existing.grandTotalMu,
            existing.issuerSnapshot?.documentType,
            existing.currencyCode,
            defaultCurrencyCode,
            sourceQuoteGrandTotalMu
          )
        ) {
          return;
        }
        const [latestApprovals, lastEditorUserId] = await Promise.all([
          getLatestInvoiceApprovals(tx, ctx.organization.id, [validId]),
          getLatestInvoiceEditorUserId(tx, ctx.organization.id, validId),
        ]);
        const approvalCheck = checkDualApprovalForSend({
          policy: dualPolicy,
          invoice: existing,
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
      };

      if (!ledgerExists) {
        const validatedState = validateInvoiceStatusAndPayment({
          currentStatus: existing.status,
          requestedStatus: input.status,
          grandTotalMu: existing.grandTotalMu,
          withholdingRateBps: existing.withholdingRateBps,
          activeLateFeeMu,
          currentAmountPaidMu: existing.amountPaidMu,
          requestedAmountPaidMu:
            input.amountPaid !== undefined
              ? toMinorUnits(input.amountPaid, currencyCode)
              : undefined,
        });
        await enforcePatchDualApproval(validatedState.status);

        const [updatedRow] = await tx
          .update(schema.invoices)
          .set({
            status: validatedState.status,
            amountPaidMu: validatedState.amountPaidMu,
            balanceDueMu: validatedState.balanceDueMu,
            ...(normalizedSnooze !== undefined
              ? { reminderSnoozedUntil: normalizedSnooze }
              : {}),
            updatedAt: new Date(),
          })
          .where(
            scoped.whereOrg(
              schema.invoices,
              eq(schema.invoices.id, validId),
              isNull(schema.invoices.voidedAt),
              ne(schema.invoices.status, 'Cancelled')
            )
          )
          .returning();
        row = updatedRow;
      } else {
        if (input.amountPaid !== undefined && input.status !== 'Paid') {
          throw new ApiError(
            400,
            'validation_error',
            'Cannot edit amount paid directly when payments or credit notes exist. Use the Payments & Credits drawer instead.'
          );
        }

        const netPayableMu = computeNetPayableMu(
          existing.grandTotalMu,
          existing.withholdingRateBps,
          activeLateFeeMu
        );
        const settled = await sumInvoiceSettledAmounts(tx, ctx.organization.id, validId);
        if (input.status === 'Paid' && input.amountPaid !== undefined) {
          const explicitPaidMu = toMinorUnits(input.amountPaid, currencyCode);
          if (explicitPaidMu !== netPayableMu && explicitPaidMu !== settled.totalSettledMu) {
            throw new ApiError(
              400,
              'validation_error',
              'Cannot set a mismatched amountPaid when payments or credit notes exist. Omit amountPaid to settle the remaining balance via the Payments & Credits ledger.'
            );
          }
        }
        const validatedState = validateInvoiceStatusAndPayment({
          currentStatus: existing.status,
          requestedStatus: input.status,
          grandTotalMu: existing.grandTotalMu,
          withholdingRateBps: existing.withholdingRateBps,
          activeLateFeeMu,
          currentAmountPaidMu: settled.totalSettledMu,
          requestedAmountPaidMu: undefined,
        });
        await enforcePatchDualApproval(validatedState.status);

        if (input.status === 'Paid' && settled.totalSettledMu < netPayableMu) {
          await tx.insert(schema.payments).values({
            organizationId: ctx.organization.id,
            direction: 'inbound',
            invoiceId: validId,
            provider: 'manual',
            providerPaymentId: null,
            idempotencyKey: `manual_settle:${validId}:${randomUUID()}`,
            amountMu: netPayableMu - settled.totalSettledMu,
            refundedMu: 0,
            currencyCode,
            method: 'other',
            reference: 'Marked Paid',
            status: 'succeeded',
            evidenceType: 'manual_recorded',
            recordedByUserId: ctx.user.id,
            notes: input.reason || 'Manual settlement recorded via status update.',
            paidAt: new Date(),
          });
          const recomputed = await recomputeInvoiceSettlement(tx, ctx.organization.id, validId);
          row = recomputed?.invoice;
          if (row && normalizedSnooze !== undefined) {
            const [snoozedAfterSettle] = await tx
              .update(schema.invoices)
              .set({
                reminderSnoozedUntil: normalizedSnooze,
                updatedAt: new Date(),
              })
              .where(
                scoped.whereOrg(
                  schema.invoices,
                  eq(schema.invoices.id, validId),
                  isNull(schema.invoices.voidedAt)
                )
              )
              .returning();
            row = snoozedAfterSettle ?? row;
          }
        } else {
          const [updatedRow] = await tx
            .update(schema.invoices)
            .set({
              status: validatedState.status,
              amountPaidMu: settled.totalSettledMu,
              balanceDueMu: Math.max(0, netPayableMu - settled.totalSettledMu),
              ...(normalizedSnooze !== undefined
                ? { reminderSnoozedUntil: normalizedSnooze }
                : {}),
              updatedAt: new Date(),
            })
            .where(
              scoped.whereOrg(
                schema.invoices,
                eq(schema.invoices.id, validId),
                isNull(schema.invoices.voidedAt)
              )
            )
            .returning();
          row = updatedRow;
        }
      }

      if (!row) {
        throw new ApiError(409, 'already_voided', 'This invoice can no longer be edited.');
      }

      if (normalizedSnooze === null) {
        await clearSnoozedArThreads(new Date());
      }

      const nextStatus = row.status;
      const nextAmountPaidMu = row.amountPaidMu;
      const nextBalanceDueMu = row.balanceDueMu;

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action:
            nextStatus === 'Paid' && existing.status !== 'Paid'
              ? 'invoice.marked_paid'
              : input.amountPaid !== undefined
                ? 'invoice.payment_updated'
                : 'invoice.updated',
          entityType: 'invoice',
          entityId: validId,
          diff: {
            invoiceNumber: existing.invoiceNumber,
            previousStatus: existing.status,
            nextStatus,
            previousAmountPaidMu: existing.amountPaidMu,
            nextAmountPaidMu,
            previousBalanceDueMu: existing.balanceDueMu,
            nextBalanceDueMu,
            statusOrPaymentOnly: true,
            ...(input.reason ? { reason: input.reason } : {}),
          },
          req,
        },
        tx
      );

      return { invoice: row, lineItems: record.lineItems };
    });

    const approvalsMap = await getLatestInvoiceApprovals(
      db,
      ctx.organization.id,
      [validId]
    );

    return jsonNoStore({
      invoice: serializeInvoice(
        result.invoice,
        result.lineItems,
        undefined,
        approvalsMap.get(validId)
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:delete_own_draft');
    await enforceRateLimit({
      key: `invoice-delete:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = getDb();

    const attachmentKeys = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const existing = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!existing) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }

      if (existing.invoice.status !== 'Draft' || existing.invoice.voidedAt) {
        throw new ApiError(
          409,
          'cannot_delete_issued',
          'Only Draft invoices can be permanently deleted. Use Void to cancel an issued invoice while preserving your audit trail.'
        );
      }

      if (
        ctx.role === 'member' &&
        existing.invoice.createdByUserId !== ctx.user.id
      ) {
        throw new ApiError(
          403,
          'forbidden',
          'Members can only delete Draft invoices they created.'
        );
      }

      if (
        existing.invoice.amountPaidMu > 0 ||
        (await hasLedgerRows(tx, ctx.organization.id, validId))
      ) {
        throw new ApiError(
          409,
          'conflict',
          'Draft invoices with recorded payments or credit notes cannot be deleted. Void the invoice instead to preserve your ledger.'
        );
      }

      const attachmentRows = await tx
        .select({ storageKey: schema.invoiceAttachments.storageKey })
        .from(schema.invoiceAttachments)
        .where(
          scoped.whereOrg(
            schema.invoiceAttachments,
            eq(schema.invoiceAttachments.invoiceId, validId)
          )
        );

      const deleted = await tx
        .delete(schema.invoices)
        .where(
          scoped.whereOrg(
            schema.invoices,
            eq(schema.invoices.id, validId),
            eq(schema.invoices.status, 'Draft'),
            isNull(schema.invoices.voidedAt)
          )
        )
        .returning({ id: schema.invoices.id });

      if (deleted.length === 0) {
        throw new ApiError(
          409,
          'cannot_delete_issued',
          'Only Draft invoices can be permanently deleted.'
        );
      }

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'invoice.draft_deleted',
          entityType: 'invoice',
          entityId: validId,
          diff: {
            invoiceNumber: existing.invoice.invoiceNumber,
            status: existing.invoice.status,
            grandTotalMu: existing.invoice.grandTotalMu,
          },
          req,
        },
        tx
      );

      return attachmentRows.map((r) => r.storageKey);
    });

    if (attachmentKeys.length > 0) {
      const storage = getObjectStorage();
      await Promise.allSettled(
        attachmentKeys.map((key) =>
          storage.delete(key).catch((err) => {
            console.error(
              '[invoices] draft delete attachment cleanup failed:',
              sanitizeErrorForLog(err)
            );
          })
        )
      );
    }

    return jsonNoStore({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
