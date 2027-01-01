import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ALL_TEMPLATE_STYLES } from '../types';
import {
  isValidIsoCalendarDate,
  SAFE_PNG_DATA_URI_RE,
  sanitizeSafeUrl,
} from './schemas';

const noNull = (val: string) => !val.includes('\u0000');
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidRenderDate(val: string, allowEmpty: boolean): boolean {
  if (!noNull(val)) return false;
  const trimmed = val.trim();
  if (!trimmed) return allowEmpty;
  if (ISO_DATE_RE.test(trimmed)) {
    return isValidIsoCalendarDate(trimmed);
  }
  return true;
}

const noNullStr = (max: number) =>
  z.string().max(max).refine(noNull, 'Input cannot contain null bytes.');
const str = (max: number) => noNullStr(max).default('');
const optStr = (max: number) => noNullStr(max).optional();
const money = z.number().finite().min(0).max(1e12);
const SAFE_LOGO_DATA_URI_RE = /^data:image\/(png|jpe?g|webp);base64,/i;

const safePaymentLinkOpt = z
  .string()
  .max(500)
  .optional()
  .transform((val, ctx) => {
    if (val === undefined) return undefined;
    const trimmed = val.trim();
    if (!trimmed) return '';
    const safe = sanitizeSafeUrl(trimmed, ['https:', 'http:', 'upi:'], {
      rejectPrivateHosts: true,
    });
    if (safe === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Payment link must be a valid https://, http://, or upi:// URL',
      });
      return z.NEVER;
    }
    return safe;
  });

const safeWebsite = z
  .string()
  .max(300)
  .default('')
  .transform((val, ctx) => {
    const trimmed = val.trim();
    if (!trimmed) return '';
    const safe = sanitizeSafeUrl(trimmed, ['https:', 'http:'], {
      rejectPrivateHosts: true,
    });
    if (safe === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Website must be a valid https:// or http:// URL',
      });
      return z.NEVER;
    }
    return safe;
  });

export const LineItemSchema = z.object({
  id: noNullStr(100),
  description: str(1000),
  quantity: z.number().finite().min(0).max(1e9),
  unitType: noNullStr(40),
  unitPrice: money,
  discount: money.default(0),
  taxable: z.boolean(),
});

const LateFeeRuleSchema = z.object({
  enabled: z.literal(true),
  mode: z.enum(['flat', 'percent']),
  value: money,
  graceDays: z.number().int().min(0).max(365),
  label: noNullStr(120),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
});

export const InvoiceSchema = z.object({
  id: noNullStr(100),
  invoiceNumber: noNullStr(60).refine((v) => v.length >= 1, 'Invoice number is required.'),
  date: noNullStr(30).refine(
    (v) => isValidRenderDate(v, true),
    'Invalid calendar date.'
  ),
  dueDate: str(30).refine(
    (v) => isValidRenderDate(v, true),
    'Invalid calendar due date.'
  ),
  paymentTerms: str(60),
  status: z.enum(['Draft', 'Sent', 'Viewed', 'Paid', 'Overdue', 'Cancelled']),
  clientId: optStr(100),
  clientName: str(200),
  clientCompany: optStr(200),
  clientEmail: optStr(320),
  clientPhone: optStr(60),
  clientTaxId: optStr(80),
  clientAddress: str(1000),
  projectTitle: optStr(200),
  poNumber: optStr(80),
  documentType: z.enum(['invoice', 'quote', 'estimate', 'receipt']).optional(),
  serviceDate: z
    .union([
      z.literal(''),
      z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .refine(isValidIsoCalendarDate, 'Invalid service date.'),
    ])
    .optional(),
  reverseCharge: z.boolean().optional(),
  smallBusinessExempt: z.boolean().optional(),
  secondaryTaxLabel: optStr(40),
  secondaryTaxRate: z.number().finite().min(0).max(100).optional(),
  templateStyle: z.enum(ALL_TEMPLATE_STYLES as [string, ...string[]]).optional(),
  invoiceLanguage: z.enum(['en', 'es', 'fr', 'de']).optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
  currencySymbol: optStr(8),
  lineItems: z.array(LineItemSchema).max(100),
  invoiceDiscountType: z.enum(['flat', 'percent']),
  invoiceDiscountValue: money.default(0),
  taxRate: z.number().finite().min(0).max(100).default(0),
  taxRatePpm: z.number().int().min(0).max(1_000_000).nullable().optional(),
  shippingFee: money.default(0),
  amountPaid: money.default(0),
  taxMode: z.enum(['exclusive', 'inclusive']).optional(),
  withholdingRateBps: z.number().int().min(0).max(10_000).optional(),
  withholdingTaxTotal: money.optional(),
  netPayable: money.optional(),
  depositRequired: money.nullable().optional(),
  reminderEnabled: z.boolean().optional(),
  notes: str(3000),
  paymentInstructions: str(3000),
  paymentLink: safePaymentLinkOpt,
  terms: str(3000),
  subtotal: money.default(0),
  discountTotal: money.default(0),
  taxableSubtotal: money.default(0),
  taxTotal: money.default(0),
  secondaryTaxTotal: money.optional(),
  grandTotal: money.default(0),
  balanceDue: money.default(0),
  estimateApprovedAt: noNullStr(60).nullable().optional(),
  estimateApprovedBy: noNullStr(120).nullable().optional(),
  estimateSignatureType: z.enum(['typed', 'drawn']).nullable().optional(),
  estimateSignatureData: noNullStr(220_000).nullable().optional(),
  estimateSignerTitle: noNullStr(120).nullable().optional(),
  lateFeeRule: LateFeeRuleSchema.nullable().optional(),
  lateFeeAppliedAt: noNullStr(60).nullable().optional(),
  lateFeeAmount: money.nullable().optional(),
  lateFeeWaivedAt: noNullStr(60).nullable().optional(),
  lateFeeLineItemId: noNullStr(100).nullable().optional(),
  agreementTitle: optStr(200),
  agreementBody: optStr(8000),
  agreementAcceptedAt: z.string().max(60).nullable().optional(),
  createdAt: str(40),
  updatedAt: str(40),
}).superRefine((val, ctx) => {
  const sig = val.estimateSignatureData;
  if (!sig) return;
  if (val.estimateSignatureType === 'drawn') {
    if (!SAFE_PNG_DATA_URI_RE.test(sig)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['estimateSignatureData'],
        message: 'Drawn signature must be a valid PNG data URI.',
      });
    }
  } else {
    if (sig.length > 120 || /^data:/i.test(sig)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['estimateSignatureData'],
        message: 'Typed signature must be plain text (max 120 characters).',
      });
    }
  }
});

export const ProfileSchema = z.object({
  name: str(200),
  ownerName: str(200),
  email: str(320),
  phone: str(60),
  website: safeWebsite,
  address: str(1000),
  taxId: optStr(80),
  // Client-supplied logoBase64 is stripped/replaced on export; cap tightly to block oversized JSON payloads
  logoBase64: noNullStr(65_536)
    .refine(
      (val) => val === '' || SAFE_LOGO_DATA_URI_RE.test(val),
      'Logo must be a base64 PNG, JPEG, or WebP data URI'
    )
    .optional(),
  defaultCurrency: noNullStr(3).default('USD'),
  defaultCurrencySymbol: noNullStr(8).default('$'),
  defaultTaxRate: z.number().finite().min(0).max(100).default(0),
  defaultPaymentTerms: str(60),
  defaultNotes: str(3000),
  defaultTerms: str(3000),
  defaultTemplateStyle: z.enum(ALL_TEMPLATE_STYLES as [string, ...string[]]).optional(),
  defaultInvoiceLanguage: z.enum(['en', 'es', 'fr', 'de']).optional(),
  defaultPaymentLink: safePaymentLinkOpt,
  brandAccentColor: optStr(16),
  invoiceNumberPrefix: optStr(20),
});

export const RenderRequestSchema = z.object({
  invoice: InvoiceSchema,
  profile: ProfileSchema,
  turnstileToken: noNullStr(4096).optional(),
});

export type RenderRequest = z.infer<typeof RenderRequestSchema>;

/** Hard cap on request size (bytes). */
export const MAX_RENDER_BODY_BYTES = 512 * 1024;

/** Stable hash of the invoice content, used to recognise an exact re-download. */
export function invoiceContentHash(invoice: unknown): string {
  return createHash('sha256').update(JSON.stringify(invoice)).digest('hex').slice(0, 24);
}

/** Make a filename-safe slug from an invoice number. */
export function safeFileName(invoiceNumber: string): string {
  const cleaned = invoiceNumber.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return `Invoice_${cleaned || 'Draft'}.pdf`;
}
