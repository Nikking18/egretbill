import { renderToBuffer } from '@react-pdf/renderer';
import type { BusinessProfile, Invoice } from '../types';
import { calculateInvoiceTotals, calculateLineItemTotal, getInvoiceCurrency } from '../calculations';
import { getEntitlements, resolveTemplate, type Plan } from '../entitlements';
import { ApiError } from '../server/http';
import type { PublicStatementBundle } from '../server/statements';
import type { WorkspaceTaxSummaryResult } from '../server/taxSummary';
import { registerPdfFonts } from './fonts';
import { InvoiceDocument } from './InvoiceDocument';
import { StatementDocument } from './StatementDocument';
import { TaxSummaryDocument, type TaxFilingProfile } from './TaxSummaryDocument';

export const PDF_RENDER_TIMEOUT_MS = 25_000;
export const MAX_CONCURRENT_PDF_RENDERS = 8;
export const MAX_QUEUED_PDF_RENDERS = 32;
export const PDF_QUEUE_WAIT_MS = 10_000;
const PDF_TIMEOUT_SLOT_RECLAIM_GRACE_MS = 10_000;

export class PdfRenderTimeoutError extends ApiError {
  constructor(timeoutMs: number) {
    super(
      504,
      'service_unavailable',
      `PDF rendering timed out after ${Math.round(timeoutMs / 1000)}s. Please simplify the invoice and try again.`
    );
    this.name = 'PdfRenderTimeoutError';
  }
}

let activePdfRenders = 0;
const pdfRenderQueue: Array<() => void> = [];

function releasePdfRenderSlot(): void {
  const next = pdfRenderQueue.shift();
  if (next) {
    next();
  } else {
    activePdfRenders = Math.max(0, activePdfRenders - 1);
  }
}

async function acquirePdfRenderSlot(): Promise<void> {
  if (activePdfRenders < MAX_CONCURRENT_PDF_RENDERS) {
    activePdfRenders += 1;
    return;
  }
  if (pdfRenderQueue.length >= MAX_QUEUED_PDF_RENDERS) {
    throw new ApiError(
      503,
      'service_unavailable',
      'PDF renderer is temporarily busy. Please try again in a moment.',
      { retryAfter: 2 }
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const wake = () => {
      if (settled) return;
      settled = true;
      clearTimeout(waitTimer);
      resolve();
    };
    const waitTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = pdfRenderQueue.indexOf(wake);
      if (idx !== -1) {
        pdfRenderQueue.splice(idx, 1);
      }
      reject(
        new ApiError(
          503,
          'service_unavailable',
          'PDF renderer is temporarily busy. Please try again in a moment.',
          { retryAfter: 2 }
        )
      );
    }, PDF_QUEUE_WAIT_MS);
    pdfRenderQueue.push(wake);
  });
}

export async function renderToBufferWithTimeout(
  element: Parameters<typeof renderToBuffer>[0],
  timeoutMs = PDF_RENDER_TIMEOUT_MS
): Promise<Buffer> {
  await acquirePdfRenderSlot();
  let slotReleased = false;
  let forceReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseOnce = () => {
    if (forceReleaseTimer !== undefined) {
      clearTimeout(forceReleaseTimer);
      forceReleaseTimer = undefined;
    }
    if (!slotReleased) {
      slotReleased = true;
      releasePdfRenderSlot();
    }
  };

  let renderPromise: Promise<Buffer>;
  try {
    renderPromise = Promise.resolve(renderToBuffer(element)).finally(releaseOnce);
  } catch (syncErr) {
    releaseOnce();
    throw syncErr;
  }
  renderPromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Bound worst-case slot retention if an underlying renderPromise hangs indefinitely.
      forceReleaseTimer = setTimeout(releaseOnce, PDF_TIMEOUT_SLOT_RECLAIM_GRACE_MS);
      if (typeof forceReleaseTimer === 'object' && forceReleaseTimer && 'unref' in forceReleaseTimer) {
        forceReleaseTimer.unref();
      }
      reject(new PdfRenderTimeoutError(timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([renderPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RenderPolicy {
  plan: Plan;
  watermark: boolean;
  logoOnExport: boolean;
  estimateAgreements: boolean;
}

export function policyFor(plan: Plan): RenderPolicy {
  const e = getEntitlements(plan);
  return {
    plan,
    watermark: e.watermark,
    logoOnExport: e.logoOnExport,
    estimateAgreements: e.estimateAgreements,
  };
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
  const safeInvoice: Invoice = policy.estimateAgreements
    ? invoice
    : {
        ...invoice,
        agreementTitle: undefined,
        agreementBody: undefined,
        agreementAcceptedAt: undefined,
      };

  return renderToBufferWithTimeout(
    <InvoiceDocument
      invoice={safeInvoice}
      profile={safeProfile}
      totals={totals}
      templateStyle={resolveTemplate(policy.plan, safeInvoice.templateStyle)}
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
