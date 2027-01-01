import { and, desc, eq, gte, ilike, inArray, lte, or } from 'drizzle-orm';
import { getEntitlements } from '../../../../lib/entitlements';
import { writeAuditLog } from '../../../../lib/server/audit';
import { ensureDbReady } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import {
  encodeExpenseAmounts,
  ExpenseCreateSchema,
  serializeExpense,
  summarizeExpensesByCurrency,
} from '../../../../lib/server/expenses';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
} from '../../../../lib/server/http';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';
import { resolveTaxPeriodFilter } from '../../../../lib/server/taxSummary';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');

    if (!getEntitlements(ctx.effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Simple Expense & Receipt Log requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `expenses-read:${ctx.organization.id}`,
      limit: 240,
      windowSeconds: 60,
      req,
    });

    const { searchParams } = new URL(req.url);
    const category = searchParams.get('category')?.trim();
    const clientId = searchParams.get('clientId')?.trim();
    const currency = searchParams.get('currency')?.trim().toUpperCase();
    const billableOnly = searchParams.get('billableOnly') === 'true';
    const contractorOnly = searchParams.get('contractorOnly') === 'true';
    const q = searchParams.get('q')?.trim();

    const period = resolveTaxPeriodFilter({
      taxYear: searchParams.get('taxYear'),
      regime: searchParams.get('regime'),
      from: searchParams.get('from'),
      to: searchParams.get('to'),
    });

    const db = await ensureDbReady();
    const conditions = [eq(schema.expenses.organizationId, ctx.organization.id)];
    if (period.startDate) {
      conditions.push(gte(schema.expenses.expenseDate, period.startDate));
    }
    if (period.endDate) {
      conditions.push(lte(schema.expenses.expenseDate, period.endDate));
    }
    if (category && category !== 'all') {
      conditions.push(eq(schema.expenses.category, category));
    }
    if (clientId && clientId !== 'all') {
      conditions.push(eq(schema.expenses.clientId, parseUuidParam(clientId)));
    }
    if (currency && currency !== 'ALL' && /^[A-Z]{3}$/.test(currency)) {
      conditions.push(eq(schema.expenses.currencyCode, currency));
    }
    if (billableOnly) {
      conditions.push(eq(schema.expenses.isBillable, true));
    }
    if (contractorOnly) {
      conditions.push(eq(schema.expenses.isContractorPayment, true));
    }
    if (q) {
      if (q.length > 200) {
        throw new ApiError(400, 'validation_error', 'Search query must be 200 characters or fewer.');
      }
      const escaped = q.replace(/[%_\\]/g, (m) => `\\${m}`);
      const pattern = `%${escaped}%`;
      const searchCond = or(
        ilike(schema.expenses.vendor, pattern),
        ilike(schema.expenses.description, pattern),
        ilike(schema.expenses.category, pattern)
      );
      if (searchCond) conditions.push(searchCond);
    }

    const [rows, profileRows, distinctCurrencyRows] = await Promise.all([
      db
        .select()
        .from(schema.expenses)
        .where(and(...conditions))
        .orderBy(desc(schema.expenses.expenseDate), desc(schema.expenses.createdAt))
        .limit(500),
      db
        .select({ defaultCurrency: schema.businessProfiles.defaultCurrency })
        .from(schema.businessProfiles)
        .where(eq(schema.businessProfiles.organizationId, ctx.organization.id))
        .limit(1),
      db
        .selectDistinct({ currencyCode: schema.expenses.currencyCode })
        .from(schema.expenses)
        .where(eq(schema.expenses.organizationId, ctx.organization.id))
        .limit(200),
    ]);

    const referencedClientIds = Array.from(
      new Set(rows.map((r) => r.clientId).filter((v): v is string => Boolean(v)))
    );
    const referencedInvoiceIds = Array.from(
      new Set(rows.map((r) => r.rebilledInvoiceId).filter((v): v is string => Boolean(v)))
    );

    const [clients, invRows] = await Promise.all([
      referencedClientIds.length > 0
        ? db
            .select({ id: schema.clients.id, name: schema.clients.name })
            .from(schema.clients)
            .where(
              and(
                eq(schema.clients.organizationId, ctx.organization.id),
                inArray(schema.clients.id, referencedClientIds)
              )
            )
            .limit(500)
        : Promise.resolve([]),
      referencedInvoiceIds.length > 0
        ? db
            .select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber })
            .from(schema.invoices)
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                inArray(schema.invoices.id, referencedInvoiceIds)
              )
            )
            .limit(500)
        : Promise.resolve([]),
    ]);

    const clientMap = new Map(clients.map((c) => [c.id, c.name]));
    const invMap = new Map(invRows.map((i) => [i.id, i.invoiceNumber]));
    const defaultCurrency =
      profileRows[0]?.defaultCurrency?.trim().toUpperCase() || 'USD';
    const availableCurrencies = Array.from(
      new Set(
        distinctCurrencyRows
          .map((r) => r.currencyCode.trim().toUpperCase())
          .filter(Boolean)
      )
    ).sort();

    return jsonNoStore({
      period,
      defaultCurrency,
      availableCurrencies,
      expenses: rows.map((r) =>
        serializeExpense(
          r,
          r.clientId ? clientMap.get(r.clientId) ?? null : null,
          r.rebilledInvoiceId ? invMap.get(r.rebilledInvoiceId) ?? null : null
        )
      ),
      summaryByCurrency: summarizeExpensesByCurrency(rows),
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Simple Expense & Receipt Log requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `expenses-read:${ctx.organization.id}`,
      limit: 240,
      windowSeconds: 60,
      req,
    });

    await enforceRateLimit({
      key: `expenses-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, ExpenseCreateSchema, 16_000);
    const verifiedClientId = await ctx.scoped.assertClientBelongsToOrg(input.clientId ?? null);
    const { amountMu, taxMu } = encodeExpenseAmounts(input.amount, input.tax, input.currencyCode);
    const db = await ensureDbReady();

    const [created] = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(schema.expenses)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          clientId: verifiedClientId,
          expenseDate: input.expenseDate,
          vendor: input.vendor,
          category: input.category,
          description: input.description,
          currencyCode: input.currencyCode,
          amountMu,
          taxMu,
          isBillable: Boolean(input.isBillable),
          isContractorPayment: Boolean(input.isContractorPayment),
          deductibility: input.deductibility,
        })
        .returning();

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'expense.created',
          entityType: 'expense',
          entityId: inserted.id,
          diff: {
            vendor: input.vendor,
            category: input.category,
            amountMu,
            currencyCode: input.currencyCode,
            isContractorPayment: Boolean(input.isContractorPayment),
            deductibility: input.deductibility,
          },
          req,
        },
        tx
      );
      return [inserted];
    });

    return jsonNoStore({ expense: serializeExpense(created) }, 201);
  } catch (err) {
    return handleApiError(err);
  }
}
