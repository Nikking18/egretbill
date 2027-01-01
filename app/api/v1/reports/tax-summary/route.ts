import { and, eq, gte, lte } from 'drizzle-orm';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { summarizeExpensesByCurrency } from '../../../../../lib/server/expenses';
import { handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';
import { buildWorkspaceTaxSummary } from '../../../../../lib/server/taxSummary';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    await enforceRateLimit({
      key: `tax-summary:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const { searchParams } = new URL(req.url);
    const db = await ensureDbReady();

    const summary = await buildWorkspaceTaxSummary(db, ctx.organization.id, {
      taxYear: searchParams.get('taxYear'),
      regime: searchParams.get('regime'),
      from: searchParams.get('from'),
      to: searchParams.get('to'),
      includeDrafts: searchParams.get('includeDrafts') === 'true',
    });

    const expConds = [eq(schema.expenses.organizationId, ctx.organization.id)];
    if (summary.period.startDate) {
      expConds.push(gte(schema.expenses.expenseDate, summary.period.startDate));
    }
    if (summary.period.endDate) {
      expConds.push(lte(schema.expenses.expenseDate, summary.period.endDate));
    }
    const expenseRows = await db
      .select({
        currencyCode: schema.expenses.currencyCode,
        amountMu: schema.expenses.amountMu,
        taxMu: schema.expenses.taxMu,
        category: schema.expenses.category,
        isBillable: schema.expenses.isBillable,
        isContractorPayment: schema.expenses.isContractorPayment,
        deductibility: schema.expenses.deductibility,
        rebilledInvoiceId: schema.expenses.rebilledInvoiceId,
        receiptStorageKey: schema.expenses.receiptStorageKey,
      })
      .from(schema.expenses)
      .where(and(...expConds));

    return jsonNoStore({
      period: summary.period,
      byCurrency: summary.byCurrency,
      expensesByCurrency: summarizeExpensesByCurrency(expenseRows),
      invoiceCount: summary.matchingInvoiceIds.length,
      businessProfileSummary: summary.businessProfileSummary,
      readinessChecks: summary.readinessChecks,
      craGstCliff: summary.craGstCliff,
      exportVolume: summary.exportVolume,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
