import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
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

const ResolveThreadSchema = z.object({
  status: z.enum(['resolved', 'ignored', 'open']).optional().default('resolved'),
  resumeReminders: z.boolean().optional().default(false),
  replyAction: z.enum(['none', 'sent', 'dismissed']).optional().default('none'),
  messageId: z.string().uuid().optional(),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    const { id } = await context.params;
    const threadId = parseUuidParam(id);
    const rawBody = await req.text();
    let input: z.infer<typeof ResolveThreadSchema> = {
      status: 'resolved',
      resumeReminders: false,
      replyAction: 'none',
      messageId: undefined,
    };
    if (rawBody.trim().length > 0) {
      if (Buffer.byteLength(rawBody, 'utf8') > 4_000) {
        throw new ApiError(413, 'payload_too_large', 'Request payload is too large.');
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        throw new ApiError(400, 'validation_error', 'Request body must be valid JSON.');
      }
      input = ResolveThreadSchema.parse(parsedJson);
    }

    const db = getDb();
    const now = new Date();

    const updated = await db.transaction(async (tx) => {
      const [thread] = await tx
        .select()
        .from(schema.arInboxThreads)
        .where(
          and(
            eq(schema.arInboxThreads.organizationId, ctx.organization.id),
            eq(schema.arInboxThreads.id, threadId)
          )
        )
        .for('update')
        .limit(1);

      if (!thread) {
        throw new ApiError(404, 'not_found', 'AR inbox thread not found.');
      }

      const [nextThread] = await tx
        .update(schema.arInboxThreads)
        .set({
          status: input.status,
          autoRemindersPaused: input.resumeReminders ? false : thread.autoRemindersPaused,
          pauseReason: input.resumeReminders ? null : thread.pauseReason,
          updatedAt: now,
        })
        .where(eq(schema.arInboxThreads.id, thread.id))
        .returning();

      if (input.resumeReminders && thread.invoiceId) {
        await tx
          .update(schema.invoices)
          .set({ reminderEnabled: true, updatedAt: now })
          .where(
            and(
              eq(schema.invoices.organizationId, ctx.organization.id),
              eq(schema.invoices.id, thread.invoiceId)
            )
          );
      }

      if (input.replyAction !== 'none' && input.messageId) {
        await tx
          .update(schema.arThreadMessages)
          .set({ replyStatus: input.replyAction })
          .where(
            and(
              eq(schema.arThreadMessages.organizationId, ctx.organization.id),
              eq(schema.arThreadMessages.threadId, thread.id),
              eq(schema.arThreadMessages.id, input.messageId)
            )
          );
      }

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: input.resumeReminders ? 'ar.thread_resolved_resumed' : 'ar.thread_resolved',
          entityType: 'ar_inbox_thread',
          entityId: thread.id,
          diff: {
            status: input.status,
            resumeReminders: input.resumeReminders,
            replyAction: input.replyAction,
          },
          req,
        },
        tx
      );

      return nextThread;
    });

    return jsonNoStore({ thread: updated });
  } catch (err) {
    return handleApiError(err);
  }
}
