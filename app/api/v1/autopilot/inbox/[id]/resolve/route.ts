import { and, desc, eq, gte, inArray, isNull, ne, notInArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { UUID_RE } from '../../../../../../../lib/types';
import { utcIsoDate } from '../../../../../../../lib/server/arAutomation';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
import { getDb } from '../../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../../lib/server/db/orgScope';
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

function extractPauseActionThreadId(act: {
  entityType: string | null;
  entityId: string | null;
  undoPayloadJson: unknown;
}): string | null {
  const undoObj = (act.undoPayloadJson ?? null) as { threadId?: unknown } | null;
  if (typeof undoObj?.threadId === 'string' && UUID_RE.test(undoObj.threadId)) {
    return undoObj.threadId;
  }
  if (
    act.entityType === 'ar_inbox_thread' &&
    typeof act.entityId === 'string' &&
    UUID_RE.test(act.entityId)
  ) {
    return act.entityId;
  }
  return null;
}

function isOtherPauseActionActive(
  act: {
    actionType: string;
    entityType: string | null;
    entityId: string | null;
    undoPayloadJson: unknown;
    evidenceRefsJson: unknown;
  },
  otherThreadMap: Map<
    string,
    { status: string; snoozedUntil: string | null; autoRemindersPaused: boolean }
  >,
  todayIso: string
): boolean {
  const threadId = extractPauseActionThreadId(act);
  const linkedThread = threadId ? otherThreadMap.get(threadId) : undefined;
  const isSnoozeAction =
    act.actionType === 'ar.payment_sent_snooze' ||
    act.actionType === 'ar.client_hub_snooze';
  const undoObj = (act.undoPayloadJson ?? null) as {
    appliedSnoozeUntil?: unknown;
  } | null;
  const evidenceObj = (act.evidenceRefsJson ?? null) as {
    snoozedUntil?: unknown;
  } | null;
  const payloadSnoozeUntil = isSnoozeAction
    ? typeof undoObj?.appliedSnoozeUntil === 'string' && undoObj.appliedSnoozeUntil.trim()
      ? undoObj.appliedSnoozeUntil.trim()
      : typeof evidenceObj?.snoozedUntil === 'string' && evidenceObj.snoozedUntil.trim()
        ? evidenceObj.snoozedUntil.trim()
        : null
    : null;

  if (
    linkedThread &&
    (linkedThread.status === 'resolved' || linkedThread.status === 'ignored')
  ) {
    const effectiveSnoozeUntil = linkedThread.snoozedUntil ?? payloadSnoozeUntil;
    if (
      !linkedThread.autoRemindersPaused &&
      (!effectiveSnoozeUntil || effectiveSnoozeUntil < todayIso)
    ) {
      return false;
    }
    return true;
  }

  if (isSnoozeAction) {
    if (linkedThread) {
      if (linkedThread.status === 'snoozed') {
        const effectiveSnoozeUntil = linkedThread.snoozedUntil ?? payloadSnoozeUntil;
        if (!effectiveSnoozeUntil || effectiveSnoozeUntil < todayIso) {
          return false;
        }
      } else if (
        linkedThread.status === 'open' &&
        !linkedThread.autoRemindersPaused
      ) {
        const effectiveSnoozeUntil = linkedThread.snoozedUntil ?? payloadSnoozeUntil;
        if (effectiveSnoozeUntil && effectiveSnoozeUntil < todayIso) {
          return false;
        }
      }
    } else if (payloadSnoozeUntil && payloadSnoozeUntil < todayIso) {
      return false;
    }
  }

  return true;
}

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

    if (input.resumeReminders) {
      assertPermission(ctx, 'invoice:send');
    }

    const db = getDb();
    const now = new Date();

    const updated = await db.transaction(async (tx) => {
      await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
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
        const candidateIds = new Set<string>();
        if (thread.invoiceId) {
          candidateIds.add(thread.invoiceId);
        }
        const shouldResumeAllClientInvoices =
          Boolean(thread.clientId) && thread.pauseReason === 'client_hub_message';
        if (shouldResumeAllClientInvoices && thread.clientId) {
          const clientOpenRows = await tx
            .select({ id: schema.invoices.id })
            .from(schema.invoices)
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                eq(schema.invoices.clientId, thread.clientId),
                isNull(schema.invoices.voidedAt),
                ne(schema.invoices.status, 'Paid'),
                ne(schema.invoices.status, 'Cancelled')
              )
            );
          for (const row of clientOpenRows) {
            candidateIds.add(row.id);
          }
        }
        const activePauseActions = await tx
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
                'ar.client_hub_snooze',
              ]),
              eq(schema.agentActions.status, 'executed')
            )
          )
          .orderBy(desc(schema.agentActions.createdAt));

        const reversedActionIds: string[] = [];
        for (const act of activePauseActions) {
          reversedActionIds.push(act.id);
          const ids = (act.undoPayloadJson as { resumeInvoiceIds?: unknown } | null)
            ?.resumeInvoiceIds;
          if (Array.isArray(ids)) {
            for (const rawId of ids) {
              if (typeof rawId === 'string' && UUID_RE.test(rawId)) {
                candidateIds.add(rawId);
              }
            }
          }
        }
        const allCandidates = Array.from(candidateIds);
        if (allCandidates.length > 0) {
          const todayIso = utcIsoDate(now);
          const [coveringThreads, otherPauseActions, candidateInvoices] = await Promise.all([
            tx
              .select({
                invoiceId: schema.arInboxThreads.invoiceId,
                status: schema.arInboxThreads.status,
                snoozedUntil: schema.arInboxThreads.snoozedUntil,
                autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
              })
              .from(schema.arInboxThreads)
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  ne(schema.arInboxThreads.id, thread.id),
                  inArray(schema.arInboxThreads.invoiceId, allCandidates),
                  or(
                    inArray(schema.arInboxThreads.status, ['open', 'disputed']),
                    and(
                      eq(schema.arInboxThreads.status, 'snoozed'),
                      gte(schema.arInboxThreads.snoozedUntil, todayIso)
                    ),
                    and(
                      ne(schema.arInboxThreads.status, 'resolved'),
                      ne(schema.arInboxThreads.status, 'ignored'),
                      eq(schema.arInboxThreads.autoRemindersPaused, true)
                    )
                  )
                )
              ),
            tx
              .select({
                id: schema.agentActions.id,
                actionType: schema.agentActions.actionType,
                entityType: schema.agentActions.entityType,
                entityId: schema.agentActions.entityId,
                undoPayloadJson: schema.agentActions.undoPayloadJson,
                evidenceRefsJson: schema.agentActions.evidenceRefsJson,
              })
              .from(schema.agentActions)
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(schema.agentActions.status, 'executed'),
                  inArray(schema.agentActions.actionType, [
                    'ar.auto_pause_on_reply',
                    'ar.payment_sent_snooze',
                    'ar.client_hub_snooze',
                  ]),
                  ...(reversedActionIds.length > 0
                    ? [notInArray(schema.agentActions.id, reversedActionIds)]
                    : [])
                )
              ),
            tx
              .select({
                id: schema.invoices.id,
                clientId: schema.invoices.clientId,
              })
              .from(schema.invoices)
              .where(
                and(
                  eq(schema.invoices.organizationId, ctx.organization.id),
                  inArray(schema.invoices.id, allCandidates)
                )
              ),
          ]);
          const otherThreadIds = Array.from(
            new Set(
              otherPauseActions
                .map((act) => extractPauseActionThreadId(act))
                .filter((tid): tid is string => tid !== null)
            )
          );
          const otherThreadMap = new Map<
            string,
            { status: string; snoozedUntil: string | null; autoRemindersPaused: boolean }
          >();
          if (otherThreadIds.length > 0) {
            const linkedThreads = await tx
              .select({
                id: schema.arInboxThreads.id,
                status: schema.arInboxThreads.status,
                snoozedUntil: schema.arInboxThreads.snoozedUntil,
                autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
              })
              .from(schema.arInboxThreads)
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  inArray(schema.arInboxThreads.id, otherThreadIds)
                )
              );
            for (const lt of linkedThreads) {
              otherThreadMap.set(lt.id, lt);
            }
          }
          const enableBlockedIds = new Set<string>();
          const unsnoozeBlockedIds = new Set<string>();
          for (const t of coveringThreads) {
            if (typeof t.invoiceId !== 'string') continue;
            if (
              t.status === 'open' ||
              t.status === 'disputed' ||
              t.autoRemindersPaused === true
            ) {
              enableBlockedIds.add(t.invoiceId);
            }
            if (
              t.status === 'open' ||
              t.status === 'disputed' ||
              (t.status === 'snoozed' &&
                t.snoozedUntil !== null &&
                t.snoozedUntil >= todayIso)
            ) {
              unsnoozeBlockedIds.add(t.invoiceId);
            }
          }
          for (const otherAct of otherPauseActions) {
            if (!isOtherPauseActionActive(otherAct, otherThreadMap, todayIso)) {
              continue;
            }
            const otherIds = (
              otherAct.undoPayloadJson as { resumeInvoiceIds?: unknown } | null
            )?.resumeInvoiceIds;
            if (Array.isArray(otherIds)) {
              for (const rawId of otherIds) {
                if (typeof rawId === 'string' && UUID_RE.test(rawId)) {
                  enableBlockedIds.add(rawId);
                  unsnoozeBlockedIds.add(rawId);
                }
              }
            }
          }
          const candidateInvoicesByClient = new Map<string, string[]>();
          for (const invRow of candidateInvoices) {
            if (!invRow.clientId) continue;
            const list = candidateInvoicesByClient.get(invRow.clientId);
            if (list) list.push(invRow.id);
            else candidateInvoicesByClient.set(invRow.clientId, [invRow.id]);
          }
          const candidateClientIds = Array.from(candidateInvoicesByClient.keys());
          if (candidateClientIds.length > 0) {
            const clientHubThreads = await tx
              .select({
                clientId: schema.arInboxThreads.clientId,
                status: schema.arInboxThreads.status,
                snoozedUntil: schema.arInboxThreads.snoozedUntil,
                autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
              })
              .from(schema.arInboxThreads)
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  ne(schema.arInboxThreads.id, thread.id),
                  eq(schema.arInboxThreads.pauseReason, 'client_hub_message'),
                  inArray(schema.arInboxThreads.clientId, candidateClientIds),
                  or(
                    inArray(schema.arInboxThreads.status, ['open', 'disputed']),
                    and(
                      eq(schema.arInboxThreads.status, 'snoozed'),
                      gte(schema.arInboxThreads.snoozedUntil, todayIso)
                    ),
                    and(
                      ne(schema.arInboxThreads.status, 'resolved'),
                      ne(schema.arInboxThreads.status, 'ignored'),
                      eq(schema.arInboxThreads.autoRemindersPaused, true)
                    )
                  )
                )
              );
            for (const ct of clientHubThreads) {
              if (!ct.clientId) continue;
              const invIdsForClient = candidateInvoicesByClient.get(ct.clientId) ?? [];
              const blocksEnable =
                ct.status === 'open' ||
                ct.status === 'disputed' ||
                ct.autoRemindersPaused === true;
              const blocksUnsnooze =
                ct.status === 'open' ||
                ct.status === 'disputed' ||
                (ct.status === 'snoozed' &&
                  ct.snoozedUntil !== null &&
                  ct.snoozedUntil >= todayIso);
              for (const invId of invIdsForClient) {
                if (blocksEnable) enableBlockedIds.add(invId);
                if (blocksUnsnooze) unsnoozeBlockedIds.add(invId);
              }
            }
          }
          const enableAndUnsnoozeIds = allCandidates.filter(
            (invId) => !enableBlockedIds.has(invId) && !unsnoozeBlockedIds.has(invId)
          );
          const enableOnlyIds = allCandidates.filter(
            (invId) => !enableBlockedIds.has(invId) && unsnoozeBlockedIds.has(invId)
          );
          const unsnoozeOnlyIds = allCandidates.filter(
            (invId) => enableBlockedIds.has(invId) && !unsnoozeBlockedIds.has(invId)
          );

          const baseActiveInvoiceFilter = (ids: string[]) =>
            and(
              eq(schema.invoices.organizationId, ctx.organization.id),
              inArray(schema.invoices.id, ids),
              isNull(schema.invoices.voidedAt),
              ne(schema.invoices.status, 'Paid'),
              ne(schema.invoices.status, 'Cancelled')
            );

          if (enableAndUnsnoozeIds.length > 0) {
            await tx
              .update(schema.invoices)
              .set({ reminderEnabled: true, reminderSnoozedUntil: null, updatedAt: now })
              .where(baseActiveInvoiceFilter(enableAndUnsnoozeIds));
          }
          if (enableOnlyIds.length > 0) {
            await tx
              .update(schema.invoices)
              .set({ reminderEnabled: true, updatedAt: now })
              .where(baseActiveInvoiceFilter(enableOnlyIds));
          }
          if (unsnoozeOnlyIds.length > 0) {
            await tx
              .update(schema.invoices)
              .set({ reminderSnoozedUntil: null, updatedAt: now })
              .where(baseActiveInvoiceFilter(unsnoozeOnlyIds));
          }
        }
        if (reversedActionIds.length > 0) {
          await tx
            .update(schema.agentActions)
            .set({ status: 'undone' })
            .where(
              and(
                eq(schema.agentActions.organizationId, ctx.organization.id),
                inArray(schema.agentActions.id, reversedActionIds),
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
