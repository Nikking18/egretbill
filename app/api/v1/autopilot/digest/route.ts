import { getDb } from '../../../../../lib/server/db';
import { handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { requireOrgContext } from '../../../../../lib/server/session';
import { buildWeeklyCashDigest } from '../../../../../lib/server/weeklyDigest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    const db = getDb();
    const digest = await buildWeeklyCashDigest(db, ctx.organization.id);
    return jsonNoStore({ digest });
  } catch (err) {
    return handleApiError(err);
  }
}
