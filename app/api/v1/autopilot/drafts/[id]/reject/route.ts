import { and, eq } from 'drizzle-orm';
import { getDb } from '../../../../../../../lib/server/db';
import * as schema from '../../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
} from '../../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { requireOrgContext } from '../../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    const { id } = await context.params;
    const draftId = parseUuidParam(id);
    const db = getDb();

    const [updated] = await db
      .update(schema.inboundDrafts)
      .set({ reviewStatus: 'rejected', updatedAt: new Date() })
      .where(
        and(
          eq(schema.inboundDrafts.organizationId, ctx.organization.id),
          eq(schema.inboundDrafts.id, draftId),
          eq(schema.inboundDrafts.reviewStatus, 'pending')
        )
      )
      .returning();

    if (!updated) {
      throw new ApiError(404, 'not_found', 'Pending draft not found.');
    }
    return jsonNoStore({ draft: updated });
  } catch (err) {
    return handleApiError(err);
  }
}
