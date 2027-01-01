import { FREE_CLOUD_LIMITS, getEffectivePlan, getEntitlements } from '../../../../lib/entitlements';
import { getLatestInvoiceApprovals } from '../../../../lib/server/approvals';
import { getDb } from '../../../../lib/server/db';
import { withOrgScope } from '../../../../lib/server/db/orgScope';
import * as schema from '../../../../lib/server/db/schema';
import {
  parseDualApprovalPolicy,
  requiresDualApproval,
} from '../../../../lib/server/dualApproval';
import {
  ApiError,
  type ApiErrorCode,
  assertSameOrigin,
  extractPgErrorCode,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  planLimitError,
} from '../../../../lib/server/http';
import { validateInvoiceStatusAndPayment } from '../../../../lib/server/invoiceStatus';
import {
  formatLateFeeTermsNotice,
  parseLateFeePolicy,
} from '../../../../lib/server/lateFees';
import { currencyMinorDigits, toMinorUnits } from '../../../../lib/server/money';
import { assertPermission } from '../../../../lib/server/permissions';
import { InvoiceWriteSchema } from '../../../../lib/server/schemas';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import {
  encodeInvoiceWrite,
  generatePublicToken,
  serializeInvoice,
} from '../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function resolveClampedTodayIso(todayParam: string | undefined, now: Date = new Date()): string {
  const serverIso = now.toISOString().slice(0, 10);
  if (!todayParam || !ISO_DATE_RE.test(todayParam)) return serverIso;
  const parsedMs = Date.parse(`${todayParam}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs) || new Date(parsedMs).toISOString().slice(0, 10) !== todayParam) {
    return serverIso;
  }
  const serverMs = Date.parse(`${serverIso}T00:00:00.000Z`);
  const diffDays = Math.abs(parsedMs - serverMs) / 86_400_000;
  return diffDays <= 2 ? todayParam : serverIso;
}

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    await enforceRateLimit({
      key: `invoices-read:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });
    const { searchParams } = new URL(req.url);
    const todayParam = searchParams.get('today')?.trim();
    const todayIso = resolveClampedTodayIso(todayParam);

    await ctx.scoped.markOverdueInvoices(todayIso);
    const records = await ctx.scoped.listInvoicesWithItems();
    const approvalsMap = await getLatestInvoiceApprovals(
      getDb(),
      ctx.organization.id,
      records.map((r) => r.invoice.id)
    );

    return jsonNoStore({
      invoices: records.map((r) =>
        serializeInvoice(r.invoice, r.lineItems, undefined, approvalsMap.get(r.invoice.id))
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    await enforceRateLimit({
      key: `crud-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, InvoiceWriteSchema, 512_000);
    if (
      input.status === 'Paid' ||
      input.status === 'Cancelled' ||
      input.amountPaid > 0
    ) {
      assertPermission(ctx, 'invoice:privileged_state');
    }
    const db = getDb();

    const created = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const effectivePlan = getEffectivePlan(lockedOrg ?? ctx.organization);

      if (effectivePlan === 'free') {
        const current = await scoped.countInvoices();
        if (current >= FREE_CLOUD_LIMITS.maxInvoices) {
          throw planLimitError('invoices', current, FREE_CLOUD_LIMITS.maxInvoices);
        }
      }

      const verifiedClientId = await scoped.assertClientBelongsToOrg(input.clientId);
      const defaultProfile = await scoped.getDefaultProfile();
      const encoded = encodeInvoiceWrite(input, {
        defaultProfile,
        verifiedClientId,
      });

      const entitlements = getEntitlements(effectivePlan);
      if (
        !entitlements.estimateAgreements &&
        (Boolean(input.agreementTitle?.trim()) || Boolean(input.agreementBody?.trim()))
      ) {
        throw new ApiError(
          403,
          'plan_required',
          'Estimate scope agreements require a Pro or Business plan.'
        );
      }
      const docType = input.documentType ?? 'invoice';
      const lateFeePolicy = parseLateFeePolicy((lockedOrg ?? ctx.organization).metadata);
      let finalIssuerSnapshot = encoded.invoiceValues.issuerSnapshot;
      let finalTerms = encoded.invoiceValues.terms ?? '';

      // Snapshot late-fee rule onto new invoices ONLY (never estimates/quotes/receipts or retroactive old rows).
      // Never snapshot ineligible flat late fees onto zero-decimal (e.g. JPY) or mismatched-currency invoices.
      const invoiceCurrency = (encoded.invoiceValues.currencyCode || 'USD').trim().toUpperCase();
      const policyCurrency =
        lateFeePolicy.currencyCode?.trim().toUpperCase() ||
        defaultProfile?.defaultCurrency?.trim().toUpperCase() ||
        invoiceCurrency;
      const isFlatFeeIneligible =
        lateFeePolicy.mode === 'flat' &&
        (currencyMinorDigits(invoiceCurrency) === 0 || policyCurrency !== invoiceCurrency);

      if (
        entitlements.autoLateFees &&
        docType === 'invoice' &&
        lateFeePolicy.enabled &&
        !input.lateFeeOptOut &&
        !isFlatFeeIneligible
      ) {
        const snapshotCurrency =
          lateFeePolicy.mode === 'flat' ? invoiceCurrency : policyCurrency;
        const lateFeeRule: schema.LateFeeRule = {
          enabled: true,
          mode: lateFeePolicy.mode,
          value: lateFeePolicy.value,
          graceDays: lateFeePolicy.graceDays,
          label: lateFeePolicy.label,
          currencyCode: snapshotCurrency,
        };
        finalIssuerSnapshot = {
          ...(finalIssuerSnapshot ?? {
            name: '',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
          }),
          lateFeeRule,
        };
        const notice = formatLateFeeTermsNotice(lateFeeRule, snapshotCurrency);
        if (!finalTerms.includes(notice)) {
          finalTerms = finalTerms.trim() ? `${finalTerms.trim()}\n${notice}` : notice;
        }
      }

      const validatedState = validateInvoiceStatusAndPayment({
        currentStatus: null,
        requestedStatus: input.status,
        grandTotalMu: encoded.invoiceValues.grandTotalMu ?? 0,
        withholdingRateBps: encoded.invoiceValues.withholdingRateBps ?? 0,
        currentAmountPaidMu: 0,
        requestedAmountPaidMu: toMinorUnits(
          input.amountPaid,
          encoded.invoiceValues.currencyCode || 'USD'
        ),
      });

      const LIVE_STATUSES = new Set(['Sent', 'Viewed', 'Overdue', 'Paid']);
      if (effectivePlan === 'business' && LIVE_STATUSES.has(validatedState.status)) {
        const dualPolicy = parseDualApprovalPolicy((lockedOrg ?? ctx.organization).metadata);
        const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        if (
          requiresDualApproval(
            dualPolicy,
            encoded.invoiceValues.grandTotalMu ?? 0,
            finalIssuerSnapshot?.documentType,
            encoded.invoiceValues.currencyCode,
            defaultCurrencyCode
          )
        ) {
          throw new ApiError(
            403,
            'dual_approval_required' as ApiErrorCode,
            'This invoice meets your Dual Approval threshold and must be saved as a Draft and approved by a teammate before issuing.'
          );
        }
      }

      const [insertedInv] = await tx
        .insert(schema.invoices)
        .values({
          ...encoded.invoiceValues,
          issuerSnapshot: finalIssuerSnapshot,
          terms: finalTerms,
          status: validatedState.status,
          amountPaidMu: validatedState.amountPaidMu,
          balanceDueMu: validatedState.balanceDueMu,
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          publicToken: generatePublicToken(),
        })
        .returning();

      let insertedLines: (typeof schema.invoiceLineItems.$inferSelect)[] = [];
      if (encoded.lineItemValues.length > 0) {
        insertedLines = await tx
          .insert(schema.invoiceLineItems)
          .values(
            encoded.lineItemValues.map((li) => ({
              ...li,
              invoiceId: insertedInv.id,
              organizationId: ctx.organization.id,
            }))
          )
          .returning();
      }

      return { invoice: insertedInv, lineItems: insertedLines };
    });

    return jsonNoStore(
      { invoice: serializeInvoice(created.invoice, created.lineItems) },
      201
    );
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
