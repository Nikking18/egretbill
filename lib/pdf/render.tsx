import { renderToBuffer } from '@react-pdf/renderer';
import type { BusinessProfile, Invoice } from '../types';
import { calculateInvoiceTotals, calculateLineItemTotal, getInvoiceCurrency } from '../calculations';
import { getEntitlements, resolveTemplate, type Plan } from '../entitlements';
import type { PublicStatementBundle } from '../server/statements';
import type { WorkspaceTaxSummaryResult } from '../server/taxSummary';
import { registerPdfFonts } from './fonts';
import { InvoiceDocument } from './InvoiceDocument';
import { StatementDocument } from './StatementDocument';
import { TaxSummaryDocument, type TaxFilingProfile } from './TaxSummaryDocument';

export const PDF_RENDER_TIMEOUT_MS = 25_000;

async function renderToBufferWithTimeout(
  element: Parameters<typeof renderToBuffer>[0],
  timeoutMs = PDF_RENDER_TIMEOUT_MS
): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`PDF rendering timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([renderToBuffer(element), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RenderPolicy {
  plan: Plan;
  watermark: boolean;
  logoOnExport: boolean;
}

export function policyFor(plan: Plan): RenderPolicy {
  const e = getEntitlements(plan);
  return { plan, watermark: e.watermark, logoOnExport: e.logoOnExport };
}

function resolveActiveLateFeeLineItemId(invoice: Invoice, currencyCode: string): string | undefined {
  if (!invoice.lateFeeAppliedAt || invoice.lateFeeWaivedAt) {
    return undefined;
  }
  const explicitId = (invoice as Invoice & { lateFeeLineItemId?: string | null }).lateFeeLineItemId;
  if (typeof explicitId === 'string' && explicitId.trim()) {
    return explicitId.trim();
  }
  if (!(invoice.lateFeeAmount && invoice.lateFeeAmount > 0)) {
    return undefined;
  }
  const labelLower = (invoice.lateFeeRule?.label || 'late fee').trim().toLowerCase();
  const matched = invoice.lineItems.find(
    (li) =>
      !li.taxable &&
      li.description.toLowerCase().includes(labelLower) &&
      Math.abs(calculateLineItemTotal(li, currencyCode) - invoice.lateFeeAmount!) < 0.01
  );
  return matched?.id;
}

/**
 * Render an invoice to PDF bytes on the server.
 * Everything that matters for tiers is decided here, never by the browser:
 * - totals are recomputed from line items
 * - the logo is stripped unless the plan allows it
 * - Pro-only templates fall back to Classic
 * - the guest watermark is drawn into the PDF
 */
export async function renderInvoicePdf(invoice: Invoice, profile: BusinessProfile, policy: RenderPolicy): Promise<Buffer> {
  registerPdfFonts();

  const currency = getInvoiceCurrency(invoice, profile);
  const totals = calculateInvoiceTotals(
    invoice.lineItems,
    invoice.invoiceDiscountType,
    invoice.invoiceDiscountValue,
    invoice.taxRate,
    invoice.shippingFee,
    invoice.amountPaid,
    invoice.status,
    currency.code,
    {
      reverseCharge: invoice.reverseCharge,
      smallBusinessExempt: invoice.smallBusinessExempt,
      secondaryTaxRate: invoice.secondaryTaxRate,
      taxInclusive: invoice.taxMode === 'inclusive',
      withholdingTaxRate: (invoice.withholdingRateBps ?? 0) / 100,
      ratePpm: invoice.taxRatePpm,
      lateFeeLineItemId: resolveActiveLateFeeLineItemId(invoice, currency.code),
    }
  );

  const safeProfile: BusinessProfile = policy.logoOnExport ? profile : { ...profile, logoBase64: '' };

  return renderToBufferWithTimeout(
    <InvoiceDocument
      invoice={invoice}
      profile={safeProfile}
      totals={totals}
      templateStyle={resolveTemplate(policy.plan, invoice.templateStyle)}
      currency={currency}
      watermark={policy.watermark}
      showLogo={policy.logoOnExport}
    />
  );
}

/**
 * Render a client statement PDF summarizing open & partial invoices grouped by currency.
 */
export async function renderStatementPdf(
  bundle: Pick<
    PublicStatementBundle,
    | 'profile'
    | 'client'
    | 'openInvoices'
    | 'openBalanceByCurrency'
    | 'effectivePlan'
  >,
  generatedAtIso: string = new Date().toISOString()
): Promise<Buffer> {
  registerPdfFonts();
  const policy = policyFor(bundle.effectivePlan);
  const safeProfile: BusinessProfile = policy.logoOnExport
    ? bundle.profile
    : { ...bundle.profile, logoBase64: '' };

  return renderToBufferWithTimeout(
    <StatementDocument
      profile={safeProfile}
      client={bundle.client}
      openInvoices={bundle.openInvoices}
      openBalanceByCurrency={bundle.openBalanceByCurrency}
      generatedAtIso={generatedAtIso}
      watermark={policy.watermark}
      showLogo={policy.logoOnExport}
    />
  );
}

/**
 * Render a printable CPA / Tax Filing Summary PDF for a tax year or custom range.
 */
export async function renderTaxSummaryPdf(
  summary: Pick<
    WorkspaceTaxSummaryResult,
    'period' | 'byCurrency' | 'businessProfileSummary' | 'readinessChecks' | 'craGstCliff'
  >,
  filingProfile: TaxFilingProfile = 'us',
  generatedAtIso: string = new Date().toISOString()
): Promise<Buffer> {
  registerPdfFonts();
  return renderToBufferWithTimeout(
    <TaxSummaryDocument
      profile={summary.businessProfileSummary}
      period={summary.period}
      filingProfile={filingProfile}
      byCurrency={summary.byCurrency}
      readinessChecks={summary.readinessChecks}
      craGstCliff={summary.craGstCliff}
      generatedAtIso={generatedAtIso}
    />
  );
}
