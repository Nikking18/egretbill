import { calculateInvoiceTotals } from '../calculations';
import {
  getLLMExtractionProvider,
  type ExtractedInvoiceDraft,
} from '../adapters/llmExtractionProvider';
import { parseSmartPasteText } from '../smartPasteParser';
import { CURRENCIES, type LineItem } from '../types';
import { ApiError } from './http';
import { toMinorUnits } from './money';
import { CONTROL_CHARS_RE, SINGLE_EMAIL_RE } from './schemas';

const VALID_CURRENCY_CODES = new Set(CURRENCIES.map((c) => c.code.toUpperCase()));

function resolveValidCurrencyCode(
  preferred?: string | null,
  fallback?: string | null
): string {
  const pref = (preferred || '').trim().toUpperCase();
  if (VALID_CURRENCY_CODES.has(pref)) return pref;
  const fb = (fallback || '').trim().toUpperCase();
  if (VALID_CURRENCY_CODES.has(fb)) return fb;
  return 'USD';
}

export interface DeterministicDraftPreview {
  extractionMode: 'llm' | 'deterministic_fallback';
  modelName: string;
  currencyCode: string;
  taxRatePercent: number;
  lineItems: LineItem[];
  subtotalMu: number;
  taxableSubtotalMu: number;
  taxTotalMu: number;
  grandTotalMu: number;
  statedTotalMu: number | null;
  statedVsComputedMismatch: boolean;
  confidenceBps: number;
  extracted: ExtractedInvoiceDraft;
}

function parseStatedTotalToMu(
  raw: string | number | null | undefined,
  currencyCode: string
): { statedTotalMu: number | null; invalidOrNegative: boolean } {
  if (raw === null || raw === undefined) {
    return { statedTotalMu: null, invalidOrNegative: false };
  }
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else {
    const cleaned = String(raw).replace(/[^0-9.,-]/g, '').trim();
    if (!cleaned) return { statedTotalMu: null, invalidOrNegative: false };
    // Handle US/UK ("1,234.56") and European ("1.234,56" or "1234,56") decimal marks
    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    let normalized: string;
    if (lastComma > -1 && lastDot > -1) {
      normalized =
        lastComma > lastDot
          ? cleaned.replaceAll('.', '').replace(',', '.')
          : cleaned.replaceAll(',', '');
    } else if (/^-?\d+,\d{1,2}$/.test(cleaned)) {
      normalized = cleaned.replace(',', '.');
    } else {
      normalized = cleaned.replaceAll(',', '');
    }
    num = Number(normalized);
  }
  if (!Number.isFinite(num) || num < 0) {
    return { statedTotalMu: null, invalidOrNegative: true };
  }
  try {
    return { statedTotalMu: toMinorUnits(num, currencyCode), invalidOrNegative: false };
  } catch {
    return { statedTotalMu: null, invalidOrNegative: true };
  }
}

/**
 * Computes deterministic integer minor-unit totals for an extracted draft and flags
 * any mismatch between the source text's `statedTotalRaw` and EgretBill's exact math.
 */
export function buildDeterministicPreview(
  extracted: ExtractedInvoiceDraft,
  opts: {
    extractionMode: 'llm' | 'deterministic_fallback';
    modelName: string;
    fallbackCurrency?: string;
    fallbackTaxRate?: number;
  }
): DeterministicDraftPreview {
  const currencyCode = resolveValidCurrencyCode(
    extracted.currencyCode,
    opts.fallbackCurrency
  );
  const taxRatePercent =
    typeof extracted.taxRatePercent === 'number' && Number.isFinite(extracted.taxRatePercent)
      ? Math.min(100, Math.max(0, extracted.taxRatePercent))
      : opts.fallbackTaxRate ?? 0;

  const lineItems: LineItem[] = extracted.lineItems.map((item, idx) => ({
    id: `draft_${idx + 1}`,
    description: item.description,
    quantity: item.quantity,
    unitType: item.unitType || 'item',
    unitPrice: item.unitPrice,
    discount: 0,
    taxable: item.taxable !== false,
  }));

  const totals = calculateInvoiceTotals(
    lineItems,
    'flat',
    0,
    taxRatePercent,
    0,
    0,
    'Draft',
    currencyCode
  );

  let subtotalMu: number;
  let taxableSubtotalMu: number;
  let taxTotalMu: number;
  let grandTotalMu: number;
  try {
    subtotalMu = toMinorUnits(totals.subtotal, currencyCode);
    taxableSubtotalMu = toMinorUnits(totals.taxableSubtotal, currencyCode);
    taxTotalMu = toMinorUnits(totals.taxTotal, currencyCode);
    grandTotalMu = toMinorUnits(totals.grandTotal, currencyCode);
  } catch {
    throw new ApiError(400, 'validation_error', 'Monetary amount out of safe bounds.');
  }

  const { statedTotalMu, invalidOrNegative } = parseStatedTotalToMu(
    extracted.statedTotalRaw,
    currencyCode
  );
  const statedVsComputedMismatch =
    invalidOrNegative ||
    (statedTotalMu !== null && Math.abs(statedTotalMu - grandTotalMu) > 1);

  // Never allow deterministic fallback drafts to exceed Co-Pilot confidence threshold
  const confidenceBps =
    opts.extractionMode === 'llm'
      ? extracted.overallConfidenceBps
      : Math.min(4900, extracted.overallConfidenceBps);

  return {
    extractionMode: opts.extractionMode,
    modelName: opts.modelName,
    currencyCode,
    taxRatePercent,
    lineItems,
    subtotalMu,
    taxableSubtotalMu,
    taxTotalMu,
    grandTotalMu,
    statedTotalMu,
    statedVsComputedMismatch,
    confidenceBps,
    extracted,
  };
}

/**
 * Extracts structured draft fields from untrusted email/paste/change-order text using
 * `LLMExtractionProvider` (default Cloudflare Workers AI `@cf/google/gemma-4-26b-a4b-it`),
 * falling back to deterministic Smart Paste ONLY when `allowDeterministicFallback` is true
 * (and always capping confidence so fallback drafts require 1-tap human approval).
 */
export async function extractAndComputeDraft(input: {
  rawText: string;
  subject?: string;
  fromAddress?: string;
  isChangeOrder?: boolean;
  fallbackCurrency?: string;
  fallbackTaxRate?: number;
  allowDeterministicFallback?: boolean;
}): Promise<DeterministicDraftPreview> {
  const llm = getLLMExtractionProvider();
  if (llm.isConfigured()) {
    const extracted = await llm.extractInvoiceDraft({
      text: input.rawText,
      subject: input.subject,
      fromAddress: input.fromAddress,
      isChangeOrder: input.isChangeOrder,
    });
    return buildDeterministicPreview(extracted, {
      extractionMode: 'llm',
      modelName: llm.modelName,
      fallbackCurrency: input.fallbackCurrency,
      fallbackTaxRate: input.fallbackTaxRate,
    });
  }

  if (!input.allowDeterministicFallback) {
    // Fail closed with 503 via provider call
    await llm.extractInvoiceDraft({ text: input.rawText });
  }

  const parsed = parseSmartPasteText(input.rawText);
  const statedMatch =
    /\btotal\s*[:=]?\s*(?:CA\$|AU\$|NZ\$|C\$|A\$|JP¥|USD|CAD|AUD|NZD|GBP|EUR|INR|JPY|[$£€₹¥])?\s*([0-9]+(?:[.,][0-9]{3})*(?:[.,][0-9]{1,2})?|[0-9]+(?:[.,][0-9]{1,2})?)/i.exec(
      input.rawText
    );
  const rawEmail = parsed.clientEmail?.trim() ?? null;
  const safeClientEmail =
    rawEmail && !CONTROL_CHARS_RE.test(rawEmail) && SINGLE_EMAIL_RE.test(rawEmail)
      ? rawEmail
      : null;
  const fallbackExtracted: ExtractedInvoiceDraft = {
    clientName: parsed.clientName ?? null,
    clientEmail: safeClientEmail,
    clientCompany: null,
    poNumber: parsed.poNumber ?? null,
    currencyCode: resolveValidCurrencyCode(parsed.currencyCode, input.fallbackCurrency),
    dueDate: null,
    paymentTerms: parsed.paymentTerms ?? null,
    taxRatePercent: parsed.taxRate ?? input.fallbackTaxRate ?? null,
    notes: parsed.notes ?? null,
    statedTotalRaw: statedMatch ? statedMatch[1] : null,
    lineItems: parsed.lineItems.map((li) => ({
      description: li.description,
      quantity: li.quantity,
      unitType: li.unitType || 'item',
      unitPrice: li.unitPrice,
      taxable: true,
    })),
    fieldConfidenceBps: {},
    overallConfidenceBps: parsed.lineItems.length > 0 ? 4900 : 3000,
    isChangeOrder: Boolean(input.isChangeOrder),
  };

  return buildDeterministicPreview(fallbackExtracted, {
    extractionMode: 'deterministic_fallback',
    modelName: 'smart_paste_deterministic',
    fallbackCurrency: input.fallbackCurrency,
    fallbackTaxRate: input.fallbackTaxRate,
  });
}
