import { desc, eq } from 'drizzle-orm';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { handleApiError, jsonNoStore } from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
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
