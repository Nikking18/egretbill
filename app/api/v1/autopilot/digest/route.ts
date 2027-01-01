import { getDb } from '../../../../../lib/server/db';
import { ApiError, handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';
import { buildWeeklyCashDigest } from '../../../../../lib/server/weeklyDigest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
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
      key: `autopilot-digest:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const db = getDb();
    const digest = await buildWeeklyCashDigest(db, ctx.organization.id);
    return jsonNoStore({ digest });
  } catch (err) {
    return handleApiError(err);
  }
}
