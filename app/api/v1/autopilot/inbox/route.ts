import { and, desc, eq, inArray } from 'drizzle-orm';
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
      key: `autopilot-inbox-get:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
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
            .where(
              and(
                eq(schema.arThreadMessages.organizationId, ctx.organization.id),
                inArray(schema.arThreadMessages.threadId, threadIds)
              )
            )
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
