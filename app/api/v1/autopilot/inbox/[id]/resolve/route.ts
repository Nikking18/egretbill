import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { UUID_RE } from '../../../../../../../lib/types';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
import { getDb } from '../../../../../../../lib/server/db';
import * as schema from '../../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
  readRequestTextWithLimit,
} from '../../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../../lib/server/rateLimit';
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
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Autopilot features require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `autopilot-inbox-resolve:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const { id } = await context.params;
    const threadId = parseUuidParam(id);
    const rawBody = await readRequestTextWithLimit(
      req,
      4_000,
      'Request payload is too large.'
    );
    let input: z.infer<typeof ResolveThreadSchema> = {
      status: 'resolved',
      resumeReminders: false,
      replyAction: 'none',
      messageId: undefined,
    };
    if (rawBody.trim().length > 0) {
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
          ...(input.resumeReminders
            ? {
                snoozedUntil: null,
                autoRemindersPaused: false,
                pauseReason: null,
              }
            : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.arInboxThreads.organizationId, ctx.organization.id),
            eq(schema.arInboxThreads.id, thread.id)
          )
        )
        .returning();

      if (input.resumeReminders) {
        if (thread.invoiceId) {
          await tx
            .update(schema.invoices)
            .set({ reminderEnabled: true, reminderSnoozedUntil: null, updatedAt: now })
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                eq(schema.invoices.id, thread.invoiceId)
              )
            );
        }
        const shouldResumeAllClientInvoices =
          Boolean(thread.clientId) && thread.pauseReason === 'client_hub_message';
        if (shouldResumeAllClientInvoices && thread.clientId) {
          await tx
            .update(schema.invoices)
            .set({ reminderEnabled: true, reminderSnoozedUntil: null, updatedAt: now })
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                eq(schema.invoices.clientId, thread.clientId),
                isNull(schema.invoices.voidedAt),
                ne(schema.invoices.status, 'Paid'),
                ne(schema.invoices.status, 'Cancelled')
              )
            );
        }
        if (
          thread.pauseReason === 'Auto-paused on client email reply' ||
          thread.pauseReason === 'client_reported_payment'
        ) {
          const [latestPauseAction] = await tx
            .select({
              id: schema.agentActions.id,
              undoPayloadJson: schema.agentActions.undoPayloadJson,
            })
            .from(schema.agentActions)
            .where(
              and(
                eq(schema.agentActions.organizationId, ctx.organization.id),
                eq(schema.agentActions.entityType, 'ar_inbox_thread'),
                eq(schema.agentActions.entityId, thread.id),
                inArray(schema.agentActions.actionType, [
                  'ar.auto_pause_on_reply',
                  'ar.payment_sent_snooze',
                ]),
                eq(schema.agentActions.status, 'executed')
              )
            )
            .orderBy(desc(schema.agentActions.createdAt))
            .limit(1);
          const resumeIds = new Set<string>();
          const ids = (latestPauseAction?.undoPayloadJson as { resumeInvoiceIds?: unknown } | null)
            ?.resumeInvoiceIds;
          if (Array.isArray(ids)) {
            for (const rawId of ids) {
              if (typeof rawId === 'string' && UUID_RE.test(rawId)) {
                resumeIds.add(rawId);
              }
            }
          }
          if (resumeIds.size > 0) {
            await tx
              .update(schema.invoices)
              .set({ reminderEnabled: true, reminderSnoozedUntil: null, updatedAt: now })
              .where(
                and(
                  eq(schema.invoices.organizationId, ctx.organization.id),
                  inArray(schema.invoices.id, Array.from(resumeIds)),
                  isNull(schema.invoices.voidedAt),
                  ne(schema.invoices.status, 'Paid'),
                  ne(schema.invoices.status, 'Cancelled')
                )
              );
          }
          await tx
            .update(schema.agentActions)
            .set({ status: 'undone' })
            .where(
              and(
                eq(schema.agentActions.organizationId, ctx.organization.id),
                eq(schema.agentActions.entityType, 'ar_inbox_thread'),
                eq(schema.agentActions.entityId, thread.id),
                inArray(schema.agentActions.actionType, [
                  'ar.auto_pause_on_reply',
                  'ar.payment_sent_snooze',
                ]),
                eq(schema.agentActions.status, 'executed')
              )
            );
        }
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

      const auditAction = input.resumeReminders
        ? 'ar.thread_resolved_resumed'
        : input.status === 'open'
          ? 'ar.thread_reopened'
          : 'ar.thread_resolved';

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: auditAction,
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
