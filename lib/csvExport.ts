import { calculateLineItemTotal, getInvoiceCurrency, toLocalISODate } from './calculations';
import { sanitizeISODate } from './invoiceDefaults';
import type { BusinessProfile, Client, Invoice } from './types';

/** UTF-8 Byte Order Mark so Microsoft Excel opens Unicode characters (€, £, ₹, accents) cleanly. */
export const UTF8_BOM = '\uFEFF';

export type CsvExportFormat = 'standard' | 'qbo' | 'xero';

export const INVOICE_CSV_HEADERS = [
  'Invoice Number',
  'Status',
  'Issue Date',
  'Due Date',
  'Client Name',
  'Client Email',
  'Currency',
  'Subtotal',
  'Discount',
  'Tax',
  'Shipping',
  'Grand Total',
  'Amount Paid',
  'Balance Due',
  'Payment Terms',
  'Document Type',
  'Tax Rate %',
  'Secondary Tax',
  'Withholding Tax',
  'Tax Exempt / Reverse Charge',
] as const;

export const QBO_CSV_HEADERS = [
  '*InvoiceNo',
  '*Customer',
  '*InvoiceDate',
  '*DueDate',
  'Terms',
  'Item(Product/Service)',
  'ItemDescription',
  'ItemQuantity',
  'ItemRate',
  '*ItemAmount',
  'ItemTaxCode',
  'ItemTaxAmount',
  'Currency',
  'Memo',
] as const;

export const XERO_CSV_HEADERS = [
  '*ContactName',
  'EmailAddress',
  '*InvoiceNumber',
  'Reference',
  '*InvoiceDate',
  '*DueDate',
  'Description',
  '*Quantity',
  '*UnitAmount',
  'Discount',
  '*AccountCode',
  '*TaxType',
  'TaxAmount',
  'Currency',
] as const;

export const PAYMENTS_CSV_HEADERS = [
  'Payment ID',
  'Paid At',
  'Invoice Number',
  'Client Name',
  'Currency',
  'Amount',
  'Refunded',
  'Net Amount',
  'Method',
  'Provider',
  'Status',
  'Reference',
  'Notes',
] as const;

export const CREDIT_NOTES_CSV_HEADERS = [
  'Credit Note Number',
  'Created At',
  'Invoice Number',
  'Client Name',
  'Currency',
  'Amount',
  'Status',
  'Reason',
] as const;

export const CLIENTS_CSV_HEADERS = [
  'Client Name',
  'Company',
  'Email',
  'Phone',
  'Tax ID',
  'Address',
  'Notes',
] as const;

export const TAX_SUMMARY_CSV_HEADERS = [
  'Period Start',
  'Period End',
  'Currency',
  'Invoice Count',
  'Paid Count',
  'Unpaid Count',
  'Gross Sales',
  'Net Subtotal',
  'Taxable Sales',
  'Exempt Sales',
  'Reverse Charge Sales',
  'Primary Tax Collected',
  'Secondary Tax Collected',
  'Withholding Tax',
  'Net Payable Total',
  'Cash Basis Collected',
  'Accrual-Cohort Collected',
  'Credits Applied',
] as const;

export const CLIENT_ANNUAL_SUMMARY_CSV_HEADERS = [
  'Period',
  'Currency',
  'Client Name',
  'Company',
  'Email',
  'Tax ID',
  'Invoice Count',
  'Paid Count',
  'Billed Net',
  'Billed Gross',
  'Tax Collected',
  'Cash Collected (Paid In Period)',
  'Meets 1099-NEC Threshold ($2,000 in 2026+ / $600 prior)',
] as const;

export const QUARTERLY_TAX_CSV_HEADERS = [
  'Period',
  'Currency',
  'Quarter',
  'Start Date',
  'End Date',
  'Invoice Count',
  'Billed Net',
  'Billed Gross',
  'Tax Collected',
  'Cash Collected (Paid In Quarter)',
] as const;

export const TAX_RATE_BREAKDOWN_CSV_HEADERS = [
  'Period',
  'Currency',
  'Tax Rate / Exemption',
  'Invoice Count',
  'Taxable Amount',
  'Tax Collected',
] as const;

/**
 * Matches spreadsheet formula-injection triggers per OWASP CSV Injection guidance:
 * leading `=`, `+`, `-`, `@`, `\t`, `\r` (plus leading Unicode whitespace before formula triggers).
 */
const FORMULA_INJECTION_RE =
  /^[\u0000-\u001F\u007F\u0085\u00AD\u034F\u061C\u180E\p{Cf}\s]*[=+\-@\t\r\n;]/u;

const CURRENCY_DECIMALS_CACHE = new Map<string, number>();

/**
 * Neutralizes CSV / spreadsheet formula injection by prefixing dangerous leading
 * characters (`=`, `+`, `-`, `@`, `\t`, `\r`) with a single quote (`'`).
 */
export function neutralizeCsvFormula(raw: string): string {
  if (!raw) return '';
  return FORMULA_INJECTION_RE.test(raw) ? `'${raw}` : raw;
}

/**
 * Serializes a single cell according to RFC-4180 with formula-injection neutralization:
 * 1. Neutralizes formula triggers first.
 * 2. Quotes fields containing commas, double quotes, CR, or LF, escaping `"` as `""`.
 */
export function escapeCsvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const raw =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? String(value)
        : ''
      : String(value);

  const safe = neutralizeCsvFormula(raw);

  if (/[",;\t\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Resolves standard ISO-4217 minor-unit precision for a currency code (e.g. USD=2, JPY=0, KWD=3).
 */
export function getCurrencyFractionDigits(currencyCode = 'USD'): number {
  const code = (currencyCode || 'USD').trim().toUpperCase();
  const cached = CURRENCY_DECIMALS_CACHE.get(code);
  if (cached !== undefined) return cached;

  let digits = 2;
  if (/^[A-Z]{3}$/.test(code)) {
    try {
      const resolved = new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: code,
      }).resolvedOptions();
      if (typeof resolved.maximumFractionDigits === 'number') {
        digits = resolved.maximumFractionDigits;
      }
    } catch {
      digits = 2;
    }
  }

  CURRENCY_DECIMALS_CACHE.set(code, digits);
  return digits;
}

/**
 * Formats a numeric invoice amount as a plain decimal string (no currency symbols or
 * thousands separators) respecting the currency's ISO-4217 precision so spreadsheets
 * and accounting tools (Excel, QuickBooks, Xero) can sum columns directly.
 */
export function formatCsvAmount(value: unknown, currencyCode = 'USD'): string {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const decimals = getCurrencyFractionDigits(currencyCode);
  const factor = 10 ** decimals;
  const rounded = Math.round((num + Math.sign(num) * Number.EPSILON) * factor) / factor;
  const normalized = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  return normalized.toFixed(decimals);
}

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;

/**
 * Normalizes an invoice date to unambiguous ISO `YYYY-MM-DD` for clean spreadsheet sorting
 * across US/EU locales. Returns `''` for missing or invalid dates (never `"Invalid Date"`).
 */
export function formatCsvDate(dateStr: unknown): string {
  if (typeof dateStr !== 'string') return '';
  const trimmed = dateStr.trim();
  if (!trimmed) return '';

  const iso = sanitizeISODate(trimmed, '');
  if (iso) return iso;

  // Reject impossible ISO-shaped calendar dates (e.g. 2026-02-31) instead of letting Date roll over
  if (ISO_DATE_PREFIX_RE.test(trimmed)) {
    return '';
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return toLocalISODate(parsed);
  }
  return '';
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function formatTaxRateCell(taxRate: unknown, taxRatePpm?: number | null): string {
  const pct =
    typeof taxRatePpm === 'number' && Number.isFinite(taxRatePpm) && taxRatePpm >= 0
      ? taxRatePpm / 10_000
      : nonNegativeNumber(taxRate);
  return pct.toFixed(4).replace(/\.?0+$/, '') || '0';
}

function formatTaxExemptionFlag(inv: Invoice): string {
  if (inv.reverseCharge && inv.smallBusinessExempt) {
    return 'Reverse Charge & Small Business Exempt';
  }
  if (inv.reverseCharge) return 'Reverse Charge';
  if (inv.smallBusinessExempt) return 'Small Business Exempt';
  return '';
}

function resolveAccountingTaxLabel(
  inv: Invoice,
  taxable: boolean,
  target: 'qbo' | 'xero'
): string {
  if (inv.reverseCharge) return 'Reverse Charge';
  if (inv.smallBusinessExempt) return target === 'qbo' ? 'EXEMPT' : 'Tax Exempt';
  if (!taxable || (nonNegativeNumber(inv.taxRate) === 0 && nonNegativeNumber(inv.secondaryTaxRate) === 0)) {
    return target === 'qbo' ? 'NON' : 'Tax Exempt';
  }
  return target === 'qbo' ? 'TAX' : 'Tax on Sales';
}

function buildCsvDocument(headers: readonly string[], rows: readonly string[][]): string {
  const headerLine = headers.map((h) => escapeCsvField(h)).join(',');
  if (rows.length === 0) {
    return `${UTF8_BOM}${headerLine}`;
  }
  const serializedRows = rows.map((row) => row.map((cell) => escapeCsvField(cell)).join(','));
  return `${UTF8_BOM}${[headerLine, ...serializedRows].join('\r\n')}`;
}

/**
 * Pure RFC-4180 invoice ledger CSV serializer with UTF-8 BOM and formula neutralization.
 */
export function serializeInvoicesToCsv(
  invoices: readonly Invoice[],
  businessProfile?: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'>
): string {
  const fallbackProfile: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'> =
    businessProfile ?? {
      defaultCurrency: 'USD',
      defaultCurrencySymbol: '$',
    };

  const rows = (invoices || []).map((inv) => {
    const resolvedCurrency = getInvoiceCurrency(inv, fallbackProfile);
    const currency = (resolvedCurrency.code || 'USD').trim().toUpperCase();

    const subtotal = nonNegativeNumber(inv.subtotal);
    const discount = nonNegativeNumber(inv.discountTotal);
    const tax = nonNegativeNumber(inv.taxTotal);
    const secondaryTax = nonNegativeNumber(inv.secondaryTaxTotal);
    const withholdingTax = nonNegativeNumber(inv.withholdingTaxTotal);
    const shipping = nonNegativeNumber(inv.shippingFee);
    const grandTotal = nonNegativeNumber(inv.grandTotal);
    const amountPaid =
      inv.status === 'Paid'
        ? nonNegativeNumber(inv.netPayable ?? grandTotal)
        : nonNegativeNumber(inv.amountPaid);
    const balanceDue = inv.status === 'Paid' ? 0 : nonNegativeNumber(inv.balanceDue);

    return [
      inv.invoiceNumber || '',
      inv.status || 'Draft',
      formatCsvDate(inv.date),
      formatCsvDate(inv.dueDate),
      inv.clientName || '',
      inv.clientEmail || '',
      currency,
      formatCsvAmount(subtotal, currency),
      formatCsvAmount(discount, currency),
      formatCsvAmount(tax, currency),
      formatCsvAmount(shipping, currency),
      formatCsvAmount(grandTotal, currency),
      formatCsvAmount(amountPaid, currency),
      formatCsvAmount(balanceDue, currency),
      inv.paymentTerms || '',
      inv.documentType || 'invoice',
      formatTaxRateCell(inv.taxRate, inv.taxRatePpm),
      formatCsvAmount(secondaryTax, currency),
      formatCsvAmount(withholdingTax, currency),
      formatTaxExemptionFlag(inv),
    ];
  });

  return buildCsvDocument(INVOICE_CSV_HEADERS, rows);
}

/**
 * QuickBooks Online batch invoice import CSV mapper (1 row per line item).
 */
export function serializeInvoicesToQboCsv(
  invoices: readonly Invoice[],
  businessProfile?: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'>
): string {
  const fallbackProfile: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'> =
    businessProfile ?? {
      defaultCurrency: 'USD',
      defaultCurrencySymbol: '$',
    };

  const rows: string[][] = [];
  for (const inv of invoices || []) {
    const currency = (getInvoiceCurrency(inv, fallbackProfile).code || 'USD')
      .trim()
      .toUpperCase();
    const issueDate = formatCsvDate(inv.date);
    const dueDate = formatCsvDate(inv.dueDate) || issueDate;
    const totalTax =
      nonNegativeNumber(inv.taxTotal) + nonNegativeNumber(inv.secondaryTaxTotal);

    const items = inv.lineItems && inv.lineItems.length > 0 ? inv.lineItems : null;
    if (!items) {
      rows.push([
        inv.invoiceNumber || '',
        inv.clientName || '',
        issueDate,
        dueDate,
        inv.paymentTerms || '',
        'Services',
        inv.projectTitle || 'Invoice Summary',
        '1',
        formatCsvAmount(nonNegativeNumber(inv.subtotal), currency),
        formatCsvAmount(nonNegativeNumber(inv.subtotal), currency),
        resolveAccountingTaxLabel(inv, totalTax > 0, 'qbo'),
        formatCsvAmount(totalTax, currency),
        currency,
        inv.notes || '',
      ]);
      continue;
    }

    items.forEach((li, idx) => {
      const lineAmount = calculateLineItemTotal(li, currency);
      rows.push([
        inv.invoiceNumber || '',
        inv.clientName || '',
        issueDate,
        dueDate,
        inv.paymentTerms || '',
        li.unitType || 'Services',
        li.description || 'Line item',
        String(nonNegativeNumber(li.quantity)),
        formatCsvAmount(nonNegativeNumber(li.unitPrice), currency),
        formatCsvAmount(lineAmount, currency),
        resolveAccountingTaxLabel(inv, Boolean(li.taxable), 'qbo'),
        idx === 0 ? formatCsvAmount(totalTax, currency) : formatCsvAmount(0, currency),
        currency,
        idx === 0 ? inv.notes || '' : '',
      ]);
    });
  }

  return buildCsvDocument(QBO_CSV_HEADERS, rows);
}

/**
 * Xero Sales Invoice import CSV mapper (1 row per line item).
 */
export function serializeInvoicesToXeroCsv(
  invoices: readonly Invoice[],
  businessProfile?: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'>
): string {
  const fallbackProfile: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'> =
    businessProfile ?? {
      defaultCurrency: 'USD',
      defaultCurrencySymbol: '$',
    };

  const rows: string[][] = [];
  for (const inv of invoices || []) {
    const currency = (getInvoiceCurrency(inv, fallbackProfile).code || 'USD')
      .trim()
      .toUpperCase();
    const issueDate = formatCsvDate(inv.date);
    const dueDate = formatCsvDate(inv.dueDate) || issueDate;
    const totalTax =
      nonNegativeNumber(inv.taxTotal) + nonNegativeNumber(inv.secondaryTaxTotal);
    const ref = inv.poNumber || inv.projectTitle || '';

    const items = inv.lineItems && inv.lineItems.length > 0 ? inv.lineItems : null;
    if (!items) {
      rows.push([
        inv.clientName || '',
        inv.clientEmail || '',
        inv.invoiceNumber || '',
        ref,
        issueDate,
        dueDate,
        inv.projectTitle || 'Invoice Summary',
        '1',
        formatCsvAmount(nonNegativeNumber(inv.subtotal), currency),
        formatCsvAmount(nonNegativeNumber(inv.discountTotal), currency),
        '200',
        resolveAccountingTaxLabel(inv, totalTax > 0, 'xero'),
        formatCsvAmount(totalTax, currency),
        currency,
      ]);
      continue;
    }

    items.forEach((li, idx) => {
      rows.push([
        inv.clientName || '',
        inv.clientEmail || '',
        inv.invoiceNumber || '',
        ref,
        issueDate,
        dueDate,
        li.description || 'Line item',
        String(nonNegativeNumber(li.quantity)),
        formatCsvAmount(nonNegativeNumber(li.unitPrice), currency),
        formatCsvAmount(nonNegativeNumber(li.discount), currency),
        '200',
        resolveAccountingTaxLabel(inv, Boolean(li.taxable), 'xero'),
        idx === 0 ? formatCsvAmount(totalTax, currency) : formatCsvAmount(0, currency),
        currency,
      ]);
    });
  }

  return buildCsvDocument(XERO_CSV_HEADERS, rows);
}

export function serializeInvoicesCsvByFormat(
  invoices: readonly Invoice[],
  format: CsvExportFormat = 'standard',
  businessProfile?: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'>
): string {
  if (format === 'qbo') {
    return serializeInvoicesToQboCsv(invoices, businessProfile);
  }
  if (format === 'xero') {
    return serializeInvoicesToXeroCsv(invoices, businessProfile);
  }
  return serializeInvoicesToCsv(invoices, businessProfile);
}

export function serializePaymentsToCsv(
  payments: ReadonlyArray<{
    id: string;
    paidAt: string;
    invoiceNumber?: string;
    clientName?: string;
    currencyCode: string;
    amount: number;
    refunded: number;
    method: string;
    provider: string;
    status: string;
    reference?: string;
    notes?: string;
  }>
): string {
  const rows = payments.map((p) => {
    const cc = (p.currencyCode || 'USD').trim().toUpperCase();
    const net = Math.max(0, nonNegativeNumber(p.amount) - nonNegativeNumber(p.refunded));
    return [
      p.id,
      formatCsvDate(p.paidAt),
      p.invoiceNumber || '',
      p.clientName || '',
      cc,
      formatCsvAmount(p.amount, cc),
      formatCsvAmount(p.refunded, cc),
      formatCsvAmount(net, cc),
      p.method || '',
      p.provider || '',
      p.status || '',
      p.reference || '',
      p.notes || '',
    ];
  });
  return buildCsvDocument(PAYMENTS_CSV_HEADERS, rows);
}

export function serializeCreditNotesToCsv(
  credits: ReadonlyArray<{
    creditNoteNumber: string;
    createdAt: string;
    invoiceNumber?: string;
    clientName?: string;
    currencyCode: string;
    amount: number;
    status: string;
    reason: string;
  }>
): string {
  const rows = credits.map((c) => {
    const cc = (c.currencyCode || 'USD').trim().toUpperCase();
    return [
      c.creditNoteNumber || '',
      formatCsvDate(c.createdAt),
      c.invoiceNumber || '',
      c.clientName || '',
      cc,
      formatCsvAmount(c.amount, cc),
      c.status || '',
      c.reason || '',
    ];
  });
  return buildCsvDocument(CREDIT_NOTES_CSV_HEADERS, rows);
}

export function serializeClientsToCsv(
  clients: ReadonlyArray<Pick<Client, 'name' | 'company' | 'email' | 'phone' | 'taxId' | 'address' | 'notes'>>
): string {
  const rows = clients.map((c) => [
    c.name || '',
    c.company || '',
    c.email || '',
    c.phone || '',
    c.taxId || '',
    c.address || '',
    c.notes || '',
  ]);
  return buildCsvDocument(CLIENTS_CSV_HEADERS, rows);
}

export interface TaxSummaryCsvEntry {
  currencyCode: string;
  invoiceCount: number;
  paidCount: number;
  unpaidCount: number;
  grossSales: number;
  netSubtotal: number;
  taxableSales: number;
  exemptSales: number;
  reverseChargeSales: number;
  primaryTaxCollected: number;
  secondaryTaxCollected: number;
  withholdingTaxTotal: number;
  netPayableTotal: number;
  collectedCash: number;
  cashBasisCollected?: number;
  creditsApplied: number;
}

export function serializeTaxSummaryToCsv(
  period: { startDate: string | null; endDate: string | null },
  entries: readonly TaxSummaryCsvEntry[]
): string {
  const rows = entries.map((e) => {
    const cc = (e.currencyCode || 'USD').trim().toUpperCase();
    const cashBasis = e.cashBasisCollected ?? e.collectedCash;
    return [
      period.startDate || 'All Time',
      period.endDate || 'Present',
      cc,
      String(e.invoiceCount),
      String(e.paidCount),
      String(e.unpaidCount),
      formatCsvAmount(e.grossSales, cc),
      formatCsvAmount(e.netSubtotal, cc),
      formatCsvAmount(e.taxableSales, cc),
      formatCsvAmount(e.exemptSales, cc),
      formatCsvAmount(e.reverseChargeSales, cc),
      formatCsvAmount(e.primaryTaxCollected, cc),
      formatCsvAmount(e.secondaryTaxCollected, cc),
      formatCsvAmount(e.withholdingTaxTotal, cc),
      formatCsvAmount(e.netPayableTotal, cc),
      formatCsvAmount(cashBasis, cc),
      formatCsvAmount(e.collectedCash, cc),
      formatCsvAmount(e.creditsApplied, cc),
    ];
  });
  return buildCsvDocument(TAX_SUMMARY_CSV_HEADERS, rows);
}

export interface ClientAnnualSummaryCsvEntry {
  currencyCode: string;
  clientName: string;
  clientCompany: string;
  clientEmail: string;
  clientTaxId: string;
  invoiceCount: number;
  paidCount: number;
  billedNet: number;
  billedGross: number;
  taxCollected: number;
  cashCollected: number;
  meets1099Threshold: boolean;
}

export function serializeClientAnnualSummaryToCsv(
  periodLabel: string,
  entries: readonly ClientAnnualSummaryCsvEntry[]
): string {
  const rows = entries.map((c) => {
    const cc = (c.currencyCode || 'USD').trim().toUpperCase();
    return [
      periodLabel,
      cc,
      c.clientName || '',
      c.clientCompany || '',
      c.clientEmail || '',
      c.clientTaxId || '',
      String(c.invoiceCount),
      String(c.paidCount),
      formatCsvAmount(c.billedNet, cc),
      formatCsvAmount(c.billedGross, cc),
      formatCsvAmount(c.taxCollected, cc),
      formatCsvAmount(c.cashCollected, cc),
      c.meets1099Threshold ? 'Yes' : 'No',
    ];
  });
  return buildCsvDocument(CLIENT_ANNUAL_SUMMARY_CSV_HEADERS, rows);
}

export interface QuarterlyTaxCsvEntry {
  currencyCode: string;
  quarter: string;
  label: string;
  startDate: string;
  endDate: string;
  invoiceCount: number;
  billedNet: number;
  billedGross: number;
  taxCollected: number;
  cashCollected: number;
}

export function serializeQuarterlyTaxToCsv(
  periodLabel: string,
  entries: readonly QuarterlyTaxCsvEntry[]
): string {
  const rows = entries.map((q) => {
    const cc = (q.currencyCode || 'USD').trim().toUpperCase();
    return [
      periodLabel,
      cc,
      q.label || q.quarter,
      q.startDate,
      q.endDate,
      String(q.invoiceCount),
      formatCsvAmount(q.billedNet, cc),
      formatCsvAmount(q.billedGross, cc),
      formatCsvAmount(q.taxCollected, cc),
      formatCsvAmount(q.cashCollected, cc),
    ];
  });
  return buildCsvDocument(QUARTERLY_TAX_CSV_HEADERS, rows);
}

export interface TaxRateBreakdownCsvEntry {
  currencyCode: string;
  label: string;
  invoiceCount: number;
  taxable: number;
  tax: number;
}

export function serializeTaxRateBreakdownToCsv(
  periodLabel: string,
  entries: readonly TaxRateBreakdownCsvEntry[]
): string {
  const rows = entries.map((r) => {
    const cc = (r.currencyCode || 'USD').trim().toUpperCase();
    return [
      periodLabel,
      cc,
      r.label,
      String(r.invoiceCount),
      formatCsvAmount(r.taxable, cc),
      formatCsvAmount(r.tax, cc),
    ];
  });
  return buildCsvDocument(TAX_RATE_BREAKDOWN_CSV_HEADERS, rows);
}

export function buildInvoicesCsvFilename(
  now: Date = new Date(),
  format: CsvExportFormat = 'standard'
): string {
  const slug =
    format === 'qbo'
      ? 'egretbill-qbo'
      : format === 'xero'
        ? 'egretbill-xero'
        : 'egretbill-ledger';
  return `${slug}-${toLocalISODate(now)}.csv`;
}

/**
 * Triggers a client-side download of the serialized invoice CSV ledger.
 */
export function downloadInvoicesCsv(
  invoices: readonly Invoice[],
  businessProfile?: Pick<BusinessProfile, 'defaultCurrency' | 'defaultCurrencySymbol'>,
  options?: { filename?: string; now?: Date; format?: CsvExportFormat }
): { filename: string; rowCount: number; format: CsvExportFormat } {
  const format = options?.format ?? 'standard';
  const csv = serializeInvoicesCsvByFormat(invoices, format, businessProfile);
  const filename = options?.filename ?? buildInvoicesCsvFilename(options?.now, format);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);

  return { filename, rowCount: invoices.length, format };
}

export const EXPENSES_CSV_HEADERS = [
  'Date',
  'Vendor',
  'Category',
  'Description',
  'Currency',
  'Amount',
  'Tax Paid',
  'Billable',
  'Client',
  'Rebilled Invoice',
  'Receipt File',
  'Contractor (1099-NEC)',
  'Tax-Deductible',
  'Deductible Amount',
] as const;

export const EXPENSES_BY_CATEGORY_CSV_HEADERS = [
  'Currency',
  'Category',
  'Count',
  'Total',
  'Tax Paid',
] as const;

export type CsvExpenseDeductibility = 'yes' | '50_meals' | 'no';

export interface ExpenseCsvRow {
  expenseDate: string;
  vendor: string;
  category: string;
  description?: string;
  currencyCode: string;
  amount: number;
  tax: number;
  isBillable: boolean;
  clientName?: string | null;
  rebilledInvoiceNumber?: string | null;
  receiptFileName?: string | null;
  isContractorPayment?: boolean;
  deductibility?: CsvExpenseDeductibility;
  deductibleAmount?: number;
}

function formatDeductibilityCsvLabel(deductibility?: CsvExpenseDeductibility): string {
  if (deductibility === 'no') return 'No';
  if (deductibility === '50_meals') return '50% Meals';
  return 'Yes';
}

function resolveDeductibleCsvAmount(row: ExpenseCsvRow): number {
  if (typeof row.deductibleAmount === 'number' && Number.isFinite(row.deductibleAmount)) {
    return Math.max(0, row.deductibleAmount);
  }
  const safeAmt = nonNegativeNumber(row.amount);
  if (row.deductibility === 'no') return 0;
  if (row.deductibility === '50_meals') return safeAmt * 0.5;
  return safeAmt;
}

export function serializeExpensesToCsv(expenses: readonly ExpenseCsvRow[]): string {
  const rows = expenses.map((e) => {
    const cc = (e.currencyCode || 'USD').trim().toUpperCase();
    return [
      e.expenseDate,
      e.vendor,
      e.category,
      e.description || '',
      cc,
      formatCsvAmount(e.amount, cc),
      formatCsvAmount(e.tax, cc),
      e.isBillable ? 'Yes' : 'No',
      e.clientName || '',
      e.rebilledInvoiceNumber || '',
      e.receiptFileName || '',
      e.isContractorPayment ? 'Yes' : 'No',
      formatDeductibilityCsvLabel(e.deductibility),
      formatCsvAmount(resolveDeductibleCsvAmount(e), cc),
    ];
  });
  return buildCsvDocument(EXPENSES_CSV_HEADERS, rows);
}

export function serializeExpensesByCategoryToCsv(expenses: readonly ExpenseCsvRow[]): string {
  const buckets = new Map<
    string,
    { currencyCode: string; category: string; count: number; total: number; tax: number }
  >();
  for (const e of expenses) {
    const cc = (e.currencyCode || 'USD').trim().toUpperCase();
    const cat = e.category || 'Other';
    const key = `${cc}::${cat}`;
    const b = buckets.get(key) ?? { currencyCode: cc, category: cat, count: 0, total: 0, tax: 0 };
    b.count += 1;
    b.total += e.amount;
    b.tax += e.tax;
    buckets.set(key, b);
  }
  const sorted = Array.from(buckets.values()).sort(
    (a, b) => a.currencyCode.localeCompare(b.currencyCode) || a.category.localeCompare(b.category)
  );
  const rows = sorted.map((b) => [
    b.currencyCode,
    b.category,
    String(b.count),
    formatCsvAmount(b.total, b.currencyCode),
    formatCsvAmount(b.tax, b.currencyCode),
  ]);
  return buildCsvDocument(EXPENSES_BY_CATEGORY_CSV_HEADERS, rows);
}
