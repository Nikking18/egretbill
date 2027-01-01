import { ALL_TEMPLATE_STYLES, CURRENCIES, type PdfTemplateStyle, type UnitType } from './types';

export interface SmartPasteLineItem {
  description: string;
  quantity: number;
  unitType: UnitType;
  unitPrice: number;
}

export interface SmartPasteResult {
  fromName?: string;
  templateStyle?: PdfTemplateStyle;
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  clientAddress?: string;
  poNumber?: string;
  currencyCode?: string;
  taxRate?: number;
  secondaryTaxRate?: number;
  secondaryTaxLabel?: string;
  paymentTerms?: string;
  lineItems: SmartPasteLineItem[];
  notes?: string;
  source?: string;
  matchedFieldCount: number;
}

const VALID_CURRENCY_CODES = new Set(CURRENCIES.map((c) => c.code));
const VALID_TEMPLATES = new Set<PdfTemplateStyle>(ALL_TEMPLATE_STYLES);
const VALID_UNIT_TYPES: ReadonlySet<UnitType> = new Set([
  'hour',
  'item',
  'service',
  'day',
  'flat',
  'sq ft',
  'mile',
  'custom',
]);

const STRICT_SINGLE_EMAIL_RE =
  /^[^\s@,;<>"'\\()]+@(?:[^\s@,;<>"'\\().]+\.)+[^\s@,;<>"'\\().]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
}

function clampText(raw: string | undefined | null, maxLen: number): string | undefined {
  if (!raw) return undefined;
  const cleaned = stripControlChars(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function clampMultiline(raw: string | undefined | null, maxLen: number): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxLen);
}

function parseNumberSafe(raw: string | undefined | null): number | undefined {
  if (!raw) return undefined;
  const compact = raw.trim().replace(/[\s\u00A0\u202F]+/g, '');
  if (!compact) return undefined;
  const lastComma = compact.lastIndexOf(',');
  const lastDot = compact.lastIndexOf('.');
  let normalized: string;
  if (lastComma > -1 && lastDot > -1) {
    normalized =
      lastComma > lastDot
        ? compact.replaceAll('.', '').replace(',', '.')
        : compact.replaceAll(',', '');
  } else if (/^-?\d+,\d{1,2}$/.test(compact)) {
    normalized = compact.replace(',', '.');
  } else {
    normalized = compact.replaceAll(',', '');
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : undefined;
}

function mapUnitWord(word: string | undefined): UnitType {
  const w = (word || '').toLowerCase();
  if (/^(hr|hrs|hour|hours)$/.test(w)) return 'hour';
  if (/^(day|days)$/.test(w)) return 'day';
  if (/^(sqft|sq\.?\s*ft|square\s*feet?)$/.test(w)) return 'sq ft';
  if (/^(mile|miles|mi)$/.test(w)) return 'mile';
  if (/^(flat|fixed|project|lump)$/.test(w)) return 'flat';
  if (/^(service|services|session)$/.test(w)) return 'service';
  return 'item';
}

function detectCurrencyCode(text: string): string | undefined {
  const isoMatch = /\b(CAD|AUD|NZD|GBP|EUR|USD|INR|CHF|SGD|SEK|DKK|NOK|JPY|CNY|BRL|MXN|ZAR|AED)\b/i.exec(text);
  if (isoMatch) {
    const code = isoMatch[1].toUpperCase();
    if (VALID_CURRENCY_CODES.has(code)) return code;
  }
  if (/CA\$|C\$/i.test(text)) return 'CAD';
  if (/A\$|AU\$/i.test(text)) return 'AUD';
  if (/NZ\$/i.test(text)) return 'NZD';
  if (/£/.test(text)) return 'GBP';
  if (/€/.test(text)) return 'EUR';
  if (/¥/.test(text)) return 'JPY';
  if (/₹/.test(text)) return 'INR';
  if (/\$/.test(text)) return 'USD';
  return undefined;
}

function countMatchedFields(result: Omit<SmartPasteResult, 'matchedFieldCount'>): number {
  let count = 0;
  if (result.clientName) count++;
  if (result.clientEmail) count++;
  if (result.clientPhone) count++;
  if (result.clientAddress) count++;
  if (result.poNumber) count++;
  if (result.currencyCode) count++;
  if (result.taxRate !== undefined) count++;
  if (result.paymentTerms) count++;
  if (result.lineItems.length > 0) count += result.lineItems.length;
  return count;
}

const LEAD_SYM_PAT = '(?:CA\\$|AU\\$|NZ\\$|C\\$|A\\$|JP¥|[$£€₹¥])';
const ISO_CUR_PAT = '(?:USD|CAD|AUD|NZD|GBP|EUR|INR|CHF|SGD|SEK|DKK|NOK|JPY|CNY|BRL|MXN|ZAR|AED)';
const TRAIL_CUR_PAT = `(?:${LEAD_SYM_PAT}|${ISO_CUR_PAT})`;

function isNegativeLineItem(line: string, rawTrimmed?: string): boolean {
  // Check raw pre-bullet-stripped line for leading negative quantity ("-2 hrs...") or leading negative currency ("-$150", "- $150 - Refund")
  if (rawTrimmed) {
    if (new RegExp(`^(?:-[\\d.,]|−\\s*(?:${LEAD_SYM_PAT}\\s*)?\\d|-\\s*${LEAD_SYM_PAT}\\s*\\d)`, 'i').test(rawTrimmed)) {
      return true;
    }
  }
  // Unicode minus (−) before a currency symbol or digit is always a negative sign
  if (new RegExp(`−\\s*(?:${LEAD_SYM_PAT}\\s*)?\\d`, 'i').test(line)) {
    return true;
  }
  // Explicit ASCII minus attached directly to a currency symbol or digit (e.g. "-$150", "@ -$50", "-150,00 €", "-2 hrs")
  if (new RegExp(`(?:^|[:@(\\s])-(?:${LEAD_SYM_PAT}\\s*)?\\d`, 'i').test(line)) {
    return true;
  }
  // Negative sign with optional spaces immediately after delimiter (e.g. "Refund: - $150", "(- $50)")
  if (new RegExp(`[:@(]\\s*[-−]\\s*(?:${LEAD_SYM_PAT}\\s*)?\\d`, 'i').test(line)) {
    return true;
  }
  // Accounting parenthesized amount at end of line without a quantity multiplier (e.g. "Discount ($50.00)")
  const lastOpenParen = line.lastIndexOf('(');
  if (
    lastOpenParen !== -1 &&
    line.length - lastOpenParen <= 120 &&
    new RegExp(
      `\\(\\s*(?:${LEAD_SYM_PAT}\\s*\\d[\\d\\s\\u00A0\\u202F.,]*|\\d[\\d\\s\\u00A0\\u202F.,]*\\s*${TRAIL_CUR_PAT})\\s*\\)$`,
      'i'
    ).test(line.slice(lastOpenParen)) &&
    !/[x×@]/i.test(line.slice(lastOpenParen))
  ) {
    return true;
  }
  // Phrased refund/credit/discount/rebate/deduction/chargeback/reversal/credit-note lines with positive-looking amounts
  // (preserves legitimate billable items like "Credit card processing fee: $25", "Discounted audit: $450", "Refundable deposit: $500")
  if (
    /^(?:(?:partial|full|service|downtime|goodwill|loyalty|volume|early[\s-]payment|promo(?:tional)?|billing|duplicate|account|store)\s+)*(?:refund|credit\s+(?:memo|note)|credit(?!\s+(?:card|check|report|score|monitoring|bureau|union|application|limit|repair)\b)|discount|rebate|deduction|chargeback|reversal|write[\s-]?off)\b/i.test(
      line
    )
  ) {
    return true;
  }
  if (
    new RegExp(
      `\\b(?:refund|credit\\s+(?:memo|note)|rebate|deduction|chargeback|reversal|write[\\s-]?off)\\s*(?:\\([^)]{0,60}\\))?\\s*[:\\-–—−]+\\s*(?:${LEAD_SYM_PAT}\\s*)?\\d`,
      'i'
    ).test(line)
  ) {
    return true;
  }
  return false;
}

function parseLineItems(lines: string[]): SmartPasteLineItem[] {
  const items: SmartPasteLineItem[] = [];
  const moneySym = `${LEAD_SYM_PAT}?`;
  const trailSymOpt = `(?:\\s*${LEAD_SYM_PAT})?`;
  const qtyPat = '(\\d+(?:[.,]\\d+)?)';
  const amtPat =
    '(\\d{1,2}(?:,\\d{2})*,\\d{3}(?:\\.\\d{1,2})?|\\d{1,3}(?:[\\s\\u00A0\\u202F]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)';

  for (const rawLine of lines) {
    if (rawLine.length > 1000) continue;
    const rawTrimmed = rawLine.trim();
    if (!rawTrimmed) continue;
    // Strip bullet prefixes ("• ", "* ", "- ", "– ", "— ") ONLY when dash is followed by whitespace so "-2" / "-$150" stay intact
    const line = rawTrimmed.replace(/^[•*]+\s*|^(?:[-–—]+\s+)+/, '').trim();
    if (!line) continue;
    // Skip explicit header/metadata lines
    if (/^(from|to|bill\s*to|client|email|phone|tel|address|addr|po|purchase\s*order|tax|gst|hst|qst|vat|terms|payment\s*terms|due|note|notes|subject|date|hi|hello|hey|thanks|regards|best|cheers)\b\s*[:#]?/i.test(line)) {
      continue;
    }
    // Skip negative/refund/credit/discount lines rather than flipping them to positive charges
    if (isNegativeLineItem(line, rawTrimmed)) {
      continue;
    }

    // Pattern 0: "12 hours of UX consulting at $150/hr" or "3 days of workshop at CA$400/day"
    const p0 = new RegExp(
      `^${qtyPat}\\s*(hrs?|hours?|days?|units?|items?|sq\\.?\\s*ft|miles?|mi)\\s+of\\s+(.{2,140}?)\\s+(?:@|at)\\s*${moneySym}\\s*${amtPat}${trailSymOpt}(?:\\s*\\/\\s*(?:hr|hour|day|item|unit|mi|mile))?$`,
      'i'
    ).exec(line);
    if (p0) {
      const qty = parseNumberSafe(p0[1]);
      const desc = clampText(p0[3], 200);
      const price = parseNumberSafe(p0[4]);
      if (desc && qty && qty > 0 && price !== undefined && price >= 0) {
        items.push({
          description: desc,
          quantity: Math.min(100000, qty),
          unitType: mapUnitWord(p0[2]),
          unitPrice: Math.min(10000000, price),
        });
        continue;
      }
    }

    // Pattern 1: "5 hrs @ $120/hr - Kitchen rewiring" or "5 hours at £95 - Consulting"
    const p1 = new RegExp(
      `^${qtyPat}(?:\\s*(hrs?|hours?|days?|units?|items?|sq\\.?\\s*ft|miles?|mi)\\s*|\\s*)(?:@|at)\\s*${moneySym}\\s*${amtPat}${trailSymOpt}(?:\\s*\\/\\s*(?:hr|hour|day|item|unit|mi|mile))?\\s*(?:[-–—:]\\s*(.+))?$`,
      'i'
    ).exec(line);
    if (p1) {
      const qty = parseNumberSafe(p1[1]);
      const price = parseNumberSafe(p1[3]);
      if (qty && qty > 0 && price !== undefined && price >= 0) {
        items.push({
          description: clampText(p1[4] || 'Service', 200) || 'Service',
          quantity: Math.min(100000, qty),
          unitType: mapUnitWord(p1[2]),
          unitPrice: Math.min(10000000, price),
        });
        continue;
      }
    }

    // Pattern 2: "Logo design (3 x $150)" or "Consulting: 4 hours at $95/hr" or "Pipe repair, 2 hrs @ $110"
    const p2 = new RegExp(
      `^(.{2,140}?)[,:(\\-–—]+\\s*${qtyPat}(?:\\s*(hrs?|hours?|days?|units?|items?|sq\\.?\\s*ft|miles?|mi)\\s*|\\s*)(?:x|×|@|at)\\s*${moneySym}\\s*${amtPat}${trailSymOpt}(?:\\s*\\/\\s*(?:hr|hour|day|item|unit))?\\)?$`,
      'i'
    ).exec(line);
    if (p2) {
      const qty = parseNumberSafe(p2[2]);
      const price = parseNumberSafe(p2[4]);
      const desc = clampText(p2[1].replace(/[(\s,:;\-–—]+$/, ''), 200);
      if (desc && qty && qty > 0 && price !== undefined && price >= 0) {
        items.push({
          description: desc,
          quantity: Math.min(100000, qty),
          unitType: mapUnitWord(p2[3]),
          unitPrice: Math.min(10000000, price),
        });
        continue;
      }
    }

    // Pattern 3: "Website audit: £450", "Audit site web: 450,00 €", "Consulting: 1 234,56 €", "Web portal: ₹1,50,000.50"
    const p3 = new RegExp(
      `^(.{3,140}?)\\s*(?:[:\\-–—]+\\s*|\\s+)(?:${LEAD_SYM_PAT}\\s*${amtPat}|${amtPat}\\s*${TRAIL_CUR_PAT})\\s*${ISO_CUR_PAT}?$`,
      'i'
    ).exec(line);
    if (p3) {
      const price = parseNumberSafe(p3[2] || p3[3]);
      const desc = clampText(p3[1].replace(/[:\-–—\s]+$/, ''), 200);
      if (desc && price !== undefined && price > 0 && !/total|subtotal|balance|deposit|tax|gst|hst|vat/i.test(desc)) {
        items.push({
          description: desc,
          quantity: 1,
          unitType: 'flat',
          unitPrice: Math.min(10000000, price),
        });
      }
    }
  }

  return items.slice(0, 25);
}

export function parseSmartPasteText(rawText: string): SmartPasteResult {
  const boundedRaw = rawText.length > 100_000 ? rawText.slice(0, 100_000) : rawText;
  const cleaned = stripControlChars(boundedRaw.replace(/\r\n/g, '\n'));
  if (!cleaned) {
    return { lineItems: [], matchedFieldCount: 0 };
  }

  const lines = cleaned
    .split('\n')
    .slice(0, 2500)
    .map((l) => l.trim())
    .filter(Boolean);

  let clientName: string | undefined;
  let clientEmail: string | undefined;
  let clientPhone: string | undefined;
  let clientAddress: string | undefined;
  let poNumber: string | undefined;
  let taxRate: number | undefined;
  let paymentTerms: string | undefined;

  // Email Header: "From: Sarah Chen <sarah@northstar.co>" (linear scan to avoid ReDoS on long whitespace)
  for (const line of lines) {
    const fromPrefix = /^from\s*:\s*/i.exec(line);
    if (!fromPrefix) continue;
    const rest = line.slice(fromPrefix[0].length);
    const ltIdx = rest.indexOf('<');
    if (ltIdx === -1) continue;
    const gtIdx = rest.indexOf('>', ltIdx + 1);
    if (gtIdx === -1) continue;
    const rawName = rest.slice(0, ltIdx).trim();
    const rawEmail = rest.slice(ltIdx + 1, gtIdx).trim();
    if (
      rawName &&
      rawEmail.length <= 254 &&
      !CONTROL_CHARS_RE.test(rawEmail) &&
      STRICT_SINGLE_EMAIL_RE.test(rawEmail)
    ) {
      clientName = clampText(rawName.replace(/^["']|["']$/g, ''), 120);
      clientEmail = clampText(rawEmail, 160);
      break;
    }
  }

  // Explicit Client / Bill To label (linear <...> extraction to prevent ReDoS)
  const clientMatch = /^(?:client|bill\s*to|customer|company|attn)\s*:\s*(.+)$/im.exec(cleaned);
  if (clientMatch) {
    const val = clientMatch[1].trim().slice(0, 1000);
    const ltIdx = val.indexOf('<');
    const gtIdx = ltIdx !== -1 ? val.indexOf('>', ltIdx + 1) : -1;
    if (ltIdx !== -1 && gtIdx !== -1) {
      const innerEmail = val.slice(ltIdx + 1, gtIdx).trim();
      if (
        innerEmail.length <= 254 &&
        !CONTROL_CHARS_RE.test(innerEmail) &&
        STRICT_SINGLE_EMAIL_RE.test(innerEmail)
      ) {
        const beforeAndAfter = `${val.slice(0, ltIdx)} ${val.slice(gtIdx + 1)}`.trim();
        clientName = clampText(beforeAndAfter, 120);
        clientEmail = clientEmail ?? clampText(innerEmail, 160);
      } else {
        clientName = clampText(val, 120);
      }
    } else {
      clientName = clampText(val, 120);
    }
  }

  // Fallback Email anywhere in text (linear `@` scan to avoid O(N^2) regex backtracking)
  if (!clientEmail) {
    let searchIdx = 0;
    while (searchIdx < cleaned.length) {
      const atIdx = cleaned.indexOf('@', searchIdx);
      if (atIdx === -1) break;
      let start = atIdx;
      while (
        start > 0 &&
        atIdx - start < 65 &&
        /[A-Za-z0-9._%+-]/.test(cleaned[start - 1])
      ) {
        start -= 1;
      }
      let end = atIdx + 1;
      while (
        end < cleaned.length &&
        end - atIdx < 256 &&
        /[A-Za-z0-9.-]/.test(cleaned[end])
      ) {
        end += 1;
      }
      while (end > atIdx + 1 && cleaned[end - 1] === '.') {
        end -= 1;
      }
      const candidate = cleaned.slice(start, end);
      if (
        candidate.length <= 254 &&
        /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,63}$/.test(candidate)
      ) {
        clientEmail = clampText(candidate, 160);
        break;
      }
      searchIdx = atIdx + 1;
    }
  }

  // Phone number
  const phoneLabeled = /^(?:phone|tel|mobile|cell|call)\s*:\s*([+\d][\d\s().\-]{6,22}\d)/im.exec(cleaned);
  const phoneAny = /(\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/.exec(cleaned);
  if (phoneLabeled) {
    clientPhone = clampText(phoneLabeled[1], 40);
  } else if (phoneAny) {
    clientPhone = clampText(phoneAny[0], 40);
  }

  // PO Number (preserves explicit "PO-" prefix like PO-4821 / PO-ACME-2026-01 while keeping "PO #4821" as "4821")
  const poRe =
    /\b(?:(PO-(?:[A-Za-z0-9/]+-){0,3}[A-Za-z0-9/]{0,12}\d[A-Za-z0-9\-/]{0,26})|(?:PO|P\.O\.|Purchase\s*Order)(?:\s*(?:#|No\.?|Number)\s*(?:[:\-]\s*)?|\s*:\s*|\s+-\s+|\s+)([A-Za-z0-9][A-Za-z0-9\-/]{1,28}))/i;
  for (const line of lines) {
    const poMatch = poRe.exec(line.slice(0, 1000));
    if (poMatch) {
      poNumber = clampText(poMatch[1] || poMatch[2], 40);
      break;
    }
  }

  // Tax Rate (supports 3-decimal rates and EU commas like 8.875%, 9.975%, 19,5%)
  const taxMatch = /\b(?:sales\s*tax|tax|VAT|GST|HST|QST|PST)\s*(?:[:@]\s*)?(\d{1,2}(?:[.,]\d{1,3})?)\s*%/i.exec(cleaned);
  if (taxMatch) {
    const parsedTax = Number(taxMatch[1].replace(',', '.'));
    if (Number.isFinite(parsedTax) && parsedTax >= 0 && parsedTax <= 100) {
      taxRate = parsedTax;
    }
  }

  // Payment Terms
  const termsMatch = /\b(Net\s*(?:7|14|15|30|45|60|90)|Due\s+(?:on|upon)\s+Receipt)\b/i.exec(cleaned);
  if (termsMatch) {
    const raw = termsMatch[1].replace(/\s+/g, ' ').trim();
    paymentTerms = /^due/i.test(raw) ? 'Due on Receipt' : raw.replace(/^net/i, 'Net');
  }

  // Labeled Address (optionally captures following street/city line)
  const addrIdx = lines.findIndex((l) => /^(?:address|addr|location|billing\s*address)\s*:/i.test(l));
  if (addrIdx !== -1) {
    const first = lines[addrIdx].replace(/^(?:address|addr|location|billing\s*address)\s*:\s*/i, '').trim();
    const parts = first ? [first] : [];
    const nextLine = lines[addrIdx + 1];
    if (
      nextLine &&
      !/^(from|to|email|phone|tel|po|tax|gst|hst|vat|terms|due|note|notes)\b\s*[:#]?/i.test(nextLine) &&
      /\d{4,6}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\b[A-Z]{2}\s+\d{5}\b/i.test(nextLine)
    ) {
      parts.push(nextLine);
    }
    clientAddress = clampMultiline(parts.join('\n'), 260);
  } else {
    // Unlabeled street address heuristic (line with street suffix)
    const streetIdx = lines.findIndex((l) =>
      /^\d{1,5}\s+[A-Za-z0-9.'\s]{2,40}\b(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Ct|Court|Hwy|Highway|High\s+St)\b/i.test(l)
    );
    if (streetIdx !== -1) {
      const parts = [lines[streetIdx]];
      const next = lines[streetIdx + 1];
      if (next && /,|^[A-Za-z\s]+,\s*[A-Z]{2}\b|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|\b\d{4,5}\b/.test(next)) {
        parts.push(next);
      }
      clientAddress = clampMultiline(parts.join('\n'), 260);
    }
  }

  // Fallback Client Name from closing signature ("Thanks, Mike Carter") if still empty
  if (!clientName) {
    const sigIdx = lines.findIndex((l) => /^(?:thanks|thank\s+you|best|regards|cheers|sincerely)[,!.]?$/i.test(l));
    if (sigIdx !== -1 && lines[sigIdx + 1]) {
      const candidate = lines[sigIdx + 1];
      if (
        candidate.length >= 2 &&
        candidate.length <= 60 &&
        !candidate.includes('@') &&
        !/\d/.test(candidate)
      ) {
        clientName = clampText(candidate, 120);
      }
    }
  }

  const currencyCode = detectCurrencyCode(cleaned);
  const lineItems = parseLineItems(lines);

  const partial: Omit<SmartPasteResult, 'matchedFieldCount'> = {
    ...(clientName ? { clientName } : {}),
    ...(clientEmail ? { clientEmail } : {}),
    ...(clientPhone ? { clientPhone } : {}),
    ...(clientAddress ? { clientAddress } : {}),
    ...(poNumber ? { poNumber } : {}),
    ...(currencyCode ? { currencyCode } : {}),
    ...(taxRate !== undefined ? { taxRate } : {}),
    ...(paymentTerms ? { paymentTerms } : {}),
    lineItems,
  };

  return {
    ...partial,
    matchedFieldCount: countMatchedFields(partial),
  };
}

export function parseBuilderPrefillParams(params: URLSearchParams): SmartPasteResult | null {
  const fromName = clampText(params.get('sp_from'), 200);
  const templateRaw = params.get('sp_template')?.trim().toLowerCase() as PdfTemplateStyle | undefined;
  const templateStyle = templateRaw && VALID_TEMPLATES.has(templateRaw) ? templateRaw : undefined;

  const clientName = clampText(params.get('sp_client'), 200);
  const clientEmailRaw = clampText(params.get('sp_email'), 200);
  const clientEmail =
    clientEmailRaw &&
    !CONTROL_CHARS_RE.test(clientEmailRaw) &&
    STRICT_SINGLE_EMAIL_RE.test(clientEmailRaw)
      ? clientEmailRaw
      : undefined;
  const clientPhone = clampText(params.get('sp_phone'), 60);
  const clientAddress = clampMultiline(params.get('sp_address'), 300);
  const poNumber = clampText(params.get('sp_po'), 60);

  const currencyRaw = params.get('sp_currency')?.trim().toUpperCase();
  const currencyCode =
    currencyRaw && VALID_CURRENCY_CODES.has(currencyRaw) ? currencyRaw : undefined;

  const taxNum = parseNumberSafe(params.get('sp_tax'));
  const taxRate =
    taxNum !== undefined && taxNum >= 0 && taxNum <= 100
      ? Math.round(taxNum * 1000) / 1000
      : undefined;

  const secTaxNum = parseNumberSafe(params.get('sp_secondary_tax'));
  const secondaryTaxRate =
    secTaxNum !== undefined && secTaxNum >= 0 && secTaxNum <= 100
      ? Math.round(secTaxNum * 1000) / 1000
      : undefined;
  const secondaryTaxLabel = clampText(params.get('sp_secondary_label'), 40);

  const notes = clampMultiline(params.get('sp_notes'), 500);
  const source = clampText(params.get('sp_source'), 40);

  const desc = clampText(params.get('sp_desc'), 200);
  const rawQty = parseNumberSafe(params.get('sp_qty'));
  const rawRate = parseNumberSafe(params.get('sp_rate'));
  const rawUnit = params.get('sp_unit')?.trim().toLowerCase() as UnitType | undefined;
  const unitType: UnitType =
    rawUnit && VALID_UNIT_TYPES.has(rawUnit) ? rawUnit : 'hour';

  const lineItems: SmartPasteLineItem[] = [];
  const rawItemsParam = params.get('sp_items');
  if (rawItemsParam) {
    try {
      const parsedArr: unknown = JSON.parse(rawItemsParam);
      if (Array.isArray(parsedArr)) {
        for (const entry of parsedArr.slice(0, 25)) {
          if (!entry || typeof entry !== 'object') continue;
          const rec = entry as Record<string, unknown>;
          const itemDesc =
            typeof rec.description === 'string'
              ? clampText(rec.description, 200)
              : undefined;
          const itemQty =
            typeof rec.quantity === 'number' && Number.isFinite(rec.quantity)
              ? rec.quantity
              : parseNumberSafe(typeof rec.quantity === 'string' ? rec.quantity : undefined);
          const itemPrice =
            typeof rec.unitPrice === 'number' && Number.isFinite(rec.unitPrice)
              ? rec.unitPrice
              : parseNumberSafe(typeof rec.unitPrice === 'string' ? rec.unitPrice : undefined);
          const itemUnitRaw =
            typeof rec.unitType === 'string'
              ? (rec.unitType.trim().toLowerCase() as UnitType)
              : undefined;
          const itemUnit: UnitType =
            itemUnitRaw && VALID_UNIT_TYPES.has(itemUnitRaw) ? itemUnitRaw : 'item';

          if (itemDesc || itemPrice !== undefined || itemQty !== undefined) {
            lineItems.push({
              description: itemDesc || 'Services rendered',
              quantity:
                itemQty !== undefined ? Math.min(100000, Math.max(0.01, itemQty)) : 1,
              unitType: itemUnit,
              unitPrice:
                itemPrice !== undefined ? Math.min(10000000, Math.max(0, itemPrice)) : 0,
            });
          }
        }
      }
    } catch {
      /* ignore malformed sp_items JSON and fall back to sp_desc */
    }
  }

  if (lineItems.length === 0 && (desc || rawRate !== undefined || rawQty !== undefined)) {
    const quantity =
      rawQty !== undefined ? Math.min(100000, Math.max(0.01, rawQty)) : 1;
    const unitPrice =
      rawRate !== undefined ? Math.min(10000000, Math.max(0, rawRate)) : 0;
    lineItems.push({
      description: desc || 'Services rendered',
      quantity,
      unitType,
      unitPrice,
    });
  }

  const partial: Omit<SmartPasteResult, 'matchedFieldCount'> = {
    ...(fromName ? { fromName } : {}),
    ...(templateStyle ? { templateStyle } : {}),
    ...(clientName ? { clientName } : {}),
    ...(clientEmail ? { clientEmail } : {}),
    ...(clientPhone ? { clientPhone } : {}),
    ...(clientAddress ? { clientAddress } : {}),
    ...(poNumber ? { poNumber } : {}),
    ...(currencyCode ? { currencyCode } : {}),
    ...(taxRate !== undefined ? { taxRate } : {}),
    ...(secondaryTaxRate !== undefined ? { secondaryTaxRate } : {}),
    ...(secondaryTaxLabel ? { secondaryTaxLabel } : {}),
    ...(notes ? { notes } : {}),
    ...(source ? { source } : {}),
    lineItems,
  };

  const matchedFieldCount =
    countMatchedFields(partial) +
    (notes ? 1 : 0) +
    (fromName ? 1 : 0) +
    (templateStyle ? 1 : 0) +
    (secondaryTaxRate !== undefined ? 1 : 0) +
    (secondaryTaxLabel ? 1 : 0);
  if (matchedFieldCount === 0) return null;

  return {
    ...partial,
    matchedFieldCount,
  };
}
