import { z } from 'zod';
import {
  isPrivateOrReservedHostname,
  isPrivateOrReservedIpv4,
  sanitizeSafeUrl,
} from '../safeUrl';
import { ALL_TEMPLATE_STYLES, SAFE_PNG_DATA_URI_RE } from '../types';

export {
  isPrivateOrReservedHostname,
  isPrivateOrReservedIpv4,
  SAFE_PNG_DATA_URI_RE,
  sanitizeSafeUrl,
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
export const SINGLE_EMAIL_RE = /^[^\s@,;<>"'\\()]+@(?:[^\s@,;<>"'\\().]+\.)+[^\s@,;<>"'\\().]+$/;
export const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

export const StrictSingleEmailSchema = z
  .string()
  .max(320)
  .refine(
    (v) => !CONTROL_CHARS_RE.test(v),
    'Email cannot contain line breaks or control characters.'
  )
  .transform((v) => v.trim())
  .refine(
    (v) => v.length > 0 && v.length <= 254 && SINGLE_EMAIL_RE.test(v),
    'Please enter a valid single email address.'
  );

const str = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !v.includes('\u0000'), 'Input cannot contain null bytes.')
    .optional()
    .default('');
const nonNullStr = (schema: z.ZodString) =>
  schema.refine((v) => !v.includes('\u0000'), 'Input cannot contain null bytes.');
const money = z.number().finite().min(0).max(1e11);

const TemplateStyleSchema = z.enum(
  ALL_TEMPLATE_STYLES as ['classic', 'minimal', 'compact', 'modern', 'bold']
);
const DocumentTypeSchema = z.enum(['invoice', 'quote', 'estimate', 'receipt']);
const InvoiceLanguageSchema = z.enum(['en', 'es', 'fr', 'de']);
const InvoiceStatusSchema = z.enum(['Draft', 'Sent', 'Viewed', 'Paid', 'Overdue', 'Cancelled']);
const ACCENT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,14}-?$/;

const PaymentLinkSchema = z
  .string()
  .trim()
  .max(500)
  .optional()
  .default('')
  .transform((val, ctx) => {
    if (!val) return '';
    const safe = sanitizeSafeUrl(val, ['https:', 'http:', 'upi:'], {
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

const WebsiteSchema = z
  .string()
  .trim()
  .max(300)
  .optional()
  .default('')
  .transform((val, ctx) => {
    if (!val) return '';
    const safe = sanitizeSafeUrl(val, ['https:', 'http:'], {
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

const OptionalWebsiteSchema = z
  .string()
  .trim()
  .max(300)
  .optional()
  .transform((val, ctx) => {
    if (val === undefined) return undefined;
    if (!val) return '';
    const safe = sanitizeSafeUrl(val, ['https:', 'http:'], {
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

export const ProfileUpdateSchema = z.object({
  name: str(200),
  ownerName: str(200),
  email: z
    .string()
    .max(320)
    .optional()
    .default('')
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v),
      'Email cannot contain line breaks or control characters.'
    )
    .transform((v) => v.trim())
    .refine(
      (v) => v === '' || (v.length <= 254 && SINGLE_EMAIL_RE.test(v)),
      'Invalid email address'
    ),
  phone: str(60),
  website: WebsiteSchema,
  address: str(1000),
  taxId: str(80),
  defaultCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(CURRENCY_CODE_RE, 'Currency code must be a 3-letter ISO code')
    .optional()
    .default('USD'),
  defaultCurrencySymbol: nonNullStr(z.string().max(8)).optional().default('$'),
  defaultTaxRate: z.number().finite().min(0).max(100).optional().default(0),
  defaultPaymentTerms: nonNullStr(z.string().max(60)).optional().default('Net 15 Days'),
  defaultNotes: str(3000),
  defaultTerms: str(3000),
  defaultTemplateStyle: TemplateStyleSchema.optional().default('classic'),
  defaultInvoiceLanguage: InvoiceLanguageSchema.optional().default('en'),
  defaultPaymentLink: PaymentLinkSchema,
  defaultPaymentInstructions: z
    .string()
    .max(3000)
    .optional()
    .default('')
    .transform((v) =>
      v
        .replace(/\r\n/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
        .trim()
    ),
  brandAccentColor: z
    .string()
    .trim()
    .regex(ACCENT_COLOR_RE, 'Accent color must be a hex color like #111827')
    .optional()
    .default('#111827'),
  invoiceNumberPrefix: z
    .string()
    .trim()
    .max(16)
    .optional()
    .default('INV-')
    .refine((v) => v === '' || PREFIX_RE.test(v), 'Prefix must use letters, numbers, - or _'),
  clearLogo: z.boolean().optional(),
});

export type ProfileUpdateInput = z.infer<typeof ProfileUpdateSchema>;

export const ClientWriteSchema = z.object({
  name: nonNullStr(z.string().trim().min(1, 'Client name is required').max(200)),
  company: str(200),
  email: z
    .string()
    .max(320)
    .optional()
    .default('')
    .refine(
      (v) => !CONTROL_CHARS_RE.test(v),
      'Email cannot contain line breaks or control characters.'
    )
    .transform((v) => v.trim())
    .refine(
      (v) => v === '' || (v.length <= 254 && SINGLE_EMAIL_RE.test(v)),
      'Invalid email address'
    ),
  phone: str(60),
  taxId: str(80),
  address: str(1000),
  notes: str(3000),
});

export type ClientWriteInput = z.infer<typeof ClientWriteSchema>;

export const ItemWriteSchema = z.object({
  name: nonNullStr(z.string().trim().min(1, 'Item name is required').max(200)),
  description: str(1000),
  unitType: nonNullStr(z.string().trim().min(1).max(40)).optional().default('hour'),
  defaultUnitPrice: money.optional().default(0),
  taxable: z.boolean().optional().default(false),
});

export type ItemWriteInput = z.infer<typeof ItemWriteSchema>;

export const InvoiceLineItemWriteSchema = z.object({
  id: nonNullStr(z.string().max(100)).optional(),
  description: str(1000),
  quantity: z.number().finite().min(0).max(1e9).default(1),
  unitType: nonNullStr(z.string().max(40)).optional().default('hour'),
  unitPrice: money.default(0),
  discount: money.optional().default(0),
  taxable: z.boolean().optional().default(false),
});

export const InvoiceWriteSchema = z
  .object({
    invoiceNumber: z
      .string()
      .trim()
      .min(1, 'Invoice number is required')
      .max(60)
      .refine(
        (v) => !CONTROL_CHARS_RE.test(v),
        'Invoice number cannot contain line breaks or control characters.'
      ),
    date: z
      .string()
      .refine(isValidIsoCalendarDate, 'Issue date must be a valid YYYY-MM-DD calendar date'),
    dueDate: z
      .union([
        z.literal(''),
        z
          .string()
          .refine(isValidIsoCalendarDate, 'Due date must be a valid YYYY-MM-DD calendar date'),
      ])
      .optional()
      .default(''),
    paymentTerms: nonNullStr(z.string().max(60)).optional().default('Net 15 Days'),
    status: InvoiceStatusSchema.optional().default('Draft'),
    clientId: nonNullStr(z.string().max(100)).nullable().optional(),
    clientName: str(200),
    clientCompany: str(200),
    clientEmail: z
      .string()
      .max(320)
      .optional()
      .default('')
      .refine(
        (v) => !CONTROL_CHARS_RE.test(v),
        'Client email cannot contain line breaks or control characters.'
      )
      .transform((v) => v.trim())
      .refine(
        (v) => v === '' || (v.length <= 254 && SINGLE_EMAIL_RE.test(v)),
        'Client email must be a valid single email address.'
      ),
    clientPhone: str(60),
    clientTaxId: str(80),
    clientAddress: str(1000),
    projectTitle: str(200),
    poNumber: str(80),
    documentType: DocumentTypeSchema.optional(),
    serviceDate: z
      .union([
        z.literal(''),
        z
          .string()
          .refine(
            isValidIsoCalendarDate,
            'Supply / delivery date must be a valid YYYY-MM-DD calendar date'
          ),
      ])
      .optional(),
    reverseCharge: z.boolean().optional(),
    smallBusinessExempt: z.boolean().optional(),
    secondaryTaxLabel: nonNullStr(z.string().trim().max(40)).optional(),
    secondaryTaxRate: z.number().finite().min(0).max(100).optional(),
    templateStyle: TemplateStyleSchema.optional(),
    invoiceLanguage: InvoiceLanguageSchema.optional(),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(CURRENCY_CODE_RE)
      .optional(),
    currencySymbol: nonNullStr(z.string().max(8)).optional(),
    lineItems: z.array(InvoiceLineItemWriteSchema).max(100),
    invoiceDiscountType: z.enum(['flat', 'percent']).optional().default('flat'),
    invoiceDiscountValue: money.optional().default(0),
    taxRate: z.number().finite().min(0).max(100).optional().default(0),
    taxRatePpm: z.number().int().min(0).max(1_000_000).nullable().optional(),
    shippingFee: money.optional().default(0),
    amountPaid: money.optional().default(0),
    taxMode: z.enum(['exclusive', 'inclusive']).optional().default('exclusive'),
    withholdingRateBps: z.number().int().min(0).max(10_000).optional().default(0),
    depositRequired: z.number().finite().min(0).max(1e11).nullable().optional(),
    reminderEnabled: z.boolean().optional().default(true),
    reminderSnoozedUntil: z
      .union([
        z.literal(''),
        z
          .string()
          .refine(isValidIsoCalendarDate, 'Reminder snooze date must be a valid YYYY-MM-DD calendar date'),
      ])
      .nullable()
      .optional(),
    notes: str(3000),
    paymentInstructions: str(3000),
    paymentLink: PaymentLinkSchema,
    terms: str(3000),
    lateFeeOptOut: z.boolean().optional(),
    agreementTitle: nonNullStr(z.string().trim().max(160)).optional(),
    agreementBody: nonNullStr(z.string().trim().max(8000)).optional(),
  })
  .refine(
    (data) =>
      data.invoiceDiscountType !== 'percent' || data.invoiceDiscountValue <= 100,
    {
      path: ['invoiceDiscountValue'],
      message: 'Percentage discount cannot exceed 100%.',
    }
  );

export type InvoiceWriteInput = z.infer<typeof InvoiceWriteSchema>;

export const InvoicePatchSchema = z
  .object({
    status: InvoiceStatusSchema.optional(),
    amountPaid: money.optional(),
    reason: nonNullStr(z.string().trim().max(500)).optional(),
    reminderSnoozedUntil: z
      .union([
        z.literal(''),
        z
          .string()
          .refine(isValidIsoCalendarDate, 'Reminder snooze date must be a valid YYYY-MM-DD calendar date'),
      ])
      .nullable()
      .optional(),
  })
  .refine(
    (data) =>
      data.status !== undefined ||
      data.amountPaid !== undefined ||
      data.reminderSnoozedUntil !== undefined,
    {
      message: 'Provide at least status, amountPaid, or reminderSnoozedUntil.',
    }
  );

export type InvoicePatchInput = z.infer<typeof InvoicePatchSchema>;

export const EstimateApproveSchema = z
  .object({
    approverName: nonNullStr(
      z
        .string()
        .trim()
        .min(1, 'Please enter your name to approve this estimate.')
        .max(120)
    ),
    signatureType: z.enum(['typed', 'drawn']).optional().default('typed'),
    signatureData: nonNullStr(z.string().trim().max(220_000)).optional(),
    signerTitle: nonNullStr(z.string().trim().max(120)).optional(),
    signerEmail: z
      .string()
      .max(320)
      .optional()
      .refine(
        (v) => v === undefined || !CONTROL_CHARS_RE.test(v),
        'Signer email cannot contain line breaks or control characters.'
      )
      .transform((v) => (v === undefined ? undefined : v.trim()))
      .refine(
        (v) => !v || (v.length <= 254 && SINGLE_EMAIL_RE.test(v)),
        'Invalid signer email address'
      ),
    agreementAccepted: z.boolean().optional(),
    expectedUpdatedAt: nonNullStr(z.string().trim().max(64)).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.signatureType === 'drawn') {
      if (!val.signatureData || !SAFE_PNG_DATA_URI_RE.test(val.signatureData)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['signatureData'],
          message: 'Drawn signature must be a valid PNG data URI.',
        });
      }
    } else if (val.signatureData !== undefined && val.signatureData.length > 120) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['signatureData'],
        message: 'Typed signature must be 120 characters or fewer.',
      });
    }
  });

export type EstimateApproveInput = z.infer<typeof EstimateApproveSchema>;

// ============================================================================
// Lenient Migration / JSON Backup Import Schemas
// ============================================================================
const noNullStr = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !v.includes('\u0000'), 'Input cannot contain null bytes.');

const sanitizeOptionalMigrationEmail = (v: string) => {
  const trimmed = v.trim();
  return trimmed && trimmed.length <= 254 && SINGLE_EMAIL_RE.test(trimmed) ? trimmed : '';
};

const MigrationProfileSchema = z.object({
  name: noNullStr(200).optional(),
  ownerName: noNullStr(200).optional(),
  email: noNullStr(320)
    .refine((v) => !CONTROL_CHARS_RE.test(v), 'Email cannot contain control characters.')
    .optional()
    .transform((v) => (v === undefined ? undefined : sanitizeOptionalMigrationEmail(v))),
  phone: noNullStr(60).optional(),
  website: OptionalWebsiteSchema,
  address: noNullStr(1000).optional(),
  taxId: noNullStr(80).optional(),
  logoBase64: noNullStr(2_900_000).optional(),
  logoUrl: noNullStr(500).nullable().optional(),
  defaultCurrency: noNullStr(10).optional(),
  defaultCurrencySymbol: noNullStr(8).optional(),
  defaultTaxRate: z.number().finite().min(0).max(100).optional(),
  defaultPaymentTerms: noNullStr(60).optional(),
  defaultNotes: noNullStr(3000).optional(),
  defaultTerms: noNullStr(3000).optional(),
  defaultTemplateStyle: TemplateStyleSchema.optional(),
  defaultInvoiceLanguage: InvoiceLanguageSchema.optional(),
  defaultPaymentLink: noNullStr(500).optional(),
  defaultPaymentInstructions: noNullStr(3000).optional(),
  brandAccentColor: noNullStr(20).optional(),
  invoiceNumberPrefix: noNullStr(20).optional(),
});

const MigrationClientSchema = z.object({
  id: noNullStr(120).optional(),
  name: noNullStr(200).optional().default(''),
  company: noNullStr(200).optional().default(''),
  email: noNullStr(320)
    .refine((v) => !CONTROL_CHARS_RE.test(v), 'Email cannot contain control characters.')
    .optional()
    .default('')
    .transform(sanitizeOptionalMigrationEmail),
  phone: noNullStr(60).optional().default(''),
  taxId: noNullStr(80).optional().default(''),
  address: noNullStr(1000).optional().default(''),
  notes: noNullStr(3000).optional().default(''),
  createdAt: noNullStr(60).optional(),
  updatedAt: noNullStr(60).optional(),
});

const MigrationItemSchema = z.object({
  id: noNullStr(120).optional(),
  name: noNullStr(200).optional().default(''),
  description: noNullStr(1000).optional().default(''),
  unitType: noNullStr(40).optional().default('hour'),
  defaultUnitPrice: z.number().finite().min(0).max(1e11).optional().default(0),
  taxable: z.boolean().optional().default(false),
  createdAt: noNullStr(60).optional(),
  updatedAt: noNullStr(60).optional(),
});

const MigrationLineItemSchema = z.object({
  id: noNullStr(120).optional(),
  description: noNullStr(1000).optional().default(''),
  quantity: z.number().finite().min(0).max(1e9).optional().default(1),
  unitType: noNullStr(40).optional().default('hour'),
  unitPrice: z.number().finite().min(0).max(1e11).optional().default(0),
  discount: z.number().finite().min(0).max(1e11).optional().default(0),
  taxable: z.boolean().optional().default(false),
});

const MigrationInvoiceSchema = z.object({
  id: noNullStr(120).optional(),
  invoiceNumber: noNullStr(60)
    .refine((v) => !CONTROL_CHARS_RE.test(v), 'Invoice number cannot contain control characters.')
    .optional()
    .default('INV-0001'),
  date: noNullStr(40)
    .refine(
      (v) => v.trim() === '' || isValidIsoCalendarDate(v.trim()),
      'Issue date must be a valid YYYY-MM-DD calendar date'
    )
    .optional()
    .default(''),
  dueDate: noNullStr(40)
    .refine(
      (v) => v.trim() === '' || isValidIsoCalendarDate(v.trim()),
      'Due date must be a valid YYYY-MM-DD calendar date'
    )
    .optional()
    .default(''),
  paymentTerms: noNullStr(60).optional().default('Net 15 Days'),
  status: InvoiceStatusSchema.optional().default('Draft'),
  clientId: noNullStr(120).nullable().optional(),
  clientName: noNullStr(200).optional().default(''),
  clientCompany: noNullStr(200).optional().default(''),
  clientEmail: noNullStr(320)
    .refine((v) => !CONTROL_CHARS_RE.test(v), 'Client email cannot contain control characters.')
    .optional()
    .default('')
    .transform(sanitizeOptionalMigrationEmail),
  clientPhone: noNullStr(60).optional().default(''),
  clientTaxId: noNullStr(80).optional().default(''),
  clientAddress: noNullStr(1000).optional().default(''),
  projectTitle: noNullStr(200).optional().default(''),
  poNumber: noNullStr(80).optional().default(''),
  documentType: DocumentTypeSchema.optional(),
  serviceDate: noNullStr(40)
    .refine(
      (v) => v.trim() === '' || isValidIsoCalendarDate(v.trim()),
      'Supply / delivery date must be a valid YYYY-MM-DD calendar date'
    )
    .optional(),
  reverseCharge: z.boolean().optional(),
  smallBusinessExempt: z.boolean().optional(),
  secondaryTaxLabel: noNullStr(40).optional(),
  secondaryTaxRate: z.number().finite().min(0).max(100).optional(),
  templateStyle: TemplateStyleSchema.optional(),
  invoiceLanguage: InvoiceLanguageSchema.optional(),
  currencyCode: noNullStr(10).optional(),
  currencySymbol: noNullStr(8).optional(),
  lineItems: z.array(MigrationLineItemSchema).max(100).optional().default([]),
  invoiceDiscountType: z.enum(['flat', 'percent']).optional().default('flat'),
  invoiceDiscountValue: z.number().finite().min(0).max(1e11).optional().default(0),
  taxRate: z.number().finite().min(0).max(100).optional().default(0),
  taxRatePpm: z.number().int().min(0).max(1_000_000).nullable().optional(),
  shippingFee: z.number().finite().min(0).max(1e11).optional().default(0),
  amountPaid: z.number().finite().min(0).max(1e11).optional().default(0),
  taxMode: z.enum(['exclusive', 'inclusive']).optional().default('exclusive'),
  withholdingRateBps: z.number().int().min(0).max(10_000).optional().default(0),
  depositRequired: z.number().finite().min(0).max(1e11).nullable().optional(),
  reminderEnabled: z.boolean().optional().default(true),
  notes: noNullStr(3000).optional().default(''),
  paymentInstructions: noNullStr(3000).optional().default(''),
  paymentLink: PaymentLinkSchema,
  terms: noNullStr(3000).optional().default(''),
  lateFeeOptOut: z.boolean().optional(),
  agreementTitle: noNullStr(160).transform((v) => v.trim()).optional(),
  agreementBody: noNullStr(8000).transform((v) => v.trim()).optional(),
  agreementAcceptedAt: noNullStr(60).nullable().optional(),
  estimateApprovedAt: noNullStr(60).nullable().optional(),
  estimateApprovedBy: noNullStr(120).transform((v) => v.trim()).nullable().optional(),
  estimateSignatureType: z.enum(['typed', 'drawn']).nullable().optional(),
  estimateSignatureData: noNullStr(220_000).transform((v) => v.trim()).nullable().optional(),
  estimateSignerTitle: noNullStr(120).transform((v) => v.trim()).nullable().optional(),
  createdAt: noNullStr(60).optional(),
  updatedAt: noNullStr(60).optional(),
});

export const MigrationImportSchema = z.object({
  source: z.enum(['browser_migration', 'json_backup']),
  chunkIndex: z.number().int().min(0).max(10_000).optional().default(0),
  claimTrial: z.boolean().optional().default(false),
  skipUnmodifiedStarterPresets: z.boolean().optional().default(true),
  businessProfile: MigrationProfileSchema.nullable().optional(),
  clients: z.array(MigrationClientSchema).max(500).optional().default([]),
  items: z.array(MigrationItemSchema).max(500).optional().default([]),
  invoices: z.array(MigrationInvoiceSchema).max(100).optional().default([]),
});

export type MigrationImportInput = z.infer<typeof MigrationImportSchema>;
export type MigrationProfileInput = z.infer<typeof MigrationProfileSchema>;
export type MigrationClientInput = z.infer<typeof MigrationClientSchema>;
export type MigrationItemInput = z.infer<typeof MigrationItemSchema>;
export type MigrationInvoiceInput = z.infer<typeof MigrationInvoiceSchema>;
