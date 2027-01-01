import { createHash } from 'node:crypto';
import { stripSensitiveTaxIds } from '../adapters/llmExtractionProvider';
import { currencyFactor, toMinorUnits } from './money';
import type { PaymentMethod } from './payments';

export const MAX_BANK_CSV_BYTES = 250_000;
export const MAX_BANK_CSV_ROWS = 500;

export interface ParsedDeposit {
  fingerprint: string;
  dateIso: string;
  amountMu: number;
  currencyCode: string;
  description: string;
  reference: string;
  method: PaymentMethod;
  payerHint: string | null;
  invoiceHints: string[];
}

export interface ParseBankCsvResult {
  deposits: ParsedDeposit[];
  skippedDebitRows: number;
  detectedHeaders: string[];
}

export interface OpenInvoiceCandidate {
  id: string;
  invoiceNumber: string;
  status: string;
  issueDate: string;
  dueDate: string | null;
  currencyCode: string;
  balanceDueMu: number;
  clientId: string | null;
  clientName: string;
  clientCompany: string;
  clientEmail: string;
}

export type MatchBucket =
  | 'exact'
  | 'split_or_partial'
  | 'unmatched'
  | 'already_applied';

export type MatchKind =
  | 'exact_invoice_number'
  | 'exact_client'
  | 'exact_unique_amount'
  | 'multi_invoice_split'
  | 'partial'
  | 'ambiguous'
  | 'none';

export interface SuggestedAllocation {
  invoiceId: string;
  invoiceNumber: string;
  amountMu: number;
  balanceDueMu: number;
  remainingAfterMu: number;
}

export interface MatchedDepositItem {
  deposit: ParsedDeposit;
  bucket: MatchBucket;
  matchKind: MatchKind;
  confidence: number;
  reason: string;
  allocations: SuggestedAllocation[];
  ambiguousCount?: number;
}

const GENERIC_CLIENT_TOKENS = new Set([
  'inc',
  'llc',
  'ltd',
  'corp',
  'corporation',
  'company',
  'the',
  'and',
  'for',
  'from',
  'payment',
  'invoice',
  'deposit',
  'transfer',
  'bank',
  'wire',
  'ach',
  'zelle',
  'interac',
  'etransfer',
  'paypal',
  'sepa',
  'check',
  'cheque',
  'client',
  'online',
  'direct',
]);

const KNOWN_CURRENCIES = new Set([
  'USD',
  'EUR',
  'GBP',
  'CAD',
  'AUD',
  'JPY',
  'INR',
  'CNY',
  'CHF',
  'SGD',
  'BRL',
  'MXN',
  'ZAR',
  'NZD',
  'AED',
  'SEK',
  'DKK',
  'NOK',
]);

function normalizeCurrency(raw: string | undefined, fallback = 'USD'): string {
  const cleaned = (raw || '').trim().toUpperCase();
  if (cleaned.length === 3 && /^[A-Z]{3}$/.test(cleaned)) {
    return cleaned;
  }
  const fb = fallback.trim().toUpperCase();
  return fb.length === 3 && /^[A-Z]{3}$/.test(fb) ? fb : 'USD';
}

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function parseCsvRows(rawCsv: string): string[][] {
  const text = rawCsv.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      if (text[i + 1] === '\n') i += 1;
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim().length > 0)) {
    rows.push(row);
  }
  return rows;
}

function parseSignedAmount(raw: string): number | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;

  let negative = false;
  if (/^\(.*\)$/.test(trimmed)) {
    negative = true;
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/-\s*$/.test(trimmed)) {
    negative = true;
    trimmed = trimmed.replace(/-\s*$/, '').trim();
  }
  if (trimmed.startsWith('-')) {
    negative = true;
    trimmed = trimmed.slice(1).trim();
  } else if (trimmed.startsWith('+')) {
    trimmed = trimmed.slice(1).trim();
  }

  const cleaned = trimmed.replace(/[^0-9.,]/g, '');
  if (!cleaned) return null;

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  let normalized: string;
  if (lastComma > -1 && lastDot > -1) {
    normalized =
      lastComma > lastDot
        ? cleaned.replaceAll('.', '').replace(',', '.')
        : cleaned.replaceAll(',', '');
  } else if (/^\d+,\d{1,2}$/.test(cleaned)) {
    normalized = cleaned.replace(',', '.');
  } else {
    normalized = cleaned.replaceAll(',', '');
  }

  const val = Number(normalized);
  if (!Number.isFinite(val)) return null;
  return negative ? -Math.abs(val) : val;
}

function parsePositiveAmountMu(raw: string, currencyCode: string): number | null {
  const signed = parseSignedAmount(raw);
  if (signed === null || signed <= 0) return null;
  const factor = currencyFactor(currencyCode);
  if (signed * factor > Number.MAX_SAFE_INTEGER) return null;
  const mu = toMinorUnits(signed, currencyCode);
  return mu > 0 ? mu : null;
}

function parseDateToIso(raw: string, fallbackIso: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallbackIso;

  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(trimmed);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    ) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return fallbackIso;
  }

  const slashMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(trimmed);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    const y = Number(slashMatch[3]);
    const month = a > 12 ? b : a;
    const day = a > 12 ? a : b;
    const dt = new Date(Date.UTC(y, month - 1, day));
    if (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return fallbackIso;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return new Date(parsedMs).toISOString().slice(0, 10);
  }
  return fallbackIso;
}

function detectPaymentMethod(text: string): PaymentMethod {
  const lower = text.toLowerCase();
  if (/\binterac\b|e-?transfer/.test(lower)) return 'interac';
  if (/\bzelle\b/.test(lower)) return 'zelle';
  if (/\bach\b|direct\s+deposit|nacha/.test(lower)) return 'ach';
  if (/\bsepa\b/.test(lower)) return 'sepa';
  if (/\bpaypal\b/.test(lower)) return 'paypal';
  if (/\bcheck\b|\bcheque\b|\bchk\b/.test(lower)) return 'check';
  if (/\bupi\b/.test(lower)) return 'upi';
  return 'bank_transfer';
}

function extractInvoiceHints(text: string): string[] {
  const hints = new Set<string>();
  const re = /\b((?:INV|INVOICE|BILL|EST|QUOTE|Q)[-#\s]?[A-Z0-9][A-Z0-9-]{0,24})\b/gi;
  for (const match of text.matchAll(re)) {
    const token = match[1].replace(/\s+/g, '-').toUpperCase();
    if (token.length >= 3) hints.add(token);
  }
  return Array.from(hints);
}

function computeFingerprint(
  dateIso: string,
  amountMu: number,
  currencyCode: string,
  description: string,
  occurrenceIndex: number
): string {
  const normalizedDesc = description.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256')
    .update(`${dateIso}|${amountMu}|${currencyCode}|${normalizedDesc}|${occurrenceIndex}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

const DATE_HEADERS = new Set([
  'date',
  'posted date',
  'transaction date',
  'trans date',
  'posting date',
  'value date',
  'completed date',
]);
const PRIMARY_DESC_HEADERS = new Set([
  'description',
  'description 1',
  'memo',
  'details',
  'name',
  'payee',
  'counterparty',
  'narrative',
  'merchant',
]);
const SECONDARY_DESC_HEADERS = new Set([
  'description 2',
  'memo',
  'details',
  'notes',
  'payee',
  'counterparty',
]);
const AMOUNT_HEADERS = new Set(['amount', 'net amount', 'transaction amount']);
const CREDIT_HEADERS = new Set([
  'credit',
  'credits',
  'deposit',
  'deposits',
  'money in',
  'inflow',
  'credit amount',
  'cad$',
]);
const DEBIT_HEADERS = new Set([
  'debit',
  'debits',
  'withdrawal',
  'withdrawals',
  'money out',
  'outflow',
  'debit amount',
]);
const CURRENCY_HEADERS = new Set(['currency', 'currency code', 'ccy']);
const REF_HEADERS = new Set([
  'reference',
  'ref',
  'check #',
  'check number',
  'cheque #',
  'transaction id',
  'trans id',
]);

export function parseBankDepositsCsv(
  csvText: string,
  defaultCurrency = 'USD'
): ParseBankCsvResult {
  const fallbackCurrency = normalizeCurrency(defaultCurrency);
  const safeText = csvText.slice(0, MAX_BANK_CSV_BYTES);
  const rows = parseCsvRows(safeText);
  if (rows.length === 0) {
    return { deposits: [], skippedDebitRows: 0, detectedHeaders: [] };
  }

  let headerIdx = -1;
  let dateCol = -1;
  let descPrimaryCol = -1;
  let descSecondaryCol = -1;
  let amountCol = -1;
  let creditCol = -1;
  let debitCol = -1;
  let currencyCol = -1;
  let refCol = -1;

  const scanLimit = Math.min(6, rows.length);
  for (let i = 0; i < scanLimit; i += 1) {
    const normalized = rows[i].map(normalizeHeader);
    const dCol = normalized.findIndex((h) => DATE_HEADERS.has(h));
    const aCol = normalized.findIndex((h) => AMOUNT_HEADERS.has(h));
    const cCol = normalized.findIndex((h) => CREDIT_HEADERS.has(h));
    if (dCol >= 0 && (aCol >= 0 || cCol >= 0)) {
      headerIdx = i;
      dateCol = dCol;
      amountCol = aCol;
      creditCol = cCol;
      debitCol = normalized.findIndex((h) => DEBIT_HEADERS.has(h));
      descPrimaryCol = normalized.findIndex((h) => PRIMARY_DESC_HEADERS.has(h));
      descSecondaryCol = normalized.findIndex(
        (h, idx) => idx !== descPrimaryCol && SECONDARY_DESC_HEADERS.has(h)
      );
      currencyCol = normalized.findIndex((h) => CURRENCY_HEADERS.has(h));
      refCol = normalized.findIndex((h) => REF_HEADERS.has(h));
      break;
    }
  }

  if (headerIdx < 0) {
    return { deposits: [], skippedDebitRows: 0, detectedHeaders: [] };
  }

  const detectedHeaders = rows[headerIdx].map((h) => h.replace(/^\uFEFF/, '').trim());
  const todayIso = new Date().toISOString().slice(0, 10);
  const occurrenceCounts = new Map<string, number>();
  const deposits: ParsedDeposit[] = [];
  let skippedDebitRows = 0;

  const dataRows = rows.slice(headerIdx + 1, headerIdx + 1 + MAX_BANK_CSV_ROWS);
  for (const row of dataRows) {
    const rowCurrency =
      currencyCol >= 0
        ? normalizeCurrency(row[currencyCol], fallbackCurrency)
        : fallbackCurrency;

    let amountMu: number | null = null;
    if (creditCol >= 0) {
      const creditRaw = row[creditCol] ?? '';
      const debitRaw = debitCol >= 0 ? (row[debitCol] ?? '') : '';
      const debitSigned = parseSignedAmount(debitRaw);
      if (debitSigned !== null && Math.abs(debitSigned) > 0 && !creditRaw.trim()) {
        skippedDebitRows += 1;
        continue;
      }
      const creditMu = parsePositiveAmountMu(creditRaw, rowCurrency);
      if (creditMu === null) {
        if (debitSigned !== null && Math.abs(debitSigned) > 0) {
          skippedDebitRows += 1;
        }
        continue;
      }
      amountMu = creditMu;
    } else if (amountCol >= 0) {
      const signed = parseSignedAmount(row[amountCol] ?? '');
      if (signed === null || signed <= 0) {
        if (signed !== null && signed < 0) skippedDebitRows += 1;
        continue;
      }
      amountMu = parsePositiveAmountMu(row[amountCol] ?? '', rowCurrency);
      if (amountMu === null) continue;
    }

    if (amountMu === null) continue;

    const dateIso = parseDateToIso(row[dateCol] ?? '', todayIso);
    const primaryDesc = descPrimaryCol >= 0 ? (row[descPrimaryCol] ?? '').trim() : '';
    const secondaryDesc = descSecondaryCol >= 0 ? (row[descSecondaryCol] ?? '').trim() : '';
    const descParts = [primaryDesc];
    if (secondaryDesc && secondaryDesc.toLowerCase() !== primaryDesc.toLowerCase()) {
      descParts.push(secondaryDesc);
    }
    const description = descParts.filter(Boolean).join(' · ') || 'Inbound bank deposit';
    const reference = refCol >= 0 ? (row[refCol] ?? '').trim().slice(0, 120) : '';
    const searchText = `${description} ${reference}`;

    const baseKey = `${dateIso}|${amountMu}|${rowCurrency}|${description.toLowerCase().replace(/\s+/g, ' ')}`;
    const occ = occurrenceCounts.get(baseKey) ?? 0;
    occurrenceCounts.set(baseKey, occ + 1);

    deposits.push({
      fingerprint: computeFingerprint(dateIso, amountMu, rowCurrency, description, occ),
      dateIso,
      amountMu,
      currencyCode: rowCurrency,
      description,
      reference,
      method: detectPaymentMethod(searchText),
      payerHint: primaryDesc || null,
      invoiceHints: extractInvoiceHints(searchText),
    });
  }

  return { deposits, skippedDebitRows, detectedHeaders };
}

function extractAmountAndCurrencyFromText(
  block: string,
  fallbackCurrency: string
): { amountMu: number; currencyCode: string } | null {
  const isoPrefix = /\b([A-Z]{3})\s*[$€£¥₹]?\s*([0-9][0-9.,]*)\b/i.exec(block);
  if (isoPrefix && KNOWN_CURRENCIES.has(isoPrefix[1].toUpperCase())) {
    const cc = isoPrefix[1].toUpperCase();
    const mu = parsePositiveAmountMu(isoPrefix[2], cc);
    if (mu !== null) return { amountMu: mu, currencyCode: cc };
  }

  const symPrefix = /([$€£¥₹])\s*([0-9][0-9.,]*)(?:\s*([A-Z]{3})\b)?/i.exec(block);
  if (symPrefix) {
    const sym = symPrefix[1];
    const trailingIso = symPrefix[3]?.toUpperCase();
    const cc =
      trailingIso && KNOWN_CURRENCIES.has(trailingIso)
        ? trailingIso
        : sym === '£'
          ? 'GBP'
          : sym === '€'
            ? 'EUR'
            : sym === '¥'
              ? 'JPY'
              : sym === '₹'
                ? 'INR'
                : fallbackCurrency;
    const mu = parsePositiveAmountMu(symPrefix[2], cc);
    if (mu !== null) return { amountMu: mu, currencyCode: cc };
  }

  const isoSuffix = /\b([0-9][0-9.,]*)\s*([A-Z]{3})\b/i.exec(block);
  if (isoSuffix && KNOWN_CURRENCIES.has(isoSuffix[2].toUpperCase())) {
    const cc = isoSuffix[2].toUpperCase();
    const mu = parsePositiveAmountMu(isoSuffix[1], cc);
    if (mu !== null) return { amountMu: mu, currencyCode: cc };
  }

  return null;
}

export function parseDepositEmailAlert(
  rawText: string,
  defaultCurrency = 'USD'
): { deposits: ParsedDeposit[] } {
  const fallbackCurrency = normalizeCurrency(defaultCurrency);
  const sanitized = stripSensitiveTaxIds(rawText.slice(0, MAX_BANK_CSV_BYTES));
  const blocks = sanitized
    .split(/\r?\n\s*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  const todayIso = new Date().toISOString().slice(0, 10);
  const occurrenceCounts = new Map<string, number>();
  const deposits: ParsedDeposit[] = [];

  for (const block of blocks) {
    const parsedMoney = extractAmountAndCurrencyFromText(block, fallbackCurrency);
    if (!parsedMoney) continue;

    const dateIsoMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(block);
    const dateSlashMatch = /\b(\d{1,2}\/\d{1,2}\/\d{4})\b/.exec(block);
    const dateWordMatch =
      /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b/i.exec(
        block
      );
    const dateIso = parseDateToIso(
      dateIsoMatch?.[1] || dateSlashMatch?.[1] || dateWordMatch?.[1] || '',
      todayIso
    );

    const payerMatch = /(?:from|sent by|by|sender|payer)\s*[:\-]?\s*([^\n,;]{2,80})/i.exec(block);
    const payerHint = payerMatch
      ? payerMatch[1]
          .replace(/\s+(?:on|for|ref(?:erence)?|via)\b.*$/i, '')
          .trim()
      : null;

    const refMatch =
      /(?:ref(?:erence)?|confirmation(?:\s*#|\s*number)?|tx(?:n)?\s*id)\s*[:#]?\s*([A-Z0-9-]{4,40})/i.exec(
        block
      );
    const reference = refMatch ? refMatch[1].trim() : '';

    const description = block.replace(/\s+/g, ' ').trim().slice(0, 240);
    const baseKey = `${dateIso}|${parsedMoney.amountMu}|${parsedMoney.currencyCode}|${description.toLowerCase()}`;
    const occ = occurrenceCounts.get(baseKey) ?? 0;
    occurrenceCounts.set(baseKey, occ + 1);

    deposits.push({
      fingerprint: computeFingerprint(
        dateIso,
        parsedMoney.amountMu,
        parsedMoney.currencyCode,
        description,
        occ
      ),
      dateIso,
      amountMu: parsedMoney.amountMu,
      currencyCode: parsedMoney.currencyCode,
      description,
      reference,
      method: detectPaymentMethod(block),
      payerHint: payerHint || null,
      invoiceHints: extractInvoiceHints(block),
    });
  }

  return { deposits };
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasInvoiceNumberHit(textUpper: string, invoiceNumber: string): boolean {
  const num = invoiceNumber.trim().toUpperCase();
  if (num.length < 3) return false;
  const re = new RegExp(`(?:^|[^A-Z0-9])${escapeRegExp(num)}(?:$|[^A-Z0-9])`);
  return re.test(textUpper);
}

function hasClientHit(textLower: string, inv: OpenInvoiceCandidate): boolean {
  const email = inv.clientEmail.trim().toLowerCase();
  if (email && email.includes('@') && textLower.includes(email)) return true;

  const candidates = [inv.clientCompany, inv.clientName]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 3);

  for (const name of candidates) {
    if (textLower.includes(name)) return true;
    const tokens = name
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && !GENERIC_CLIENT_TOKENS.has(t));
    if (tokens.some((tok) => new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(textLower))) {
      return true;
    }
  }
  return false;
}

function isIssuedStatus(status: string): boolean {
  return status !== 'Draft';
}

function comparePreferredInvoice(a: OpenInvoiceCandidate, b: OpenInvoiceCandidate): number {
  const aIssued = isIssuedStatus(a.status) ? 1 : 0;
  const bIssued = isIssuedStatus(b.status) ? 1 : 0;
  if (aIssued !== bIssued) return bIssued - aIssued;
  return a.issueDate.localeCompare(b.issueDate);
}

function isDepositDateReasonable(depositIso: string, issueIso: string): boolean {
  const depMs = Date.parse(`${depositIso}T00:00:00.000Z`);
  const issMs = Date.parse(`${issueIso}T00:00:00.000Z`);
  if (!Number.isFinite(depMs) || !Number.isFinite(issMs)) return true;
  return depMs >= issMs - 14 * 86_400_000;
}

function findExactSubset(
  invoices: OpenInvoiceCandidate[],
  targetMu: number,
  maxItems = 5
): OpenInvoiceCandidate[] | null {
  const limited = invoices.slice(0, 12);
  let found: OpenInvoiceCandidate[] | null = null;

  const dfs = (startIdx: number, remaining: number, picked: OpenInvoiceCandidate[]) => {
    if (found) return;
    if (picked.length >= 2 && remaining === 0) {
      found = [...picked];
      return;
    }
    if (picked.length >= maxItems || remaining <= 0) return;

    for (let i = startIdx; i < limited.length; i += 1) {
      const inv = limited[i];
      if (inv.balanceDueMu <= 0 || inv.balanceDueMu > remaining) continue;
      picked.push(inv);
      dfs(i + 1, remaining - inv.balanceDueMu, picked);
      picked.pop();
      if (found) return;
    }
  };

  dfs(0, targetMu, []);
  return found;
}

function toAllocation(inv: OpenInvoiceCandidate, amountMu: number): SuggestedAllocation {
  return {
    invoiceId: inv.id,
    invoiceNumber: inv.invoiceNumber,
    amountMu,
    balanceDueMu: inv.balanceDueMu,
    remainingAfterMu: Math.max(0, inv.balanceDueMu - amountMu),
  };
}

export function matchDepositsToOpenInvoices(
  deposits: readonly ParsedDeposit[],
  openInvoices: readonly OpenInvoiceCandidate[],
  appliedFingerprints: ReadonlySet<string>
): MatchedDepositItem[] {
  const results: Array<MatchedDepositItem | null> = new Array(deposits.length).fill(null);
  const claimedExactInvoiceIds = new Set<string>();

  const pendingIndices: number[] = [];
  for (let i = 0; i < deposits.length; i += 1) {
    const dep = deposits[i];
    if (appliedFingerprints.has(dep.fingerprint)) {
      results[i] = {
        deposit: dep,
        bucket: 'already_applied',
        matchKind: 'none',
        confidence: 100,
        reason: 'Already recorded in this workspace.',
        allocations: [],
      };
    } else {
      pendingIndices.push(i);
    }
  }

  // Pass 1: exact matches (invoice # -> client hit -> unique amount)
  const scoreExact = (dep: ParsedDeposit): { rank: number; inv?: OpenInvoiceCandidate; confidence?: number; kind?: MatchKind; reason?: string; ambiguousCount?: number } => {
    const sameCurrency = openInvoices.filter(
      (inv) =>
        inv.currencyCode.toUpperCase() === dep.currencyCode.toUpperCase() &&
        inv.balanceDueMu === dep.amountMu &&
        !claimedExactInvoiceIds.has(inv.id)
    );
    if (sameCurrency.length === 0) return { rank: 99 };

    const textUpper = `${dep.description} ${dep.reference}`.toUpperCase();
    const textLower = `${dep.description} ${dep.reference} ${dep.payerHint ?? ''}`.toLowerCase();

    const byNum = sameCurrency
      .filter((inv) => hasInvoiceNumberHit(textUpper, inv.invoiceNumber))
      .sort(comparePreferredInvoice);
    if (byNum.length === 1) {
      return {
        rank: 1,
        inv: byNum[0],
        confidence: 99,
        kind: 'exact_invoice_number',
        reason: `Exact amount + invoice # ${byNum[0].invoiceNumber} found`,
      };
    }
    if (byNum.length > 1) {
      return { rank: 50, inv: byNum[0], ambiguousCount: byNum.length };
    }

    const byClient = sameCurrency
      .filter((inv) => hasClientHit(textLower, inv))
      .sort(comparePreferredInvoice);
    if (byClient.length === 1) {
      return {
        rank: 2,
        inv: byClient[0],
        confidence: 95,
        kind: 'exact_client',
        reason: `Exact amount + client "${byClient[0].clientName || byClient[0].clientCompany}" matched`,
      };
    }
    if (byClient.length > 1) {
      return { rank: 50, inv: byClient[0], ambiguousCount: byClient.length };
    }

    if (sameCurrency.length === 1 && isDepositDateReasonable(dep.dateIso, sameCurrency[0].issueDate)) {
      return {
        rank: 3,
        inv: sameCurrency[0],
        confidence: 88,
        kind: 'exact_unique_amount',
        reason: `Only open ${dep.currencyCode} invoice with this exact balance`,
      };
    }

    if (sameCurrency.length > 1) {
      const sorted = [...sameCurrency].sort(comparePreferredInvoice);
      return { rank: 50, inv: sorted[0], ambiguousCount: sorted.length };
    }

    return { rank: 99 };
  };

  const ranked = pendingIndices
    .map((idx) => ({ idx, eval: scoreExact(deposits[idx]) }))
    .sort((a, b) => a.eval.rank - b.eval.rank || a.idx - b.idx);

  for (const item of ranked) {
    if (item.eval.rank <= 3 && item.eval.inv && !claimedExactInvoiceIds.has(item.eval.inv.id)) {
      // Re-verify uniqueness in case a prior claim resolved an exact tie? Keep safe: only claim if still free
      claimedExactInvoiceIds.add(item.eval.inv.id);
      results[item.idx] = {
        deposit: deposits[item.idx],
        bucket: 'exact',
        matchKind: item.eval.kind!,
        confidence: item.eval.confidence!,
        reason: item.eval.reason!,
        allocations: [toAllocation(item.eval.inv, deposits[item.idx].amountMu)],
      };
    }
  }

  // Pass 2: split_or_partial (ambiguous exact, multi-invoice split, partial) and unmatched
  const originalBalanceById = new Map<string, number>();
  const remainingByInvoiceId = new Map<string, number>();
  for (const inv of openInvoices) {
    const orig = Math.max(0, inv.balanceDueMu);
    originalBalanceById.set(inv.id, orig);
    remainingByInvoiceId.set(inv.id, claimedExactInvoiceIds.has(inv.id) ? 0 : orig);
  }

  for (const idx of pendingIndices) {
    if (results[idx]) continue;
    const dep = deposits[idx];
    const sameCurrency = openInvoices
      .filter((inv) => {
        const rem = remainingByInvoiceId.get(inv.id) ?? 0;
        return (
          inv.currencyCode.toUpperCase() === dep.currencyCode.toUpperCase() &&
          rem > 0 &&
          !claimedExactInvoiceIds.has(inv.id)
        );
      })
      .map((inv) => ({
        ...inv,
        balanceDueMu: remainingByInvoiceId.get(inv.id) ?? inv.balanceDueMu,
      }))
      .sort(comparePreferredInvoice);

    const textUpper = `${dep.description} ${dep.reference}`.toUpperCase();
    const textLower = `${dep.description} ${dep.reference} ${dep.payerHint ?? ''}`.toLowerCase();

    const exactPool = sameCurrency.filter((inv) => inv.balanceDueMu === dep.amountMu);
    if (exactPool.length >= 2) {
      results[idx] = {
        deposit: dep,
        bucket: 'split_or_partial',
        matchKind: 'ambiguous',
        confidence: 65,
        reason: `${exactPool.length} open invoices share this exact ${dep.currencyCode} balance — review before confirming.`,
        allocations: [toAllocation(exactPool[0], dep.amountMu)],
        ambiguousCount: exactPool.length,
      };
      continue;
    }

    // Group open invoices by client for bounded subset-sum split matching (2..5 invoices)
    const groups = new Map<string, { score: number; invoices: OpenInvoiceCandidate[] }>();
    for (const inv of sameCurrency) {
      const key = inv.clientId
        ? `id:${inv.clientId}`
        : `name:${(inv.clientCompany || inv.clientName || inv.invoiceNumber).trim().toLowerCase()}`;
      const existing = groups.get(key) ?? { score: 0, invoices: [] };
      existing.invoices.push(inv);
      if (hasInvoiceNumberHit(textUpper, inv.invoiceNumber)) existing.score = Math.max(existing.score, 2);
      else if (hasClientHit(textLower, inv)) existing.score = Math.max(existing.score, 1);
      groups.set(key, existing);
    }

    const sortedGroups = Array.from(groups.values())
      .filter((g) => g.invoices.length >= 2)
      .sort((a, b) => b.score - a.score);

    let splitMatch: OpenInvoiceCandidate[] | null = null;
    let splitScore = 0;
    for (const group of sortedGroups) {
      const candidate = findExactSubset(group.invoices, dep.amountMu, 5);
      if (candidate) {
        splitMatch = candidate;
        splitScore = group.score;
        break;
      }
    }

    if (splitMatch) {
      for (const inv of splitMatch) {
        remainingByInvoiceId.set(inv.id, 0);
      }
      const nums = splitMatch.map((i) => i.invoiceNumber).join(' + ');
      results[idx] = {
        deposit: dep,
        bucket: 'split_or_partial',
        matchKind: 'multi_invoice_split',
        confidence: splitScore > 0 ? 90 : 75,
        reason: `Lump-sum deposit equals ${nums}`,
        allocations: splitMatch.map((inv) => toAllocation(inv, inv.balanceDueMu)),
      };
      continue;
    }

    // Partial payment match when invoice # or client name hits and amount <= remaining balance
    const canPartiallyApply = (inv: OpenInvoiceCandidate) => {
      const orig = originalBalanceById.get(inv.id) ?? inv.balanceDueMu;
      return dep.amountMu < inv.balanceDueMu || (inv.balanceDueMu < orig && dep.amountMu <= inv.balanceDueMu);
    };
    const partialByNum = sameCurrency.filter(
      (inv) => canPartiallyApply(inv) && hasInvoiceNumberHit(textUpper, inv.invoiceNumber)
    );
    const partialByClient = sameCurrency.filter(
      (inv) => canPartiallyApply(inv) && hasClientHit(textLower, inv)
    );
    const partialPick = partialByNum[0] ?? (partialByClient.length === 1 ? partialByClient[0] : null);
    if (partialPick) {
      remainingByInvoiceId.set(
        partialPick.id,
        Math.max(0, partialPick.balanceDueMu - dep.amountMu)
      );
      results[idx] = {
        deposit: dep,
        bucket: 'split_or_partial',
        matchKind: 'partial',
        confidence: partialByNum.length > 0 ? 85 : 72,
        reason: `Partial payment toward ${partialPick.invoiceNumber}`,
        allocations: [toAllocation(partialPick, dep.amountMu)],
      };
      continue;
    }

    results[idx] = {
      deposit: dep,
      bucket: 'unmatched',
      matchKind: 'none',
      confidence: 0,
      reason: 'No confident match found — choose an open invoice manually or ignore.',
      allocations: [],
    };
  }

  return results.filter((r): r is MatchedDepositItem => r !== null);
}
