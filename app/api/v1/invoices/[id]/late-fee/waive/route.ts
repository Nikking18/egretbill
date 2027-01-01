import { getEffectivePlan, getEntitlements } from '../../../../../../../lib/entitlements';
import { getDb } from '../../../../../../../lib/server/db';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
} from '../../../../../../../lib/server/http';
import { waiveLateFeeOnInvoice } from '../../../../../../../lib/server/lateFees';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:privileged_state');
    await enforceRateLimit({
      key: `late-fee-waive:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const effectivePlan = getEffectivePlan(ctx.organization);
    if (!getEntitlements(effectivePlan).autoLateFees) {
      throw new ApiError(
        403,
        'plan_required',
        'Waiving automatic late fees requires a Pro or Business plan.'
      );
    }

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const result = await waiveLateFeeOnInvoice(
      getDb(),
      ctx.organization.id,
      validId,
      ctx.user.id,
      new Date(),
      ctx.role
    );

    if (!result.waived) {
      if (result.reason === 'not_found') {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }
      throw new ApiError(
        409,
        'conflict',
        result.reason === 'already_waived'
          ? 'This late fee has already been waived.'
          : result.reason === 'voided'
            ? 'Voided invoices cannot be modified.'
            : 'No applied late fee found on this invoice.'
      );
    }

    return jsonNoStore({
      ok: true,
      waivedAmountMu: result.waivedAmountMu,
      status: result.invoice.status,
      grandTotalMu: result.invoice.grandTotalMu,
      balanceDueMu: result.invoice.balanceDueMu,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
