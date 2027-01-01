import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FREE_CLOUD_LIMITS, getEffectivePlan, getEntitlements } from '../entitlements';
import { computeDueDate } from '../invoiceDefaults';
import { writeAuditLog } from './audit';
import type { AppDb, DbOrTx } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import { ApiError, planLimitError } from './http';
import { fromMinorUnits, toMinorUnits } from './money';
import { generatePublicToken, resolveCurrencySymbol } from './serializers';
import type { OrgContext } from './session';

export const EXPENSE_CATEGORIES = [
  'Software & Subscriptions',
  'Travel & Meals',
  'Office & Equipment',
  'Contractors & Freelancers',
  'Marketing & Ads',
  'Professional Services',
  'Utilities & Internet',
  'Materials & Supplies',
  'Other',
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const EXPENSE_DEDUCTIBILITIES = ['yes', '50_meals', 'no'] as const;
export type ExpenseDeductibility = (typeof EXPENSE_DEDUCTIBILITIES)[number];

export function normalizeExpenseDeductibility(raw: unknown): ExpenseDeductibility {
  if (raw === '50_meals' || raw === 'no' || raw === 'yes') return raw;
  return 'yes';
}

export function computeDeductibleAmountMu(
  amountMu: number,
  deductibility: ExpenseDeductibility
): number {
  const safe = Math.max(0, Math.round(amountMu));
  if (deductibility === 'no') return 0;
  if (deductibility === '50_meals') return Math.round(safe / 2);
  return safe;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const ExpenseCreateSchema = z
  .object({
    expenseDate: z
      .string()
      .trim()
      .refine(isValidIsoCalendarDate, 'Date must be a valid YYYY-MM-DD calendar date.'),
    vendor: z.string().trim().min(1, 'Vendor is required.').max(160),
    category: z.enum(EXPENSE_CATEGORIES).optional().default('Other'),
    description: z.string().trim().max(1000).optional().default(''),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(CURRENCY_CODE_RE, 'Currency must be a 3-letter ISO code.')
      .optional()
      .default('USD'),
    amount: z.number().finite().positive('Amount must be greater than zero.').max(999_999_999),
    tax: z.number().finite().min(0).max(999_999_999).optional().default(0),
    isBillable: z.boolean().optional().default(false),
    isContractorPayment: z.boolean().optional().default(false),
    deductibility: z.enum(EXPENSE_DEDUCTIBILITIES).optional().default('yes'),
    clientId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => v.tax <= v.amount, {
    path: ['tax'],
    message: 'Tax paid cannot exceed total expense amount.',
  });

export const ExpenseUpdateSchema = z
  .object({
    expenseDate: z
      .string()
      .trim()
      .refine(isValidIsoCalendarDate, 'Date must be a valid YYYY-MM-DD calendar date.')
      .optional(),
    vendor: z.string().trim().min(1).max(160).optional(),
    category: z.enum(EXPENSE_CATEGORIES).optional(),
    description: z.string().trim().max(1000).optional(),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(CURRENCY_CODE_RE)
      .optional(),
    amount: z.number().finite().positive().max(999_999_999).optional(),
    tax: z.number().finite().min(0).max(999_999_999).optional(),
    isBillable: z.boolean().optional(),
    isContractorPayment: z.boolean().optional(),
    deductibility: z.enum(EXPENSE_DEDUCTIBILITIES).optional(),
    clientId: z.string().uuid().nullable().optional(),
  });

export const RebillExpensesSchema = z.object({
  expenseIds: z.array(z.string().uuid()).min(1, 'Select at least one expense.').max(100),
});

export type ExpenseRow = typeof schema.expenses.$inferSelect;

export interface SerializedExpense {
  id: string;
  expenseDate: string;
  vendor: string;
  category: string;
  description: string;
  currencyCode: string;
  amountMu: number;
  taxMu: number;
  amount: number;
  tax: number;
  isBillable: boolean;
  isContractorPayment: boolean;
  deductibility: ExpenseDeductibility;
  deductibleAmountMu: number;
  deductibleAmount: number;
  clientId: string | null;
  clientName: string | null;
  rebilledInvoiceId: string | null;
  rebilledInvoiceNumber: string | null;
  hasReceipt: boolean;
  receiptFileName: string | null;
  receiptContentType: string | null;
  receiptSizeBytes: number | null;
  createdAt: string;
  updatedAt: string;
}

export function serializeExpense(
  row: ExpenseRow,
  clientName?: string | null,
  rebilledInvoiceNumber?: string | null
): SerializedExpense {
  const cc = row.currencyCode.trim().toUpperCase() || 'USD';
  const deductibility = normalizeExpenseDeductibility(row.deductibility);
  const deductibleAmountMu = computeDeductibleAmountMu(row.amountMu, deductibility);
  return {
    id: row.id,
    expenseDate: row.expenseDate,
    vendor: row.vendor,
    category: row.category,
    description: row.description,
    currencyCode: cc,
    amountMu: row.amountMu,
    taxMu: row.taxMu,
    amount: fromMinorUnits(row.amountMu, cc),
    tax: fromMinorUnits(row.taxMu, cc),
    isBillable: row.isBillable,
    isContractorPayment: Boolean(row.isContractorPayment),
    deductibility,
    deductibleAmountMu,
    deductibleAmount: fromMinorUnits(deductibleAmountMu, cc),
    clientId: row.clientId ?? null,
    clientName: clientName ?? null,
    rebilledInvoiceId: row.rebilledInvoiceId ?? null,
    rebilledInvoiceNumber: rebilledInvoiceNumber ?? null,
    hasReceipt: Boolean(row.receiptStorageKey),
    receiptFileName: row.receiptFileName ?? null,
    receiptContentType: row.receiptContentType ?? null,
    receiptSizeBytes: row.receiptSizeBytes ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function makeExpenseReceiptStorageKey(
  organizationId: string,
  expenseId: string,
  ext: 'pdf' | 'png' | 'jpg' | 'webp'
): string {
  const safeOrg = organizationId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExp = expenseId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeOrg || !safeExp) {
    throw new Error('Invalid organizationId or expenseId for receipt storage key');
  }
  return `orgs/${safeOrg}/expenses/${safeExp}/${randomUUID()}.${ext}`;
}

export interface ExpenseCurrencySummary {
  currencyCode: string;
  count: number;
  totalMu: number;
  total: number;
  deductibleTotalMu: number;
  deductibleTotal: number;
  contractorCount: number;
  contractorTotalMu: number;
  contractorTotal: number;
  taxMu: number;
  tax: number;
  billableUnbilledCount: number;
  billableUnbilledMu: number;
  billableUnbilled: number;
  receiptCount: number;
  byCategory: Record<string, { count: number; totalMu: number; total: number }>;
}

export function summarizeExpensesByCurrency(
  rows: ReadonlyArray<
    Pick<
      ExpenseRow,
      'currencyCode' | 'amountMu' | 'taxMu' | 'category' | 'isBillable' | 'rebilledInvoiceId' | 'receiptStorageKey'
    > &
      Partial<Pick<ExpenseRow, 'isContractorPayment' | 'deductibility'>>
  >
): Record<string, ExpenseCurrencySummary> {
  const map: Record<string, ExpenseCurrencySummary> = {};
  for (const r of rows) {
    const cc = r.currencyCode.trim().toUpperCase() || 'USD';
    let entry = map[cc];
    if (!entry) {
      entry = {
        currencyCode: cc,
        count: 0,
        totalMu: 0,
        total: 0,
        deductibleTotalMu: 0,
        deductibleTotal: 0,
        contractorCount: 0,
        contractorTotalMu: 0,
        contractorTotal: 0,
        taxMu: 0,
        tax: 0,
        billableUnbilledCount: 0,
        billableUnbilledMu: 0,
        billableUnbilled: 0,
        receiptCount: 0,
        byCategory: {},
      };
      map[cc] = entry;
    }
    const deductibility = normalizeExpenseDeductibility(r.deductibility);
    entry.count += 1;
    entry.totalMu += r.amountMu;
    entry.deductibleTotalMu += computeDeductibleAmountMu(r.amountMu, deductibility);
    if (r.isContractorPayment) {
      entry.contractorCount += 1;
      entry.contractorTotalMu += r.amountMu;
    }
    entry.taxMu += r.taxMu;
    if (r.isBillable && !r.rebilledInvoiceId) {
      entry.billableUnbilledCount += 1;
      entry.billableUnbilledMu += r.amountMu;
    }
    if (r.receiptStorageKey) {
      entry.receiptCount += 1;
    }
    const cat = r.category || 'Other';
    const catBucket = entry.byCategory[cat] ?? { count: 0, totalMu: 0, total: 0 };
    catBucket.count += 1;
    catBucket.totalMu += r.amountMu;
    entry.byCategory[cat] = catBucket;
  }

  for (const [cc, entry] of Object.entries(map)) {
    entry.total = fromMinorUnits(entry.totalMu, cc);
    entry.deductibleTotal = fromMinorUnits(entry.deductibleTotalMu, cc);
    entry.contractorTotal = fromMinorUnits(entry.contractorTotalMu, cc);
    entry.tax = fromMinorUnits(entry.taxMu, cc);
    entry.billableUnbilled = fromMinorUnits(entry.billableUnbilledMu, cc);
    for (const cat of Object.values(entry.byCategory)) {
      cat.total = fromMinorUnits(cat.totalMu, cc);
    }
  }
  return map;
}

export async function summarizeWorkspaceExpensesByCurrencyInPeriod(
  db: DbOrTx,
  organizationId: string,
  fromDate: string | null,
  toDate: string | null
): Promise<Record<string, ExpenseCurrencySummary>> {
  const conditions = [eq(schema.expenses.organizationId, organizationId)];
  if (fromDate) {
    conditions.push(gte(schema.expenses.expenseDate, fromDate));
  }
  if (toDate) {
    conditions.push(lte(schema.expenses.expenseDate, toDate));
  }

  const isRebilledExpr = sql<boolean>`${schema.expenses.rebilledInvoiceId} IS NOT NULL`;
  const hasReceiptExpr = sql<boolean>`${schema.expenses.receiptStorageKey} IS NOT NULL`;

  const groupedRows = await db
    .select({
      currencyCode: schema.expenses.currencyCode,
      category: schema.expenses.category,
      deductibility: schema.expenses.deductibility,
      isContractorPayment: schema.expenses.isContractorPayment,
      isBillable: schema.expenses.isBillable,
      isRebilled: isRebilledExpr,
      hasReceipt: hasReceiptExpr,
      rowCount: sql<number>`COUNT(*)::int`,
      sumAmountMu: sql<string | number>`COALESCE(SUM(${schema.expenses.amountMu}), 0)::bigint`,
      sumTaxMu: sql<string | number>`COALESCE(SUM(${schema.expenses.taxMu}), 0)::bigint`,
      sumDeductibleMu: sql<string | number>`COALESCE(SUM(CASE WHEN ${schema.expenses.deductibility} = 'no' THEN 0 WHEN ${schema.expenses.deductibility} = '50_meals' THEN ROUND(GREATEST(0, ${schema.expenses.amountMu}) / 2.0)::bigint ELSE GREATEST(0, ${schema.expenses.amountMu}) END), 0)::bigint`,
    })
    .from(schema.expenses)
    .where(and(...conditions))
    .groupBy(
      schema.expenses.currencyCode,
      schema.expenses.category,
      schema.expenses.deductibility,
      schema.expenses.isContractorPayment,
      schema.expenses.isBillable,
      isRebilledExpr,
      hasReceiptExpr
    );

  const map: Record<string, ExpenseCurrencySummary> = {};
  for (const r of groupedRows) {
    const cc = r.currencyCode.trim().toUpperCase() || 'USD';
    let entry = map[cc];
    if (!entry) {
      entry = {
        currencyCode: cc,
        count: 0,
        totalMu: 0,
        total: 0,
        deductibleTotalMu: 0,
        deductibleTotal: 0,
        contractorCount: 0,
        contractorTotalMu: 0,
        contractorTotal: 0,
        taxMu: 0,
        tax: 0,
        billableUnbilledCount: 0,
        billableUnbilledMu: 0,
        billableUnbilled: 0,
        receiptCount: 0,
        byCategory: {},
      };
      map[cc] = entry;
    }

    const rowCount = Math.max(0, Math.round(Number(r.rowCount ?? 0)));
    const amountMu = Math.max(0, Math.round(Number(r.sumAmountMu ?? 0)));
    const taxMu = Math.max(0, Math.round(Number(r.sumTaxMu ?? 0)));
    const deductibleMu = Math.max(0, Math.round(Number(r.sumDeductibleMu ?? 0)));

    entry.count += rowCount;
    entry.totalMu += amountMu;
    entry.deductibleTotalMu += deductibleMu;
    if (r.isContractorPayment) {
      entry.contractorCount += rowCount;
      entry.contractorTotalMu += amountMu;
    }
    entry.taxMu += taxMu;
    if (r.isBillable && !r.isRebilled) {
      entry.billableUnbilledCount += rowCount;
      entry.billableUnbilledMu += amountMu;
    }
    if (r.hasReceipt) {
      entry.receiptCount += rowCount;
    }

    const cat = r.category || 'Other';
    const catBucket = entry.byCategory[cat] ?? { count: 0, totalMu: 0, total: 0 };
    catBucket.count += rowCount;
    catBucket.totalMu += amountMu;
    entry.byCategory[cat] = catBucket;
  }

  for (const [cc, entry] of Object.entries(map)) {
    entry.total = fromMinorUnits(entry.totalMu, cc);
    entry.deductibleTotal = fromMinorUnits(entry.deductibleTotalMu, cc);
    entry.contractorTotal = fromMinorUnits(entry.contractorTotalMu, cc);
    entry.tax = fromMinorUnits(entry.taxMu, cc);
    entry.billableUnbilled = fromMinorUnits(entry.billableUnbilledMu, cc);
    for (const cat of Object.values(entry.byCategory)) {
      cat.total = fromMinorUnits(cat.totalMu, cc);
    }
  }
  return map;
}

export async function rebillExpensesToInvoice(
  db: AppDb,
  ctx: OrgContext,
  expenseIds: string[]
): Promise<{ invoiceId: string; invoiceNumber: string }> {
  const uniqueIds = Array.from(new Set(expenseIds));
  if (uniqueIds.length === 0) {
    throw new ApiError(400, 'validation_error', 'Select at least one expense to rebill.');
  }
  if (uniqueIds.length > 100) {
    throw new ApiError(400, 'validation_error', 'Cannot rebill more than 100 expenses at once.');
  }

  return db.transaction(async (tx) => {
    const scoped = withOrgScope(ctx.organization.id, tx);
    const lockedOrg = await scoped.lockOrgForUpdate();
    if (!lockedOrg) {
      throw new ApiError(404, 'not_found', 'Workspace not found.');
    }
    const effectivePlan = getEffectivePlan(lockedOrg);
    if (!getEntitlements(effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Rebilling expenses requires a Pro or Business plan.'
      );
    }
    if (effectivePlan === 'free') {
      const invoiceCount = await scoped.countInvoices();
      if (invoiceCount >= FREE_CLOUD_LIMITS.maxInvoices) {
        throw planLimitError('invoices', invoiceCount, FREE_CLOUD_LIMITS.maxInvoices);
      }
    }
    const rows = await tx
      .select()
      .from(schema.expenses)
      .where(
        and(
          eq(schema.expenses.organizationId, ctx.organization.id),
          inArray(schema.expenses.id, uniqueIds)
        )
      )
      .orderBy(asc(schema.expenses.expenseDate), asc(schema.expenses.createdAt))
      .for('update');

    if (rows.length !== uniqueIds.length) {
      throw new ApiError(404, 'not_found', 'One or more selected expenses were not found.');
    }

    for (const row of rows) {
      if (row.rebilledInvoiceId) {
        throw new ApiError(
          409,
          'conflict',
          `Expense "${row.vendor}" has already been rebilled to an invoice.`
        );
      }
      if (!row.isBillable) {
        throw new ApiError(
          400,
          'validation_error',
          `Expense "${row.vendor}" is not marked as billable to a client.`
        );
      }
    }

    const clientIds = new Set(rows.map((r) => r.clientId));
    if (clientIds.size !== 1 || !rows[0].clientId) {
      throw new ApiError(
        400,
        'validation_error',
        'All rebilled expenses must be assigned to the same client.'
      );
    }
    const clientId = rows[0].clientId;

    const currencies = new Set(rows.map((r) => r.currencyCode.trim().toUpperCase()));
    if (currencies.size !== 1) {
      throw new ApiError(
        400,
        'validation_error',
        'All rebilled expenses must share the same currency.'
      );
    }
    const currencyCode = rows[0].currencyCode.trim().toUpperCase() || 'USD';

    const [client] = await tx
      .select()
      .from(schema.clients)
      .where(
        and(
          eq(schema.clients.organizationId, ctx.organization.id),
          eq(schema.clients.id, clientId)
        )
      )
      .limit(1);
    if (!client) {
      throw new ApiError(404, 'not_found', 'Assigned client was not found.');
    }

    const defaultProfile = await scoped.getDefaultProfile();
    const prefix = (defaultProfile?.invoiceNumberPrefix || 'INV-').trim() || 'INV-';
    const invoiceNumber = await scoped.computeNextInvoiceNumber(prefix);

    const todayIso = new Date().toISOString().slice(0, 10);
    const paymentTerms = defaultProfile?.defaultPaymentTerms || 'Net 15 Days';
    const dueDate = computeDueDate(todayIso, paymentTerms);
    const totalMu = rows.reduce((sum, r) => sum + Math.max(0, r.amountMu), 0);
    const currencySymbol = resolveCurrencySymbol(
      currencyCode,
      undefined,
      defaultProfile?.defaultCurrencySymbol || '$'
    );

    const [newInvoice] = await tx
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        businessProfileId: defaultProfile?.id ?? null,
        clientId: client.id,
        invoiceNumber,
        publicToken: generatePublicToken(),
        status: 'Draft',
        issueDate: todayIso,
        dueDate,
        paymentTerms,
        currencyCode,
        currencySymbol,
        templateStyle: (defaultProfile?.defaultTemplateStyle || 'classic') as typeof schema.invoices.$inferInsert.templateStyle,
        invoiceLanguage: defaultProfile?.defaultInvoiceLanguage?.trim() || 'en',
        clientSnapshot: {
          name: client.name,
          ...(client.company ? { company: client.company } : {}),
          ...(client.email ? { email: client.email } : {}),
          ...(client.phone ? { phone: client.phone } : {}),
          ...(client.taxId ? { taxId: client.taxId } : {}),
          address: client.address || '',
        },
        issuerSnapshot: {
          name: defaultProfile?.name || '',
          ownerName: defaultProfile?.ownerName || '',
          email: defaultProfile?.email || '',
          phone: defaultProfile?.phone || '',
          website: defaultProfile?.website || '',
          address: defaultProfile?.address || '',
          ...(defaultProfile?.taxId ? { taxId: defaultProfile.taxId } : {}),
          documentType: 'invoice',
        },
        projectTitle: 'Reimbursable Expenses',
        subtotalMu: totalMu,
        discountTotalMu: 0,
        taxableSubtotalMu: 0,
        taxTotalMu: 0,
        grandTotalMu: totalMu,
        amountPaidMu: 0,
        balanceDueMu: totalMu,
        notes: 'Reimbursable expenses billed at cost.',
        paymentInstructions: defaultProfile?.defaultNotes || '',
        paymentLink: defaultProfile?.defaultPaymentLink || '',
        terms: defaultProfile?.defaultTerms || '',
      })
      .returning();

    await tx.insert(schema.invoiceLineItems).values(
      rows.map((exp, idx) => ({
        organizationId: ctx.organization.id,
        invoiceId: newInvoice.id,
        position: idx,
        description: `${exp.vendor} — ${exp.category} (${exp.expenseDate})`,
        quantityMilli: 1000,
        unitType: 'item',
        unitPriceMu: exp.amountMu,
        discountMu: 0,
        taxable: false,
      }))
    );

    const updated = await tx
      .update(schema.expenses)
      .set({ rebilledInvoiceId: newInvoice.id, updatedAt: new Date() })
      .where(
        and(
          eq(schema.expenses.organizationId, ctx.organization.id),
          inArray(schema.expenses.id, uniqueIds),
          isNull(schema.expenses.rebilledInvoiceId)
        )
      )
      .returning({ id: schema.expenses.id });

    if (updated.length !== uniqueIds.length) {
      throw new ApiError(409, 'conflict', 'One or more expenses were already rebilled.');
    }

    await writeAuditLog(
      {
        organizationId: ctx.organization.id,
        actorUserId: ctx.user.id,
        actorType: 'user',
        actorRole: ctx.role,
        action: 'expense.rebilled',
        entityType: 'invoice',
        entityId: newInvoice.id,
        diff: {
          invoiceNumber,
          expenseIds: uniqueIds,
          totalMu,
          currencyCode,
        },
      },
      tx
    );

    return { invoiceId: newInvoice.id, invoiceNumber };
  });
}

export function encodeExpenseAmounts(
  amount: number,
  tax: number,
  currencyCode: string
): { amountMu: number; taxMu: number } {
  const cc = currencyCode.trim().toUpperCase() || 'USD';
  const amountMu = toMinorUnits(amount, cc);
  const taxMu = toMinorUnits(tax, cc);
  if (amountMu <= 0) {
    throw new ApiError(
      400,
      'validation_error',
      `Amount must be at least 1 minor unit in ${cc}.`
    );
  }
  if (taxMu > amountMu) {
    throw new ApiError(
      400,
      'validation_error',
      'Tax paid cannot exceed total expense amount.'
    );
  }
  return { amountMu, taxMu };
}
