import { buildBookkeeperOverview } from '../../../../../lib/server/bookkeeperOverview';
import { getDb } from '../../../../../lib/server/db';
import { handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    await enforceRateLimit({
      key: `bookkeeper-overview:${ctx.user.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });
    const db = getDb();
    const overview = await buildBookkeeperOverview(db, {
      userId: ctx.user.id,
      activeOrganizationId: ctx.organization.id,
    });
    return jsonNoStore(overview);
  } catch (err) {
    return handleApiError(err);
  }
}
