import { and, asc, eq, gte, inArray, lte, notLike } from 'drizzle-orm';
import { calculateInvoiceTotals } from '../calculations';
import { formatTaxRatePercent } from '../taxRatePresets';
import { getTaxYearBounds, type TaxYearRegime } from '../taxYear';
import type { DbOrTx } from './db';
import * as schema from './db/schema';
import { summarizeExpensesByCurrency, type ExpenseCurrencySummary } from './expenses';
import { ApiError } from './http';
import {
  bpsToPercent,
  fromMinorUnits,
  milliToQuantity,
  resolveEffectiveTaxRatePercent,
  toMinorUnits,
} from './money';
import { computeNetPayableMu, getActiveLateFeeAmountMu } from './payments';

function safeAddMu(current: number, delta: number): number {
  const sum = BigInt(Math.round(current || 0)) + BigInt(Math.round(delta || 0));
  if (sum <= 0n) return 0;
  if (sum >= BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(sum);
}

function safeFromMinorUnits(minor: number, currencyCode: string): number {
  if (!Number.isFinite(minor)) return 0;
  if (minor >= Number.MAX_SAFE_INTEGER) {
    return fromMinorUnits(Number.MAX_SAFE_INTEGER, currencyCode);
  }
  if (minor <= Number.MIN_SAFE_INTEGER) {
    return fromMinorUnits(Number.MIN_SAFE_INTEGER, currencyCode);
  }
  const rounded = Math.round(minor);
  return fromMinorUnits(
    Number.isSafeInteger(rounded) ? rounded : Number.MAX_SAFE_INTEGER,
    currencyCode
  );
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** IRS Form 1099-NEC reporting threshold for tax years beginning before 2026. */
export const IRS_1099_NEC_THRESHOLD_PRE_2026 = 600;
/** IRS Form 1099-NEC reporting threshold for tax years beginning after 2025 (inflation-indexed starting 2027). */
export const IRS_1099_NEC_THRESHOLD_2026 = 2000;
/** Canada CRA GST/HST small-supplier cliff (single calendar quarter OR rolling 4 consecutive calendar quarters). */
export const CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD = 30_000;

export function getIrs1099NecThresholdUsd(taxYear: number | null): number {
  return taxYear !== null && taxYear <= 2025
    ? IRS_1099_NEC_THRESHOLD_PRE_2026
    : IRS_1099_NEC_THRESHOLD_2026;
}

export interface CraGstQuarterRevenue {
  key: string;
  label: string;
  revenueCad: number;
}

export interface CraGstCliffSummary {
  thresholdCad: number;
  singleQuarterMaxCad: number;
  singleQuarterMaxLabel: string | null;
  singleQuarterPct: number;
  singleQuarterExceeded: boolean;
  rollingFourQuartersMaxCad: number;
  rollingFourQuartersWindowLabel: string | null;
  rollingFourQuartersPct: number;
  rollingFourQuartersExceeded: boolean;
  status: 'exceeded' | 'approaching' | 'below';
  quartersEvaluated: CraGstQuarterRevenue[];
}

export type TaxQuarterKey = 'Q1' | 'Q2' | 'Q3' | 'Q4';

export interface TaxSummaryPeriod {
  mode: 'tax_year' | 'custom' | 'all_time';
  taxYear: number | null;
  regime: TaxYearRegime | null;
  startDate: string | null;
  endDate: string | null;
  label: string;
}

export interface TaxRateBreakdownItem {
  key: string;
  label: string;
  invoiceCount: number;
  taxableMu: number;
  taxable: number;
  taxMu: number;
  tax: number;
}

export interface TaxQuarterBreakdownItem {
  quarter: TaxQuarterKey;
  label: string;
  startDate: string;
  endDate: string;
  invoiceCount: number;
  billedNetMu: number;
  billedNet: number;
  billedGrossMu: number;
  billedGross: number;
  taxCollectedMu: number;
  taxCollected: number;
  cashCollectedMu: number;
  cashCollected: number;
}

export interface ClientAnnualTaxSummaryItem {
  clientKey: string;
  clientId: string | null;
  clientName: string;
  clientCompany: string;
  clientEmail: string;
  clientTaxId: string;
  invoiceCount: number;
  paidCount: number;
  billedNetMu: number;
  billedNet: number;
  billedGrossMu: number;
  billedGross: number;
  taxCollectedMu: number;
  taxCollected: number;
  cashCollectedMu: number;
  cashCollected: number;
  meets1099Threshold: boolean;
}

export interface TaxBusinessProfileSummary {
  name: string;
  ownerName: string;
  taxId: string;
  address: string;
  email: string;
}

export interface TaxReadinessCheck {
  id: string;
  status: 'pass' | 'warn' | 'info';
  title: string;
  detail: string;
  href?: string;
}

export interface VendorOutboundSummaryItem {
  vendorKey: string;
  vendorName: string;
  paymentCount: number;
  totalPaidMu: number;
  totalPaid: number;
  meets1099Threshold: boolean;
}

export interface ExportVolumeQuarterItem {
  quarter: TaxQuarterKey;
  label: string;
  startDate: string;
  endDate: string;
  invoiceCount: number;
  attachmentBytes: number;
}

export interface ExportVolumeSuggestedPart {
  part: number;
  label: string;
  invoiceCount: number;
  attachmentCount: number;
  receiptCount: number;
  attachmentBytes: number;
  oversizedItemCount: number;
}

export interface ExportVolumeSummary {
  invoicePdfCount: number;
  attachmentBytes: number;
  exceedsLimits: boolean;
  quarters: ExportVolumeQuarterItem[];
  suggestedParts: ExportVolumeSuggestedPart[];
}

export interface ExportPartitionInvoiceInput {
  id: string;
  issueDate: string;
  attachments: ReadonlyArray<{ id: string; sizeBytes: number }>;
}

export interface ExportPartitionReceiptInput {
  id: string;
  expenseDate: string;
  sizeBytes: number;
}

export interface ExportPartitionPart {
  part: number;
  label: string;
  invoiceIds: string[];
  attachmentIds: string[];
  receiptIds: string[];
  invoiceCount: number;
  attachmentCount: number;
  receiptCount: number;
  attachmentBytes: number;
  oversizedItemCount: number;
}

export const MAX_EXPORT_PACK_PDFS = 100;
export const MAX_EXPORT_ATTACHMENTS_BYTES = 25 * 1024 * 1024; // 25 MB per ZIP
export const MAX_EXPORT_PACK_ENTRIES = 5_000;
export const MAX_EXPORT_SCAN_ROWS = 50_000;

/**
 * Shared deterministic partitioner for CPA export packs.
 * Assigns every invoice PDF, invoice attachment, and standalone expense receipt
 * to exactly one disjoint part respecting <= 100 invoice PDFs, <= 25 MB combined
 * attachment + receipt bytes, and <= 5,000 asset entries per part (< 65,535 ZIP32 limit).
 */
export function partitionExportAssets(input: {
  invoices: readonly ExportPartitionInvoiceInput[];
  receipts: readonly ExportPartitionReceiptInput[];
}): ExportPartitionPart[] {
  interface MutablePart {
    part: number;
    invoiceIds: string[];
    attachmentIds: string[];
    receiptIds: string[];
    attachmentBytes: number;
    oversizedItemCount: number;
  }

  const parts: MutablePart[] = [];
  const openNewPart = (): MutablePart => {
    const p: MutablePart = {
      part: parts.length + 1,
      invoiceIds: [],
      attachmentIds: [],
      receiptIds: [],
      attachmentBytes: 0,
      oversizedItemCount: 0,
    };
    parts.push(p);
    return p;
  };
  const currentOrNewPart = (): MutablePart =>
    parts.length > 0 ? parts[parts.length - 1] : openNewPart();
  const isPartEmpty = (p: MutablePart): boolean =>
    p.invoiceIds.length === 0 &&
    p.attachmentIds.length === 0 &&
    p.receiptIds.length === 0;
  const partEntryCount = (p: MutablePart): number =>
    p.invoiceIds.length + p.attachmentIds.length + p.receiptIds.length;

  for (const inv of input.invoices) {
    const invAttBytes = inv.attachments.reduce(
      (sum, a) => sum + Math.max(0, a.sizeBytes),
      0
    );
    const invEntryCount = 1 + inv.attachments.length;

    if (
      invAttBytes <= MAX_EXPORT_ATTACHMENTS_BYTES &&
      invEntryCount <= MAX_EXPORT_PACK_ENTRIES
    ) {
      let p = currentOrNewPart();
      const wouldExceedPdfs = p.invoiceIds.length + 1 > MAX_EXPORT_PACK_PDFS;
      const wouldExceedBytes = p.attachmentBytes + invAttBytes > MAX_EXPORT_ATTACHMENTS_BYTES;
      const wouldExceedEntries = partEntryCount(p) + invEntryCount > MAX_EXPORT_PACK_ENTRIES;
      if (!isPartEmpty(p) && (wouldExceedPdfs || wouldExceedBytes || wouldExceedEntries)) {
        p = openNewPart();
      }
      p.invoiceIds.push(inv.id);
      for (const att of inv.attachments) {
        p.attachmentIds.push(att.id);
      }
      p.attachmentBytes += invAttBytes;
    } else {
      let p = currentOrNewPart();
      const firstAttBytes = Math.max(0, inv.attachments[0]?.sizeBytes ?? 0);
      const firstEntries = 1 + (inv.attachments.length > 0 ? 1 : 0);
      if (
        !isPartEmpty(p) &&
        (p.invoiceIds.length + 1 > MAX_EXPORT_PACK_PDFS ||
          partEntryCount(p) + firstEntries > MAX_EXPORT_PACK_ENTRIES ||
          (p.attachmentBytes > 0 && p.attachmentBytes + firstAttBytes > MAX_EXPORT_ATTACHMENTS_BYTES))
      ) {
        p = openNewPart();
      }
      p.invoiceIds.push(inv.id);
      for (const att of inv.attachments) {
        const sz = Math.max(0, att.sizeBytes);
        if (sz > MAX_EXPORT_ATTACHMENTS_BYTES) {
          if (p.attachmentBytes > 0 || p.attachmentIds.length > 0 || p.receiptIds.length > 0) {
            p = openNewPart();
          }
          p.attachmentIds.push(att.id);
          p.attachmentBytes += sz;
          p.oversizedItemCount += 1;
        } else {
          if (
            !isPartEmpty(p) &&
            (p.attachmentBytes + sz > MAX_EXPORT_ATTACHMENTS_BYTES ||
              partEntryCount(p) + 1 > MAX_EXPORT_PACK_ENTRIES)
          ) {
            p = openNewPart();
          }
          p.attachmentIds.push(att.id);
          p.attachmentBytes += sz;
        }
      }
    }
  }

  for (const rec of input.receipts) {
    const sz = Math.max(0, rec.sizeBytes);
    let p = currentOrNewPart();
    if (sz > MAX_EXPORT_ATTACHMENTS_BYTES) {
      if (!isPartEmpty(p)) {
        p = openNewPart();
      }
      p.receiptIds.push(rec.id);
      p.attachmentBytes += sz;
      p.oversizedItemCount += 1;
    } else {
      if (
        !isPartEmpty(p) &&
        (p.attachmentBytes + sz > MAX_EXPORT_ATTACHMENTS_BYTES ||
          partEntryCount(p) + 1 > MAX_EXPORT_PACK_ENTRIES)
      ) {
        p = openNewPart();
      }
      p.receiptIds.push(rec.id);
      p.attachmentBytes += sz;
    }
  }

  if (parts.length === 0) {
    openNewPart();
  }

  return parts.map((p) => ({
    part: p.part,
    label: `Part ${p.part}`,
    invoiceIds: p.invoiceIds,
    attachmentIds: p.attachmentIds,
    receiptIds: p.receiptIds,
    invoiceCount: p.invoiceIds.length,
    attachmentCount: p.attachmentIds.length,
    receiptCount: p.receiptIds.length,
    attachmentBytes: p.attachmentBytes,
    oversizedItemCount: p.oversizedItemCount,
  }));
}

export interface CurrencyTaxSummary {
  currencyCode: string;
  invoiceCount: number;
  paidCount: number;
  unpaidCount: number;
  grossSalesMu: number;
  grossSales: number;
  netSubtotalMu: number;
  netSubtotal: number;
  taxableSalesMu: number;
  taxableSales: number;
  exemptSalesMu: number;
  exemptSales: number;
  reverseChargeSalesMu: number;
  reverseChargeSales: number;
  primaryTaxCollectedMu: number;
  primaryTaxCollected: number;
  secondaryTaxCollectedMu: number;
  secondaryTaxCollected: number;
  withholdingTaxTotalMu: number;
  withholdingTaxTotal: number;
  netPayableTotalMu: number;
  netPayableTotal: number;
  collectedCashMu: number;
  collectedCash: number;
  cashBasisCollectedMu: number;
  cashBasisCollected: number;
  cashBasisPaymentCount: number;
  creditsAppliedMu: number;
  creditsApplied: number;
  rateBreakdown: TaxRateBreakdownItem[];
  quarterlyBreakdown: TaxQuarterBreakdownItem[];
  clientSummaries: ClientAnnualTaxSummaryItem[];
  threshold1099Usd: number;
  vendorOutbound1099Count: number;
  vendorOutboundTotalMu: number;
  vendorOutboundTotal: number;
  vendorOutboundSummaries: VendorOutboundSummaryItem[];
  expenseSummary?: ExpenseCurrencySummary;
}

export interface WorkspaceTaxSummaryResult {
  period: TaxSummaryPeriod;
  byCurrency: Record<string, CurrencyTaxSummary>;
  expensesByCurrency: Record<string, ExpenseCurrencySummary>;
  matchingInvoiceIds: string[];
  businessProfileSummary: TaxBusinessProfileSummary;
  readinessChecks: TaxReadinessCheck[];
  craGstCliff: CraGstCliffSummary | null;
  exportVolume: ExportVolumeSummary;
}

function stepCalendarQuarter(year: number, q: 1 | 2 | 3 | 4, delta: number): { year: number; q: 1 | 2 | 3 | 4 } {
  const total = year * 4 + (q - 1) + delta;
  const nextYear = Math.floor(total / 4);
  const nextQ = (((total % 4) + 4) % 4) + 1;
  return { year: nextYear, q: nextQ as 1 | 2 | 3 | 4 };
}

function calendarQuarterBounds(year: number, q: 1 | 2 | 3 | 4): {
  key: string;
  label: string;
  startDate: string;
  endDate: string;
} {
  const startMonth = (q - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const endDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
  const sm = String(startMonth).padStart(2, '0');
  const em = String(endMonth).padStart(2, '0');
  const ed = String(endDay).padStart(2, '0');
  return {
    key: `${year}-Q${q}`,
    label: `${year} Q${q}`,
    startDate: `${year}-${sm}-01`,
    endDate: `${year}-${em}-${ed}`,
  };
}

function isoToCalendarQuarterKey(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const q = Math.min(4, Math.max(1, Math.floor((month - 1) / 3) + 1));
  return `${year}-Q${q}`;
}

export async function computeCraGstCliff(
  db: DbOrTx,
  organizationId: string,
  period: TaxSummaryPeriod,
  includeDrafts: boolean
): Promise<CraGstCliffSummary | null> {
  const anchorEndIso = period.endDate || new Date().toISOString().slice(0, 10);
  const anchorStartIso = period.startDate || anchorEndIso;
  const endYear = Number(anchorEndIso.slice(0, 4));
  const endQ = (Math.floor((Number(anchorEndIso.slice(5, 7)) - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  const startYear = Number(anchorStartIso.slice(0, 4));
  const startQ = (Math.floor((Number(anchorStartIso.slice(5, 7)) - 1) / 3) + 1) as 1 | 2 | 3 | 4;

  // Build consecutive calendar quarters starting 3 quarters BEFORE startQ through endQ
  // (for a full 4-quarter tax year, that is a 7-quarter lookback window).
  const lookbackStart = stepCalendarQuarter(startYear, startQ, -3);
  const allQuarters: Array<{ key: string; label: string; startDate: string; endDate: string }> = [];
  let cursor = lookbackStart;
  for (let guard = 0; guard < 24; guard += 1) {
    allQuarters.push(calendarQuarterBounds(cursor.year, cursor.q));
    if (cursor.year === endYear && cursor.q === endQ) break;
    cursor = stepCalendarQuarter(cursor.year, cursor.q, 1);
  }
  if (allQuarters.length === 0) return null;

  const windowStartIso = allQuarters[0].startDate;
  const windowEndIso = allQuarters[allQuarters.length - 1].endDate;

  const [cadInvRows, cadPayRows] = await Promise.all([
    db
      .select({
        id: schema.invoices.id,
        status: schema.invoices.status,
        issueDate: schema.invoices.issueDate,
        grandTotalMu: schema.invoices.grandTotalMu,
        voidedAt: schema.invoices.voidedAt,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.currencyCode, 'CAD'),
          gte(schema.invoices.issueDate, windowStartIso),
          lte(schema.invoices.issueDate, windowEndIso)
        )
      )
      .orderBy(asc(schema.invoices.issueDate), asc(schema.invoices.id))
      .limit(50_000),
    db
      .select({
        invoiceId: schema.payments.invoiceId,
        amountMu: schema.payments.amountMu,
        refundedMu: schema.payments.refundedMu,
        paidAt: schema.payments.paidAt,
      })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.organizationId, organizationId),
          eq(schema.payments.currencyCode, 'CAD'),
          eq(schema.payments.direction, 'inbound'),
          eq(schema.payments.status, 'succeeded'),
          notLike(schema.payments.idempotencyKey, 'deposit_carryover:%'),
          gte(schema.payments.paidAt, new Date(`${windowStartIso}T00:00:00.000Z`)),
          lte(schema.payments.paidAt, new Date(`${windowEndIso}T23:59:59.999Z`))
        )
      )
      .orderBy(asc(schema.payments.paidAt), asc(schema.payments.id))
      .limit(50_000),
  ]);

  const accrualMuByQ = new Map<string, number>();
  const cashMuByQ = new Map<string, number>();
  const countedInvIds = new Set<string>();
  const invalidInvIds = new Set<string>();
  let anyCadActivity = false;

  for (const inv of cadInvRows) {
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    const isInvalid =
      Boolean(inv.voidedAt) ||
      inv.status === 'Cancelled' ||
      docType === 'quote' ||
      docType === 'estimate';
    if (isInvalid) {
      invalidInvIds.add(inv.id);
      continue;
    }
    if (inv.status === 'Draft' && !includeDrafts) continue;
    countedInvIds.add(inv.id);
    const qKey = isoToCalendarQuarterKey(inv.issueDate);
    accrualMuByQ.set(qKey, safeAddMu(accrualMuByQ.get(qKey) ?? 0, Math.max(0, inv.grandTotalMu)));
    if (inv.grandTotalMu > 0) anyCadActivity = true;
  }

  const uncachedPayInvIds = Array.from(
    new Set(
      cadPayRows
        .map((p) => p.invoiceId)
        .filter((id): id is string => Boolean(id))
        .filter((id) => !countedInvIds.has(id) && !invalidInvIds.has(id))
    )
  );
  for (const idChunk of chunkArray(uncachedPayInvIds, TAX_SUMMARY_ID_CHUNK)) {
    const extraInvs = await db
      .select({
        id: schema.invoices.id,
        status: schema.invoices.status,
        issueDate: schema.invoices.issueDate,
        voidedAt: schema.invoices.voidedAt,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          inArray(schema.invoices.id, idChunk)
        )
      );
    for (const inv of extraInvs) {
      const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
      const isInvalid =
        Boolean(inv.voidedAt) ||
        inv.status === 'Cancelled' ||
        docType === 'quote' ||
        docType === 'estimate';
      // Pre-window invoices (< windowStartIso) belonged to an earlier quarter before this rolling window;
      // exclude their payments so cash receipts don't spill into and inflate this window.
      if (isInvalid || inv.issueDate < windowStartIso || (inv.status === 'Draft' && !includeDrafts)) {
        invalidInvIds.add(inv.id);
      }
    }
  }

  for (const p of cadPayRows) {
    if (p.invoiceId && (invalidInvIds.has(p.invoiceId) || countedInvIds.has(p.invoiceId))) {
      continue;
    }
    const netMu = Math.max(0, p.amountMu - p.refundedMu);
    if (netMu <= 0) continue;
    const qKey = isoToCalendarQuarterKey(p.paidAt.toISOString().slice(0, 10));
    cashMuByQ.set(qKey, safeAddMu(cashMuByQ.get(qKey) ?? 0, netMu));
    anyCadActivity = true;
  }

  if (!anyCadActivity) return null;

  const quartersEvaluated: CraGstQuarterRevenue[] = allQuarters.map((q) => {
    const accrualMu = accrualMuByQ.get(q.key) ?? 0;
    const cashMu = cashMuByQ.get(q.key) ?? 0;
    return {
      key: q.key,
      label: q.label,
      revenueCad: safeFromMinorUnits(safeAddMu(accrualMu, cashMu), 'CAD'),
    };
  });

  // Evaluate single-quarter peaks inside the active period (indices >= 3)
  let singleQuarterMaxCad = 0;
  let singleQuarterMaxLabel: string | null = null;
  const activeStartIdx = Math.min(3, Math.max(0, quartersEvaluated.length - 1));
  for (let i = activeStartIdx; i < quartersEvaluated.length; i += 1) {
    const q = quartersEvaluated[i];
    if (q.revenueCad > singleQuarterMaxCad) {
      singleQuarterMaxCad = q.revenueCad;
      singleQuarterMaxLabel = q.label;
    }
  }

  // Evaluate every rolling 4-consecutive-quarter window ending inside the active period
  let rollingFourQuartersMaxCad = 0;
  let rollingFourQuartersWindowLabel: string | null = null;
  for (let endIdx = 3; endIdx < quartersEvaluated.length; endIdx += 1) {
    const windowSum =
      quartersEvaluated[endIdx - 3].revenueCad +
      quartersEvaluated[endIdx - 2].revenueCad +
      quartersEvaluated[endIdx - 1].revenueCad +
      quartersEvaluated[endIdx].revenueCad;
    const roundedSum = Math.round(windowSum * 100) / 100;
    if (roundedSum > rollingFourQuartersMaxCad) {
      rollingFourQuartersMaxCad = roundedSum;
      rollingFourQuartersWindowLabel = `${quartersEvaluated[endIdx - 3].label} – ${quartersEvaluated[endIdx].label}`;
    }
  }

  const singleQuarterPct = Math.round((singleQuarterMaxCad / CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD) * 100);
  const rollingFourQuartersPct = Math.round(
    (rollingFourQuartersMaxCad / CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD) * 100
  );
  // CRA statutory rule: exceeds $30,000 CAD (strictly greater than 30,000)
  const singleQuarterExceeded = singleQuarterMaxCad > CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD;
  const rollingFourQuartersExceeded = rollingFourQuartersMaxCad > CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD;
  const approaching =
    !singleQuarterExceeded &&
    !rollingFourQuartersExceeded &&
    (singleQuarterPct >= 80 || rollingFourQuartersPct >= 80);

  return {
    thresholdCad: CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD,
    singleQuarterMaxCad,
    singleQuarterMaxLabel,
    singleQuarterPct,
    singleQuarterExceeded,
    rollingFourQuartersMaxCad,
    rollingFourQuartersWindowLabel,
    rollingFourQuartersPct,
    rollingFourQuartersExceeded,
    status: singleQuarterExceeded || rollingFourQuartersExceeded ? 'exceeded' : approaching ? 'approaching' : 'below',
    quartersEvaluated,
  };
}

function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function resolveTaxPeriodFilter(params: {
  taxYear?: string | number | null;
  regime?: string | null;
  from?: string | null;
  to?: string | null;
}): TaxSummaryPeriod {
  const hasFrom = Boolean(params.from?.trim());
  const hasTo = Boolean(params.to?.trim());

  if (hasFrom || hasTo) {
    const startDate = params.from?.trim() || null;
    const endDate = params.to?.trim() || null;
    if (startDate && !isValidIsoCalendarDate(startDate)) {
      throw new ApiError(400, 'validation_error', 'from must be a valid YYYY-MM-DD date.');
    }
    if (endDate && !isValidIsoCalendarDate(endDate)) {
      throw new ApiError(400, 'validation_error', 'to must be a valid YYYY-MM-DD date.');
    }
    if (startDate && endDate && startDate > endDate) {
      throw new ApiError(400, 'validation_error', 'from date cannot be after to date.');
    }
    let inferredTaxYear: number | null = null;
    if (startDate && endDate) {
      const startYear = Number(startDate.slice(0, 4));
      const endYear = Number(endDate.slice(0, 4));
      if (
        startYear === endYear &&
        Number.isInteger(startYear) &&
        startYear >= 2000 &&
        startYear <= 2100
      ) {
        inferredTaxYear = startYear;
      }
    }
    return {
      mode: 'custom',
      taxYear: inferredTaxYear,
      regime: null,
      startDate,
      endDate,
      label: `${startDate || 'Start'} – ${endDate || 'Present'}`,
    };
  }

  if (params.taxYear !== undefined && params.taxYear !== null && String(params.taxYear).trim() !== '') {
    const year = Number(params.taxYear);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new ApiError(400, 'validation_error', 'taxYear must be a 4-digit year (2000–2100).');
    }
    const rawRegime = (params.regime || 'calendar').trim().toLowerCase();
    if (
      rawRegime !== 'calendar' &&
      rawRegime !== 'uk' &&
      rawRegime !== 'au' &&
      rawRegime !== 'nz'
    ) {
      throw new ApiError(400, 'validation_error', 'regime must be calendar, uk, au, or nz.');
    }
    const bounds = getTaxYearBounds(year, rawRegime);
    return {
      mode: 'tax_year',
      taxYear: year,
      regime: rawRegime,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      label: bounds.label,
    };
  }

  return {
    mode: 'all_time',
    taxYear: null,
    regime: null,
    startDate: null,
    endDate: null,
    label: 'All Time',
  };
}

interface QuarterRange {
  quarter: TaxQuarterKey;
  label: string;
  startDate: string;
  endDate: string;
}

export function buildQuarterRanges(period: TaxSummaryPeriod): QuarterRange[] {
  const derivedYearStr = period.startDate?.slice(0, 4) || period.endDate?.slice(0, 4);
  const derivedYear = derivedYearStr ? Number(derivedYearStr) : NaN;
  const year =
    period.taxYear ??
    (Number.isInteger(derivedYear) && derivedYear >= 2000 && derivedYear <= 2100
      ? derivedYear
      : new Date().getUTCFullYear());
  if (period.regime === 'au') {
    const ny = year + 1;
    return [
      { quarter: 'Q1', label: `Q1 (Jul–Sep ${year})`, startDate: `${year}-07-01`, endDate: `${year}-09-30` },
      { quarter: 'Q2', label: `Q2 (Oct–Dec ${year})`, startDate: `${year}-10-01`, endDate: `${year}-12-31` },
      { quarter: 'Q3', label: `Q3 (Jan–Mar ${ny})`, startDate: `${ny}-01-01`, endDate: `${ny}-03-31` },
      { quarter: 'Q4', label: `Q4 (Apr–Jun ${ny})`, startDate: `${ny}-04-01`, endDate: `${ny}-06-30` },
    ];
  }
  if (period.regime === 'nz') {
    const ny = year + 1;
    return [
      { quarter: 'Q1', label: `Q1 (Apr–Jun ${year})`, startDate: `${year}-04-01`, endDate: `${year}-06-30` },
      { quarter: 'Q2', label: `Q2 (Jul–Sep ${year})`, startDate: `${year}-07-01`, endDate: `${year}-09-30` },
      { quarter: 'Q3', label: `Q3 (Oct–Dec ${year})`, startDate: `${year}-10-01`, endDate: `${year}-12-31` },
      { quarter: 'Q4', label: `Q4 (Jan–Mar ${ny})`, startDate: `${ny}-01-01`, endDate: `${ny}-03-31` },
    ];
  }
  if (period.regime === 'uk') {
    const ny = year + 1;
    return [
      { quarter: 'Q1', label: `Q1 (Apr 6–Jul 5)`, startDate: `${year}-04-06`, endDate: `${year}-07-05` },
      { quarter: 'Q2', label: `Q2 (Jul 6–Oct 5)`, startDate: `${year}-07-06`, endDate: `${year}-10-05` },
      { quarter: 'Q3', label: `Q3 (Oct 6–Jan 5)`, startDate: `${year}-10-06`, endDate: `${ny}-01-05` },
      { quarter: 'Q4', label: `Q4 (Jan 6–Apr 5)`, startDate: `${ny}-01-06`, endDate: `${ny}-04-05` },
    ];
  }
  return [
    { quarter: 'Q1', label: 'Q1 (Jan–Mar)', startDate: `${year}-01-01`, endDate: `${year}-03-31` },
    { quarter: 'Q2', label: 'Q2 (Apr–Jun)', startDate: `${year}-04-01`, endDate: `${year}-06-30` },
    { quarter: 'Q3', label: 'Q3 (Jul–Sep)', startDate: `${year}-07-01`, endDate: `${year}-09-30` },
    { quarter: 'Q4', label: 'Q4 (Oct–Dec)', startDate: `${year}-10-01`, endDate: `${year}-12-31` },
  ];
}

function resolveQuarterKey(isoDate: string, ranges: readonly QuarterRange[], useCalendarMonthFallback: boolean): TaxQuarterKey {
  if (!useCalendarMonthFallback) {
    for (const r of ranges) {
      if (isoDate >= r.startDate && isoDate <= r.endDate) return r.quarter;
    }
  }
  const month = Number(isoDate.slice(5, 7));
  if (month >= 1 && month <= 3) return 'Q1';
  if (month >= 4 && month <= 6) return 'Q2';
  if (month >= 7 && month <= 9) return 'Q3';
  return 'Q4';
}

function resolveClientIdentity(
  clientId: string | null,
  clientSnapshot: schema.ClientSnapshot | null | undefined
): {
  clientKey: string;
  clientId: string | null;
  clientName: string;
  clientCompany: string;
  clientEmail: string;
  clientTaxId: string;
} {
  const clientName = (clientSnapshot?.name || clientSnapshot?.company || 'No client added').trim();
  const clientCompany = (clientSnapshot?.company || '').trim();
  const clientEmail = (clientSnapshot?.email || '').trim();
  const clientTaxId = (clientSnapshot?.taxId || '').trim();

  if (clientId) {
    return { clientKey: `id:${clientId}`, clientId, clientName, clientCompany, clientEmail, clientTaxId };
  }
  if (clientEmail) {
    return { clientKey: `email:${clientEmail.toLowerCase()}`, clientId: null, clientName, clientCompany, clientEmail, clientTaxId };
  }
  return { clientKey: `name:${clientName.toLowerCase()}`, clientId: null, clientName, clientCompany, clientEmail, clientTaxId };
}

const TAX_SUMMARY_PAGE_SIZE = 1000;
const TAX_SUMMARY_MAX_PAGES = 50;
const TAX_SUMMARY_ID_CHUNK = 500;

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function buildWorkspaceTaxSummary(
  db: DbOrTx,
  organizationId: string,
  params: {
    taxYear?: string | number | null;
    regime?: string | null;
    from?: string | null;
    to?: string | null;
    includeDrafts?: boolean;
  } = {}
): Promise<WorkspaceTaxSummaryResult> {
  const period = resolveTaxPeriodFilter(params);
  const quarterRanges = buildQuarterRanges(period);
  const useCalendarMonthFallback = period.mode !== 'tax_year';

  const conditions = [eq(schema.invoices.organizationId, organizationId)];
  if (period.startDate) {
    conditions.push(gte(schema.invoices.issueDate, period.startDate));
  }
  if (period.endDate) {
    conditions.push(lte(schema.invoices.issueDate, period.endDate));
  }

  // Prune large text/JSON/signature fields and paginate safely in bounded batches.
  const invRows: Array<{
    id: string;
    clientId: string | null;
    status: typeof schema.invoices.$inferSelect.status;
    issueDate: string;
    currencyCode: string;
    discountType: typeof schema.invoices.$inferSelect.discountType;
    discountValue: number;
    taxRateBps: number;
    taxRatePpm: number | null;
    shippingFeeMu: number;
    subtotalMu: number;
    discountTotalMu: number;
    taxableSubtotalMu: number;
    taxTotalMu: number;
    grandTotalMu: number;
    amountPaidMu: number;
    balanceDueMu: number;
    taxMode: typeof schema.invoices.$inferSelect.taxMode;
    withholdingRateBps: number;
    voidedAt: Date | null;
    clientSnapshot: typeof schema.invoices.$inferSelect.clientSnapshot;
    issuerSnapshot: typeof schema.invoices.$inferSelect.issuerSnapshot;
  }> = [];

  for (let page = 0; page < TAX_SUMMARY_MAX_PAGES; page += 1) {
    const batch = await db
      .select({
        id: schema.invoices.id,
        clientId: schema.invoices.clientId,
        status: schema.invoices.status,
        issueDate: schema.invoices.issueDate,
        currencyCode: schema.invoices.currencyCode,
        discountType: schema.invoices.discountType,
        discountValue: schema.invoices.discountValue,
        taxRateBps: schema.invoices.taxRateBps,
        taxRatePpm: schema.invoices.taxRatePpm,
        shippingFeeMu: schema.invoices.shippingFeeMu,
        subtotalMu: schema.invoices.subtotalMu,
        discountTotalMu: schema.invoices.discountTotalMu,
        taxableSubtotalMu: schema.invoices.taxableSubtotalMu,
        taxTotalMu: schema.invoices.taxTotalMu,
        grandTotalMu: schema.invoices.grandTotalMu,
        amountPaidMu: schema.invoices.amountPaidMu,
        balanceDueMu: schema.invoices.balanceDueMu,
        taxMode: schema.invoices.taxMode,
        withholdingRateBps: schema.invoices.withholdingRateBps,
        voidedAt: schema.invoices.voidedAt,
        clientSnapshot: schema.invoices.clientSnapshot,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(and(...conditions))
      .orderBy(
        asc(schema.invoices.issueDate),
        asc(schema.invoices.createdAt),
        asc(schema.invoices.id)
      )
      .limit(TAX_SUMMARY_PAGE_SIZE)
      .offset(page * TAX_SUMMARY_PAGE_SIZE);

    invRows.push(...batch);
    if (batch.length < TAX_SUMMARY_PAGE_SIZE) break;
  }

  // Load default business profile for CPA header & readiness checks
  const profileRows = await db
    .select({
      name: schema.businessProfiles.name,
      ownerName: schema.businessProfiles.ownerName,
      taxId: schema.businessProfiles.taxId,
      address: schema.businessProfiles.address,
      email: schema.businessProfiles.email,
    })
    .from(schema.businessProfiles)
    .where(
      and(
        eq(schema.businessProfiles.organizationId, organizationId),
        eq(schema.businessProfiles.isDefault, true)
      )
    )
    .limit(1);

  const profileRow = profileRows[0];
  const businessProfileSummary: TaxBusinessProfileSummary = {
    name: profileRow?.name ?? '',
    ownerName: profileRow?.ownerName ?? '',
    taxId: profileRow?.taxId ?? '',
    address: profileRow?.address ?? '',
    email: profileRow?.email ?? '',
  };

  let draftsInPeriodCount = 0;
  const eligibleInvoices = invRows.filter((inv) => {
    if (inv.voidedAt || inv.status === 'Cancelled') return false;
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    if (docType === 'quote' || docType === 'estimate') return false;
    if (inv.status === 'Draft') {
      draftsInPeriodCount += 1;
      return Boolean(params.includeDrafts);
    }
    return true;
  });

  const eligibleIds = eligibleInvoices.map((i) => i.id);
  const invMetaById = new Map<
    string,
    {
      clientId: string | null;
      status: string;
      voidedAt: Date | null;
      clientSnapshot: schema.ClientSnapshot | null;
      issuerSnapshot: schema.IssuerSnapshot | null;
    }
  >();
  for (const inv of invRows) {
    invMetaById.set(inv.id, {
      clientId: inv.clientId,
      status: inv.status,
      voidedAt: inv.voidedAt,
      clientSnapshot: inv.clientSnapshot,
      issuerSnapshot: inv.issuerSnapshot,
    });
  }

  // Load line items only for invoices that have a secondaryTaxRate so secondary tax is exact
  const secondaryIds = eligibleInvoices
    .filter((i) => {
      const snap = i.issuerSnapshot;
      return Boolean(
        snap &&
          !snap.reverseCharge &&
          !snap.smallBusinessExempt &&
          typeof snap.secondaryTaxRate === 'number' &&
          snap.secondaryTaxRate > 0
      );
    })
    .map((i) => i.id);

  const secondaryLines: Array<{
    id: string;
    invoiceId: string;
    description: string;
    quantityMilli: number;
    unitType: string;
    unitPriceMu: number;
    discountMu: number;
    taxable: boolean;
  }> = [];
  for (const idChunk of chunkArray(secondaryIds, TAX_SUMMARY_ID_CHUNK)) {
    const chunkRows = await db
      .select({
        id: schema.invoiceLineItems.id,
        invoiceId: schema.invoiceLineItems.invoiceId,
        description: schema.invoiceLineItems.description,
        quantityMilli: schema.invoiceLineItems.quantityMilli,
        unitType: schema.invoiceLineItems.unitType,
        unitPriceMu: schema.invoiceLineItems.unitPriceMu,
        discountMu: schema.invoiceLineItems.discountMu,
        taxable: schema.invoiceLineItems.taxable,
      })
      .from(schema.invoiceLineItems)
      .where(
        and(
          eq(schema.invoiceLineItems.organizationId, organizationId),
          inArray(schema.invoiceLineItems.invoiceId, idChunk)
        )
      )
      .orderBy(asc(schema.invoiceLineItems.position))
      .limit(50_000);
    secondaryLines.push(...chunkRows);
    if (secondaryLines.length >= 50_000) break;
  }

  // Accrual-cohort payments (linked to eligible invoices issued in period — preserves existing collectedCash semantics)
  const paymentRows: Array<{
    currencyCode: string;
    amountMu: number;
    refundedMu: number;
  }> = [];
  const creditRows: Array<{
    currencyCode: string;
    amountMu: number;
  }> = [];

  for (const idChunk of chunkArray(eligibleIds, TAX_SUMMARY_ID_CHUNK)) {
    const [payChunk, credChunk] = await Promise.all([
      db
        .select({
          currencyCode: schema.payments.currencyCode,
          amountMu: schema.payments.amountMu,
          refundedMu: schema.payments.refundedMu,
        })
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.organizationId, organizationId),
            inArray(schema.payments.invoiceId, idChunk),
            eq(schema.payments.direction, 'inbound'),
            eq(schema.payments.status, 'succeeded'),
            notLike(schema.payments.idempotencyKey, 'deposit_carryover:%')
          )
        ),
      db
        .select({
          currencyCode: schema.creditNotes.currencyCode,
          amountMu: schema.creditNotes.amountMu,
        })
        .from(schema.creditNotes)
        .where(
          and(
            eq(schema.creditNotes.organizationId, organizationId),
            inArray(schema.creditNotes.invoiceId, idChunk),
            eq(schema.creditNotes.status, 'applied')
          )
        ),
    ]);
    paymentRows.push(...payChunk);
    creditRows.push(...credChunk);
  }

  // True Cash-Basis payments: inbound succeeded payments whose `paidAt` falls inside [period.startDate, period.endDate]
  const cashConditions = [
    eq(schema.payments.organizationId, organizationId),
    eq(schema.payments.direction, 'inbound'),
    eq(schema.payments.status, 'succeeded'),
    notLike(schema.payments.idempotencyKey, 'deposit_carryover:%'),
  ];
  if (period.startDate) {
    cashConditions.push(gte(schema.payments.paidAt, new Date(`${period.startDate}T00:00:00.000Z`)));
  }
  if (period.endDate) {
    cashConditions.push(lte(schema.payments.paidAt, new Date(`${period.endDate}T23:59:59.999Z`)));
  }

  const cashBasisPaymentRows: Array<{
    invoiceId: string | null;
    currencyCode: string;
    amountMu: number;
    refundedMu: number;
    paidAt: Date;
  }> = [];

  for (let page = 0; page < TAX_SUMMARY_MAX_PAGES; page += 1) {
    const batch = await db
      .select({
        invoiceId: schema.payments.invoiceId,
        currencyCode: schema.payments.currencyCode,
        amountMu: schema.payments.amountMu,
        refundedMu: schema.payments.refundedMu,
        paidAt: schema.payments.paidAt,
      })
      .from(schema.payments)
      .where(and(...cashConditions))
      .orderBy(asc(schema.payments.paidAt), asc(schema.payments.id))
      .limit(TAX_SUMMARY_PAGE_SIZE)
      .offset(page * TAX_SUMMARY_PAGE_SIZE);

    cashBasisPaymentRows.push(...batch);
    if (batch.length < TAX_SUMMARY_PAGE_SIZE) break;
  }

  // Fetch invoice metadata for prior-year invoices paid during this period (so cash-basis client/exclusion is exact!)
  const missingInvIds = Array.from(
    new Set(
      cashBasisPaymentRows
        .map((p) => p.invoiceId)
        .filter((id): id is string => Boolean(id) && !invMetaById.has(id as string))
    )
  );
  for (const idChunk of chunkArray(missingInvIds, TAX_SUMMARY_ID_CHUNK)) {
    const extraInvs = await db
      .select({
        id: schema.invoices.id,
        clientId: schema.invoices.clientId,
        status: schema.invoices.status,
        voidedAt: schema.invoices.voidedAt,
        clientSnapshot: schema.invoices.clientSnapshot,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          inArray(schema.invoices.id, idChunk)
        )
      );
    for (const inv of extraInvs) {
      invMetaById.set(inv.id, {
        clientId: inv.clientId,
        status: inv.status,
        voidedAt: inv.voidedAt,
        clientSnapshot: inv.clientSnapshot,
        issuerSnapshot: inv.issuerSnapshot,
      });
    }
  }

  const linesByInv = new Map<string, typeof secondaryLines>();
  for (const li of secondaryLines) {
    const arr = linesByInv.get(li.invoiceId) ?? [];
    arr.push(li);
    linesByInv.set(li.invoiceId, arr);
  }

  interface MutableQuarter {
    quarter: TaxQuarterKey;
    label: string;
    startDate: string;
    endDate: string;
    invoiceCount: number;
    billedNetMu: number;
    billedGrossMu: number;
    taxCollectedMu: number;
    cashCollectedMu: number;
  }

  interface MutableClient {
    clientKey: string;
    clientId: string | null;
    clientName: string;
    clientCompany: string;
    clientEmail: string;
    clientTaxId: string;
    invoiceCount: number;
    paidCount: number;
    billedNetMu: number;
    billedGrossMu: number;
    taxCollectedMu: number;
    cashCollectedMu: number;
  }

  interface MutableCurrencyBucket {
    currencyCode: string;
    invoiceCount: number;
    paidCount: number;
    unpaidCount: number;
    grossSalesMu: number;
    netSubtotalMu: number;
    taxableSalesMu: number;
    exemptSalesMu: number;
    reverseChargeSalesMu: number;
    primaryTaxCollectedMu: number;
    secondaryTaxCollectedMu: number;
    withholdingTaxTotalMu: number;
    netPayableTotalMu: number;
    collectedCashMu: number;
    cashBasisCollectedMu: number;
    cashBasisPaymentCount: number;
    creditsAppliedMu: number;
    rates: Map<string, { key: string; label: string; invoiceCount: number; taxableMu: number; taxMu: number }>;
    quarters: Map<TaxQuarterKey, MutableQuarter>;
    clients: Map<string, MutableClient>;
  }

  const byCurrencyMap = new Map<string, MutableCurrencyBucket>();
  const ensureCurrency = (rawCode: string): MutableCurrencyBucket => {
    const code = rawCode.trim().toUpperCase() || 'USD';
    let entry = byCurrencyMap.get(code);
    if (!entry) {
      const quarters = new Map<TaxQuarterKey, MutableQuarter>();
      for (const qr of quarterRanges) {
        quarters.set(qr.quarter, {
          quarter: qr.quarter,
          label: qr.label,
          startDate: qr.startDate,
          endDate: qr.endDate,
          invoiceCount: 0,
          billedNetMu: 0,
          billedGrossMu: 0,
          taxCollectedMu: 0,
          cashCollectedMu: 0,
        });
      }
      entry = {
        currencyCode: code,
        invoiceCount: 0,
        paidCount: 0,
        unpaidCount: 0,
        grossSalesMu: 0,
        netSubtotalMu: 0,
        taxableSalesMu: 0,
        exemptSalesMu: 0,
        reverseChargeSalesMu: 0,
        primaryTaxCollectedMu: 0,
        secondaryTaxCollectedMu: 0,
        withholdingTaxTotalMu: 0,
        netPayableTotalMu: 0,
        collectedCashMu: 0,
        cashBasisCollectedMu: 0,
        cashBasisPaymentCount: 0,
        creditsAppliedMu: 0,
        rates: new Map(),
        quarters,
        clients: new Map(),
      };
      byCurrencyMap.set(code, entry);
    }
    return entry;
  };

  const ensureClient = (
    bucket: MutableCurrencyBucket,
    clientId: string | null,
    snapshot: schema.ClientSnapshot | null | undefined
  ): MutableClient => {
    const id = resolveClientIdentity(clientId, snapshot);
    let existing = bucket.clients.get(id.clientKey);
    if (!existing) {
      existing = {
        ...id,
        invoiceCount: 0,
        paidCount: 0,
        billedNetMu: 0,
        billedGrossMu: 0,
        taxCollectedMu: 0,
        cashCollectedMu: 0,
      };
      bucket.clients.set(id.clientKey, existing);
    } else {
      if (!existing.clientCompany && id.clientCompany) existing.clientCompany = id.clientCompany;
      if (!existing.clientEmail && id.clientEmail) existing.clientEmail = id.clientEmail;
      if (!existing.clientTaxId && id.clientTaxId) existing.clientTaxId = id.clientTaxId;
    }
    return existing;
  };

  for (const inv of eligibleInvoices) {
    const cc = inv.currencyCode.trim().toUpperCase() || 'USD';
    const bucket = ensureCurrency(cc);
    const snap = inv.issuerSnapshot;
    const isReverseCharge = snap?.reverseCharge === true;
    const isSmallBizExempt = snap?.smallBusinessExempt === true;

    const netSubtotalMu = Math.max(0, inv.subtotalMu - inv.discountTotalMu);
    const netPayableMu = computeNetPayableMu(
      inv.grandTotalMu,
      inv.withholdingRateBps,
      getActiveLateFeeAmountMu(inv.issuerSnapshot)
    );
    const withholdingMu = Math.max(0, inv.grandTotalMu - netPayableMu);

    let secondaryTaxMu = 0;
    if (!isReverseCharge && !isSmallBizExempt && snap?.secondaryTaxRate && snap.secondaryTaxRate > 0) {
      const lines = (linesByInv.get(inv.id) ?? []).map((li) => ({
        id: li.id,
        description: li.description,
        quantity: milliToQuantity(li.quantityMilli),
        unitType: li.unitType,
        unitPrice: fromMinorUnits(li.unitPriceMu, cc),
        discount: fromMinorUnits(li.discountMu, cc),
        taxable: li.taxable,
      }));
      const discountVal =
        inv.discountType === 'percent'
          ? bpsToPercent(inv.discountValue)
          : fromMinorUnits(inv.discountValue, cc);
      const effectiveRate = resolveEffectiveTaxRatePercent(inv.taxRateBps, inv.taxRatePpm);
      const computed = calculateInvoiceTotals(
        lines,
        inv.discountType,
        discountVal,
        effectiveRate,
        fromMinorUnits(inv.shippingFeeMu, cc),
        fromMinorUnits(inv.amountPaidMu, cc),
        inv.status,
        cc,
        {
          secondaryTaxRate: snap.secondaryTaxRate,
          taxInclusive: inv.taxMode === 'inclusive',
          withholdingTaxRate: bpsToPercent(inv.withholdingRateBps),
          ratePpm: inv.taxRatePpm ?? inv.taxRateBps * 100,
        }
      );
      secondaryTaxMu = toMinorUnits(computed.secondaryTaxTotal ?? 0, cc);
    }

    const totalTaxMu = safeAddMu(inv.taxTotalMu, secondaryTaxMu);
    const isPaid = inv.status === 'Paid' || inv.balanceDueMu <= 0;

    bucket.invoiceCount += 1;
    if (isPaid) {
      bucket.paidCount += 1;
    } else {
      bucket.unpaidCount += 1;
    }

    bucket.grossSalesMu = safeAddMu(bucket.grossSalesMu, inv.grandTotalMu);
    bucket.netSubtotalMu = safeAddMu(bucket.netSubtotalMu, netSubtotalMu);
    bucket.primaryTaxCollectedMu = safeAddMu(bucket.primaryTaxCollectedMu, inv.taxTotalMu);
    bucket.secondaryTaxCollectedMu = safeAddMu(bucket.secondaryTaxCollectedMu, secondaryTaxMu);
    bucket.withholdingTaxTotalMu = safeAddMu(bucket.withholdingTaxTotalMu, withholdingMu);
    bucket.netPayableTotalMu = safeAddMu(bucket.netPayableTotalMu, netPayableMu);

    if (isReverseCharge) {
      bucket.reverseChargeSalesMu = safeAddMu(bucket.reverseChargeSalesMu, netSubtotalMu);
    } else if (isSmallBizExempt) {
      bucket.exemptSalesMu = safeAddMu(bucket.exemptSalesMu, netSubtotalMu);
    } else {
      const taxableMu = Math.max(0, inv.taxableSubtotalMu);
      bucket.taxableSalesMu = safeAddMu(bucket.taxableSalesMu, taxableMu);
      const nonTaxableMu = Math.max(0, netSubtotalMu - taxableMu);
      if (nonTaxableMu > 0) {
        bucket.exemptSalesMu = safeAddMu(bucket.exemptSalesMu, nonTaxableMu);
      }
    }

    // Group by primary tax rate / exemption status
    const rateKey = isReverseCharge
      ? 'reverse_charge'
      : isSmallBizExempt
        ? 'small_business_exempt'
        : `rate_${inv.taxRatePpm ?? inv.taxRateBps * 100}`;
    const rateLabel = isReverseCharge
      ? '0% (Reverse Charge)'
      : isSmallBizExempt
        ? '0% (Small Business Exempt)'
        : formatTaxRatePercent(inv.taxRateBps, inv.taxRatePpm);

    let rateRow = bucket.rates.get(rateKey);
    if (!rateRow) {
      rateRow = {
        key: rateKey,
        label: rateLabel,
        invoiceCount: 0,
        taxableMu: 0,
        taxMu: 0,
      };
      bucket.rates.set(rateKey, rateRow);
    }
    rateRow.invoiceCount += 1;
    rateRow.taxableMu = safeAddMu(
      rateRow.taxableMu,
      isReverseCharge || isSmallBizExempt ? netSubtotalMu : inv.taxableSubtotalMu
    );
    rateRow.taxMu = safeAddMu(rateRow.taxMu, inv.taxTotalMu);

    // Quarter accrual bucketing by issueDate
    const qKey = resolveQuarterKey(inv.issueDate, quarterRanges, useCalendarMonthFallback);
    const qBucket = bucket.quarters.get(qKey);
    if (qBucket) {
      qBucket.invoiceCount += 1;
      qBucket.billedNetMu = safeAddMu(qBucket.billedNetMu, netSubtotalMu);
      qBucket.billedGrossMu = safeAddMu(qBucket.billedGrossMu, inv.grandTotalMu);
      qBucket.taxCollectedMu = safeAddMu(qBucket.taxCollectedMu, totalTaxMu);
    }

    // Client accrual rollup
    const cBucket = ensureClient(bucket, inv.clientId, inv.clientSnapshot);
    cBucket.invoiceCount += 1;
    if (isPaid) cBucket.paidCount += 1;
    cBucket.billedNetMu = safeAddMu(cBucket.billedNetMu, netSubtotalMu);
    cBucket.billedGrossMu = safeAddMu(cBucket.billedGrossMu, inv.grandTotalMu);
    cBucket.taxCollectedMu = safeAddMu(cBucket.taxCollectedMu, totalTaxMu);
  }

  for (const p of paymentRows) {
    const netMu = Math.max(0, p.amountMu - p.refundedMu);
    if (netMu <= 0) continue;
    const curBucket = ensureCurrency(p.currencyCode);
    curBucket.collectedCashMu = safeAddMu(curBucket.collectedCashMu, netMu);
  }

  // Apply Cash-Basis payments (bucketed strictly by paidAt date!)
  for (const p of cashBasisPaymentRows) {
    const netMu = Math.max(0, p.amountMu - p.refundedMu);
    if (netMu <= 0) continue;
    if (p.invoiceId) {
      const meta = invMetaById.get(p.invoiceId);
      if (meta) {
        if (meta.voidedAt || meta.status === 'Cancelled') continue;
        const docType = meta.issuerSnapshot?.documentType ?? 'invoice';
        if (docType === 'quote' || docType === 'estimate') continue;
      }
    }
    const bucket = ensureCurrency(p.currencyCode);
    bucket.cashBasisCollectedMu = safeAddMu(bucket.cashBasisCollectedMu, netMu);
    bucket.cashBasisPaymentCount += 1;

    const paidIso = p.paidAt.toISOString().slice(0, 10);
    const qKey = resolveQuarterKey(paidIso, quarterRanges, useCalendarMonthFallback);
    const qBucket = bucket.quarters.get(qKey);
    if (qBucket) {
      qBucket.cashCollectedMu = safeAddMu(qBucket.cashCollectedMu, netMu);
    }

    const meta = p.invoiceId ? invMetaById.get(p.invoiceId) : undefined;
    const cBucket = ensureClient(
      bucket,
      meta?.clientId ?? null,
      meta?.clientSnapshot ?? { name: 'Unlinked Payment', address: '' }
    );
    cBucket.cashCollectedMu = safeAddMu(cBucket.cashCollectedMu, netMu);
  }

  for (const cn of creditRows) {
    if (cn.amountMu <= 0) continue;
    const curBucket = ensureCurrency(cn.currencyCode);
    curBucket.creditsAppliedMu = safeAddMu(curBucket.creditsAppliedMu, cn.amountMu);
  }

  const byCurrency: Record<string, CurrencyTaxSummary> = {};
  let totalUnpaidOpen = 0;
  const threshold1099Usd = getIrs1099NecThresholdUsd(period.taxYear);

  // Outbound vendor payments in period (1099-NEC is issued BY you TO vendors/contractors you paid >= threshold)
  const outboundConditions = [
    eq(schema.payments.organizationId, organizationId),
    eq(schema.payments.direction, 'outbound'),
    eq(schema.payments.status, 'succeeded'),
  ];
  if (period.startDate) {
    outboundConditions.push(gte(schema.payments.paidAt, new Date(`${period.startDate}T00:00:00.000Z`)));
  }
  if (period.endDate) {
    outboundConditions.push(lte(schema.payments.paidAt, new Date(`${period.endDate}T23:59:59.999Z`)));
  }
  const outboundPayRows = await db
    .select({
      id: schema.payments.id,
      currencyCode: schema.payments.currencyCode,
      amountMu: schema.payments.amountMu,
      refundedMu: schema.payments.refundedMu,
      reference: schema.payments.reference,
      notes: schema.payments.notes,
    })
    .from(schema.payments)
    .where(and(...outboundConditions))
    .orderBy(asc(schema.payments.paidAt), asc(schema.payments.id))
    .limit(50_000);

  const outboundByCurrency = new Map<
    string,
    {
      totalMu: number;
      byVendor: Map<
        string,
        { vendorKey: string; vendorName: string; paymentCount: number; totalPaidMu: number }
      >;
    }
  >();
  const addOutboundVendor = (rawCode: string, rawVendorName: string, netMu: number) => {
    if (netMu <= 0) return;
    const code = rawCode.trim().toUpperCase() || 'USD';
    let agg = outboundByCurrency.get(code);
    if (!agg) {
      agg = { totalMu: 0, byVendor: new Map() };
      outboundByCurrency.set(code, agg);
    }
    agg.totalMu = safeAddMu(agg.totalMu, netMu);
    const displayName = rawVendorName.trim() || 'Unnamed Contractor';
    const vendorKey = displayName.toLowerCase();
    const existingVendor = agg.byVendor.get(vendorKey);
    if (existingVendor) {
      existingVendor.paymentCount += 1;
      existingVendor.totalPaidMu = safeAddMu(existingVendor.totalPaidMu, netMu);
    } else {
      agg.byVendor.set(vendorKey, {
        vendorKey,
        vendorName: displayName,
        paymentCount: 1,
        totalPaidMu: netMu,
      });
    }
    ensureCurrency(code);
  };

  for (const op of outboundPayRows) {
    const netMu = Math.max(0, op.amountMu - op.refundedMu);
    addOutboundVendor(op.currencyCode, op.reference || op.notes || op.id, netMu);
  }

  // Expenses in period (feeds contractor 1099-NEC, deductible expense summary, and R7a receipt volume)
  const expConditions = [eq(schema.expenses.organizationId, organizationId)];
  if (period.startDate) {
    expConditions.push(gte(schema.expenses.expenseDate, period.startDate));
  }
  if (period.endDate) {
    expConditions.push(lte(schema.expenses.expenseDate, period.endDate));
  }
  const periodExpenses = await db
    .select({
      id: schema.expenses.id,
      expenseDate: schema.expenses.expenseDate,
      vendor: schema.expenses.vendor,
      currencyCode: schema.expenses.currencyCode,
      amountMu: schema.expenses.amountMu,
      taxMu: schema.expenses.taxMu,
      category: schema.expenses.category,
      isBillable: schema.expenses.isBillable,
      rebilledInvoiceId: schema.expenses.rebilledInvoiceId,
      receiptStorageKey: schema.expenses.receiptStorageKey,
      receiptSizeBytes: schema.expenses.receiptSizeBytes,
      isContractorPayment: schema.expenses.isContractorPayment,
      deductibility: schema.expenses.deductibility,
    })
    .from(schema.expenses)
    .where(and(...expConditions))
    .orderBy(
      asc(schema.expenses.expenseDate),
      asc(schema.expenses.createdAt),
      asc(schema.expenses.id)
    )
    .limit(MAX_EXPORT_SCAN_ROWS);

  for (const exp of periodExpenses) {
    ensureCurrency(exp.currencyCode);
    if (exp.isContractorPayment) {
      addOutboundVendor(exp.currencyCode, exp.vendor, Math.max(0, exp.amountMu));
    }
  }
  const periodExpenseSummaryByCurrency = summarizeExpensesByCurrency(periodExpenses);

  // Invoice attachments for export volume & shared R7a partitioning
  const periodAttachments: Array<{ id: string; invoiceId: string; sizeBytes: number }> = [];
  for (const idChunk of chunkArray(eligibleIds, TAX_SUMMARY_ID_CHUNK)) {
    const attChunk = await db
      .select({
        id: schema.invoiceAttachments.id,
        invoiceId: schema.invoiceAttachments.invoiceId,
        sizeBytes: schema.invoiceAttachments.sizeBytes,
      })
      .from(schema.invoiceAttachments)
      .where(
        and(
          eq(schema.invoiceAttachments.organizationId, organizationId),
          inArray(schema.invoiceAttachments.invoiceId, idChunk)
        )
      )
      .orderBy(asc(schema.invoiceAttachments.createdAt), asc(schema.invoiceAttachments.id));
    periodAttachments.push(...attChunk);
  }
  const attachmentsByInv = new Map<string, Array<{ id: string; sizeBytes: number }>>();
  let totalAttachmentBytes = 0;
  for (const att of periodAttachments) {
    const sz = Math.max(0, att.sizeBytes);
    totalAttachmentBytes += sz;
    const arr = attachmentsByInv.get(att.invoiceId) ?? [];
    arr.push({ id: att.id, sizeBytes: sz });
    attachmentsByInv.set(att.invoiceId, arr);
  }
  const receiptInputs: ExportPartitionReceiptInput[] = [];
  for (const exp of periodExpenses) {
    if (!exp.receiptStorageKey) continue;
    const sz = Math.max(0, exp.receiptSizeBytes ?? 0);
    totalAttachmentBytes += sz;
    receiptInputs.push({
      id: exp.id,
      expenseDate: exp.expenseDate,
      sizeBytes: sz,
    });
  }

  const quarterVolumeMap = new Map<TaxQuarterKey, ExportVolumeQuarterItem>();
  for (const qr of quarterRanges) {
    quarterVolumeMap.set(qr.quarter, {
      quarter: qr.quarter,
      label: qr.label,
      startDate: qr.startDate,
      endDate: qr.endDate,
      invoiceCount: 0,
      attachmentBytes: 0,
    });
  }
  for (const inv of eligibleInvoices) {
    const qKey = resolveQuarterKey(inv.issueDate, quarterRanges, useCalendarMonthFallback);
    const qv = quarterVolumeMap.get(qKey);
    if (qv) {
      qv.invoiceCount += 1;
      for (const att of attachmentsByInv.get(inv.id) ?? []) {
        qv.attachmentBytes += att.sizeBytes;
      }
    }
  }
  for (const rec of receiptInputs) {
    const qKey = resolveQuarterKey(rec.expenseDate, quarterRanges, useCalendarMonthFallback);
    const qv = quarterVolumeMap.get(qKey);
    if (qv) {
      qv.attachmentBytes += rec.sizeBytes;
    }
  }

  const partitionedParts = partitionExportAssets({
    invoices: eligibleInvoices.map((inv) => ({
      id: inv.id,
      issueDate: inv.issueDate,
      attachments: attachmentsByInv.get(inv.id) ?? [],
    })),
    receipts: receiptInputs,
  });

  const exportVolume: ExportVolumeSummary = {
    invoicePdfCount: eligibleInvoices.length,
    attachmentBytes: totalAttachmentBytes,
    exceedsLimits:
      eligibleInvoices.length > MAX_EXPORT_PACK_PDFS ||
      totalAttachmentBytes > MAX_EXPORT_ATTACHMENTS_BYTES ||
      partitionedParts.length > 1,
    quarters: quarterRanges.map((qr) => quarterVolumeMap.get(qr.quarter)!),
    suggestedParts: partitionedParts.map((p) => ({
      part: p.part,
      label: p.label,
      invoiceCount: p.invoiceCount,
      attachmentCount: p.attachmentCount,
      receiptCount: p.receiptCount,
      attachmentBytes: p.attachmentBytes,
      oversizedItemCount: p.oversizedItemCount,
    })),
  };

  for (const [code, b] of byCurrencyMap) {
    totalUnpaidOpen += b.unpaidCount;
    const threshold1099Mu = toMinorUnits(threshold1099Usd, code);
    const outAgg = outboundByCurrency.get(code);
    const vendorOutboundTotalMu = outAgg?.totalMu ?? 0;
    const vendorOutboundSummaries: VendorOutboundSummaryItem[] = outAgg
      ? Array.from(outAgg.byVendor.values())
          .sort((a, z) => z.totalPaidMu - a.totalPaidMu || a.vendorName.localeCompare(z.vendorName))
          .map((v) => ({
            vendorKey: v.vendorKey,
            vendorName: v.vendorName,
            paymentCount: v.paymentCount,
            totalPaidMu: v.totalPaidMu,
            totalPaid: safeFromMinorUnits(v.totalPaidMu, code),
            meets1099Threshold: code === 'USD' ? v.totalPaidMu >= threshold1099Mu : false,
          }))
      : [];
    const vendorOutbound1099Count = vendorOutboundSummaries.filter(
      (v) => v.meets1099Threshold
    ).length;

    const rateBreakdown: TaxRateBreakdownItem[] = [...b.rates.values()]
      .sort((a, z) => a.label.localeCompare(z.label))
      .map((r) => ({
        key: r.key,
        label: r.label,
        invoiceCount: r.invoiceCount,
        taxableMu: r.taxableMu,
        taxable: safeFromMinorUnits(r.taxableMu, code),
        taxMu: r.taxMu,
        tax: safeFromMinorUnits(r.taxMu, code),
      }));

    const quarterlyBreakdown: TaxQuarterBreakdownItem[] = quarterRanges.map((qr) => {
      const q = b.quarters.get(qr.quarter)!;
      return {
        quarter: q.quarter,
        label: q.label,
        startDate: q.startDate,
        endDate: q.endDate,
        invoiceCount: q.invoiceCount,
        billedNetMu: q.billedNetMu,
        billedNet: safeFromMinorUnits(q.billedNetMu, code),
        billedGrossMu: q.billedGrossMu,
        billedGross: safeFromMinorUnits(q.billedGrossMu, code),
        taxCollectedMu: q.taxCollectedMu,
        taxCollected: safeFromMinorUnits(q.taxCollectedMu, code),
        cashCollectedMu: q.cashCollectedMu,
        cashCollected: safeFromMinorUnits(q.cashCollectedMu, code),
      };
    });

    const clientSummaries: ClientAnnualTaxSummaryItem[] = [...b.clients.values()]
      .sort((a, z) => z.cashCollectedMu - a.cashCollectedMu || z.billedGrossMu - a.billedGrossMu || a.clientName.localeCompare(z.clientName))
      .map((c) => ({
        clientKey: c.clientKey,
        clientId: c.clientId,
        clientName: c.clientName,
        clientCompany: c.clientCompany,
        clientEmail: c.clientEmail,
        clientTaxId: c.clientTaxId,
        invoiceCount: c.invoiceCount,
        paidCount: c.paidCount,
        billedNetMu: c.billedNetMu,
        billedNet: safeFromMinorUnits(c.billedNetMu, code),
        billedGrossMu: c.billedGrossMu,
        billedGross: safeFromMinorUnits(c.billedGrossMu, code),
        taxCollectedMu: c.taxCollectedMu,
        taxCollected: safeFromMinorUnits(c.taxCollectedMu, code),
        cashCollectedMu: c.cashCollectedMu,
        cashCollected: safeFromMinorUnits(c.cashCollectedMu, code),
        meets1099Threshold: code === 'USD' ? c.cashCollectedMu >= threshold1099Mu : false,
      }));

    byCurrency[code] = {
      currencyCode: code,
      invoiceCount: b.invoiceCount,
      paidCount: b.paidCount,
      unpaidCount: b.unpaidCount,
      grossSalesMu: b.grossSalesMu,
      grossSales: safeFromMinorUnits(b.grossSalesMu, code),
      netSubtotalMu: b.netSubtotalMu,
      netSubtotal: safeFromMinorUnits(b.netSubtotalMu, code),
      taxableSalesMu: b.taxableSalesMu,
      taxableSales: safeFromMinorUnits(b.taxableSalesMu, code),
      exemptSalesMu: b.exemptSalesMu,
      exemptSales: safeFromMinorUnits(b.exemptSalesMu, code),
      reverseChargeSalesMu: b.reverseChargeSalesMu,
      reverseChargeSales: safeFromMinorUnits(b.reverseChargeSalesMu, code),
      primaryTaxCollectedMu: b.primaryTaxCollectedMu,
      primaryTaxCollected: safeFromMinorUnits(b.primaryTaxCollectedMu, code),
      secondaryTaxCollectedMu: b.secondaryTaxCollectedMu,
      secondaryTaxCollected: safeFromMinorUnits(b.secondaryTaxCollectedMu, code),
      withholdingTaxTotalMu: b.withholdingTaxTotalMu,
      withholdingTaxTotal: safeFromMinorUnits(b.withholdingTaxTotalMu, code),
      netPayableTotalMu: b.netPayableTotalMu,
      netPayableTotal: safeFromMinorUnits(b.netPayableTotalMu, code),
      collectedCashMu: b.collectedCashMu,
      collectedCash: safeFromMinorUnits(b.collectedCashMu, code),
      cashBasisCollectedMu: b.cashBasisCollectedMu,
      cashBasisCollected: safeFromMinorUnits(b.cashBasisCollectedMu, code),
      cashBasisPaymentCount: b.cashBasisPaymentCount,
      creditsAppliedMu: b.creditsAppliedMu,
      creditsApplied: safeFromMinorUnits(b.creditsAppliedMu, code),
      rateBreakdown,
      quarterlyBreakdown,
      clientSummaries,
      threshold1099Usd,
      vendorOutbound1099Count,
      vendorOutboundTotalMu,
      vendorOutboundTotal: safeFromMinorUnits(vendorOutboundTotalMu, code),
      vendorOutboundSummaries,
      ...(periodExpenseSummaryByCurrency[code]
        ? { expenseSummary: periodExpenseSummaryByCurrency[code] }
        : {}),
    };
  }

  const craGstCliff = await computeCraGstCliff(
    db,
    organizationId,
    period,
    Boolean(params.includeDrafts)
  );

  const currencyCodes = Object.keys(byCurrency);
  const readinessChecks: TaxReadinessCheck[] = [
    businessProfileSummary.name.trim()
      ? {
          id: 'business_name',
          status: 'pass',
          title: 'Business legal name set',
          detail: `Appears on CPA summary PDF as "${businessProfileSummary.name.trim()}".`,
        }
      : {
          id: 'business_name',
          status: 'warn',
          title: 'Add your business legal name',
          detail: 'Required on Schedule C / T2125 summaries and accountant exports.',
          href: '/builder?tab=settings',
        },
    businessProfileSummary.taxId.trim()
      ? {
          id: 'business_tax_id',
          status: 'pass',
          title: 'Tax ID (EIN / BN / GST-HST) recorded',
          detail: `Stored in Business Settings (${businessProfileSummary.taxId.trim()}).`,
        }
      : {
          id: 'business_tax_id',
          status: 'warn',
          title: 'Add EIN, SSN/ITIN note, or CRA BN',
          detail: 'Your CPA needs your federal tax or GST/HST number to verify filings.',
          href: '/builder?tab=settings',
        },
    draftsInPeriodCount > 0
      ? {
          id: 'drafts_in_period',
          status: 'warn',
          title: `${draftsInPeriodCount} draft ${draftsInPeriodCount === 1 ? 'invoice' : 'invoices'} excluded`,
          detail: 'Drafts are left out of tax totals. Send or delete obsolete drafts before closing the year.',
          href: '/builder?tab=saved',
        }
      : {
          id: 'drafts_in_period',
          status: 'pass',
          title: 'No stray draft invoices in this period',
          detail: 'All non-estimate records in this tax year are finalized.',
        },
    totalUnpaidOpen > 0
      ? {
          id: 'unpaid_invoices',
          status: 'info',
          title: `${totalUnpaidOpen} open unpaid ${totalUnpaidOpen === 1 ? 'invoice' : 'invoices'} in this period`,
          detail: 'Cash-basis filers report these in the year payment clears; accrual filers report them when issued.',
          href: '/dashboard',
        }
      : {
          id: 'unpaid_invoices',
          status: 'pass',
          title: 'All issued invoices are settled',
          detail: 'Cash-basis and accrual-basis invoice counts align for this period.',
        },
  ];

  if (currencyCodes.length > 1) {
    readinessChecks.push({
      id: 'multi_currency_fx',
      status: 'info',
      title: `Multi-currency workspace (${currencyCodes.join(', ')})`,
      detail: 'Totals are strictly separated by currency. Convert non-filing currencies using official IRS or Bank of Canada annual exchange rates.',
    });
  }

  if (craGstCliff?.singleQuarterExceeded) {
    readinessChecks.push({
      id: 'ca_gst_single_quarter_cliff',
      status: 'warn',
      title: `CRA GST/HST single-quarter $30,000 CAD cliff exceeded (${craGstCliff.singleQuarterMaxLabel ?? ''})`,
      detail: `Single-quarter CAD revenue reached $${craGstCliff.singleQuarterMaxCad.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} CAD. Per CRA rules, register for GST/HST on the supply that pushed you over $30,000.`,
    });
  } else if (craGstCliff?.rollingFourQuartersExceeded) {
    readinessChecks.push({
      id: 'ca_gst_rolling_4q_cliff',
      status: 'warn',
      title: `CRA GST/HST rolling 4-quarter $30,000 CAD cliff exceeded (${craGstCliff.rollingFourQuartersWindowLabel ?? ''})`,
      detail: `Rolling 4-quarter CAD revenue reached $${craGstCliff.rollingFourQuartersMaxCad.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} CAD. You are no longer a small supplier and must register for GST/HST.`,
    });
  } else if (craGstCliff?.status === 'approaching') {
    readinessChecks.push({
      id: 'ca_gst_cliff_approaching',
      status: 'info',
      title: 'Approaching CRA $30,000 CAD GST/HST small-supplier cliff',
      detail: `Peak single quarter: $${craGstCliff.singleQuarterMaxCad.toLocaleString('en-CA')} (${craGstCliff.singleQuarterPct}%) · Peak rolling 4 quarters: $${craGstCliff.rollingFourQuartersMaxCad.toLocaleString('en-CA')} (${craGstCliff.rollingFourQuartersPct}%).`,
    });
  }

  return {
    period,
    byCurrency,
    expensesByCurrency: periodExpenseSummaryByCurrency,
    matchingInvoiceIds: eligibleIds,
    businessProfileSummary,
    readinessChecks,
    craGstCliff,
    exportVolume,
  };
}
