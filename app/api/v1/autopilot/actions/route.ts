import { desc, eq } from 'drizzle-orm';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { ApiError, handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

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
      key: `autopilot-actions:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const db = getDb();

    const actions = await db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.organizationId, ctx.organization.id))
      .orderBy(desc(schema.agentActions.createdAt))
      .limit(100);

    return jsonNoStore({ actions });
  } catch (err) {
    return handleApiError(err);
  }
}
