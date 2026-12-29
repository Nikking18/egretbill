import { desc, eq, inArray } from 'drizzle-orm';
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

    const threads = await db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.organizationId, ctx.organization.id))
      .orderBy(desc(schema.arInboxThreads.lastMessageAt))
      .limit(50);

    const threadIds = threads.map((t) => t.id);
    const messages =
      threadIds.length > 0
        ? await db
            .select()
            .from(schema.arThreadMessages)
            .where(inArray(schema.arThreadMessages.threadId, threadIds))
            .orderBy(desc(schema.arThreadMessages.createdAt))
            .limit(200)
        : [];

    const byThread = new Map<string, typeof messages>();
    for (const msg of messages) {
      const list = byThread.get(msg.threadId) ?? [];
      list.push(msg);
      byThread.set(msg.threadId, list);
    }

    return jsonNoStore({
      threads: threads.map((t) => ({
        ...t,
        messages: (byThread.get(t.id) ?? []).slice().reverse(),
      })),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
