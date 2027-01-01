import { getEntitlements } from '../../../../../lib/entitlements';
import { ensureDbReady } from '../../../../../lib/server/db';
import {
  RebillExpensesSchema,
  rebillExpensesToInvoice,
} from '../../../../../lib/server/expenses';
import {
  ApiError,
  assertSameOrigin,
  extractPgErrorCode,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Rebilling expenses requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `expenses-rebill:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, RebillExpensesSchema, 16_000);
    const db = await ensureDbReady();
    const created = await rebillExpensesToInvoice(db, ctx, input.expenseIds);

    return jsonNoStore(
      {
        ok: true,
        invoiceId: created.invoiceId,
        invoiceNumber: created.invoiceNumber,
      },
      201
    );
  } catch (err) {
    if (extractPgErrorCode(err) === '23505') {
      return handleApiError(
        new ApiError(
          409,
          'conflict',
          'Invoice number conflict while rebilling expenses. Please retry.'
        )
      );
    }
    return handleApiError(err);
  }
}
