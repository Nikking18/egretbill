import { and, eq, gt, inArray, isNull, like } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../../../../lib/server/db';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../../lib/server/http';
import {
  MAX_BANK_CSV_BYTES,
  matchDepositsToOpenInvoices,
  parseBankDepositsCsv,
  parseDepositEmailAlert,
  type OpenInvoiceCandidate,
} from '../../../../../../lib/server/paymentMatcher';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MatchRequestSchema = z.object({
  mode: z.enum(['csv', 'deposit_text']),
  content: z.string().trim().min(5, 'Paste bank CSV rows or a deposit email alert.').max(MAX_BANK_CSV_BYTES),
  defaultCurrency: z.string().trim().length(3).optional(),
});

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Autopilot features require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `reconcile-match:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, MatchRequestSchema, MAX_BANK_CSV_BYTES * 2 + 4_096);
    const db = getDb();
    const profile = await ctx.scoped.getDefaultProfile();
    const defaultCurrency = (input.defaultCurrency || profile?.defaultCurrency || 'USD')
      .trim()
      .toUpperCase();

    const parsed =
      input.mode === 'csv'
        ? parseBankDepositsCsv(input.content, defaultCurrency)
        : {
            ...parseDepositEmailAlert(input.content, defaultCurrency),
            skippedDebitRows: 0,
            detectedHeaders: [] as string[],
          };

    const [openRows, appliedRows] = await Promise.all([
      db
        .select({
          id: schema.invoices.id,
          invoiceNumber: schema.invoices.invoiceNumber,
          status: schema.invoices.status,
          issueDate: schema.invoices.issueDate,
          dueDate: schema.invoices.dueDate,
          currencyCode: schema.invoices.currencyCode,
          balanceDueMu: schema.invoices.balanceDueMu,
          clientId: schema.invoices.clientId,
          clientSnapshot: schema.invoices.clientSnapshot,
        })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, ctx.organization.id),
            inArray(schema.invoices.status, ['Draft', 'Sent', 'Viewed', 'Overdue']),
            isNull(schema.invoices.voidedAt),
            gt(schema.invoices.balanceDueMu, 0)
          )
        ),
      db
        .select({ idempotencyKey: schema.payments.idempotencyKey })
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.organizationId, ctx.organization.id),
            eq(schema.payments.status, 'succeeded'),
            like(schema.payments.idempotencyKey, 'reconcile:%')
          )
        ),
    ]);

    const appliedFingerprints = new Set<string>();
    for (const row of appliedRows) {
      const parts = row.idempotencyKey.split(':');
      if (parts.length >= 3 && parts[0] === 'reconcile' && parts[1]) {
        appliedFingerprints.add(parts[1]);
      }
    }

    const openInvoices: OpenInvoiceCandidate[] = openRows.map((inv) => ({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      currencyCode: inv.currencyCode.trim().toUpperCase() || 'USD',
      balanceDueMu: inv.balanceDueMu,
      clientId: inv.clientId,
      clientName: inv.clientSnapshot?.name || '',
      clientCompany: inv.clientSnapshot?.company || '',
      clientEmail: inv.clientSnapshot?.email || '',
    }));

    const deposits = matchDepositsToOpenInvoices(
      parsed.deposits,
      openInvoices,
      appliedFingerprints
    );

    const exactCount = deposits.filter((d) => d.bucket === 'exact').length;
    const splitOrPartialCount = deposits.filter((d) => d.bucket === 'split_or_partial').length;
    const unmatchedCount = deposits.filter((d) => d.bucket === 'unmatched').length;
    const alreadyAppliedCount = deposits.filter((d) => d.bucket === 'already_applied').length;

    return jsonNoStore({
      deposits,
      openInvoices,
      summary: {
        totalDeposits: deposits.length,
        skippedDebitRows: parsed.skippedDebitRows,
        detectedHeaders: parsed.detectedHeaders,
        exactCount,
        splitOrPartialCount,
        unmatchedCount,
        alreadyAppliedCount,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
