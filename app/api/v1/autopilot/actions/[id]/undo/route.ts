import { and, desc, eq, gt, gte, inArray, isNull, ne, or } from 'drizzle-orm';
import { utcIsoDate } from '../../../../../../../lib/server/arAutomation';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
import { getDb, type DbOrTx } from '../../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  isUuid,
  jsonNoStore,
  parseUuidParam,
} from '../../../../../../../lib/server/http';
import { recomputeInvoiceSettlement } from '../../../../../../../lib/server/payments';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { cancelQStashMessage } from '../../../../../../../lib/server/qstash';
import { enforceRateLimit } from '../../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../../lib/server/session';
import { applyUndoToLearnedRules } from '../../../../../../../lib/server/trustDial';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const IRREVERSIBLE_SEND_ACTIONS = new Set([
  'invoice.delayed_send_queued',
  'invoice:send',
  'invoice.sent',
  'invoice.reminder_sent',
  'weekly_digest.sent',
]);

function extractPauseActionThreadId(act: {
  entityType: string | null;
  entityId: string | null;
  undoPayloadJson: unknown;
}): string | null {
  const undoObj = (act.undoPayloadJson ?? null) as { threadId?: unknown } | null;
  if (typeof undoObj?.threadId === 'string' && isUuid(undoObj.threadId)) {
    return undoObj.threadId;
  }
  if (
    act.entityType === 'ar_inbox_thread' &&
    typeof act.entityId === 'string' &&
    isUuid(act.entityId)
  ) {
    return act.entityId;
  }
  return null;
}

async function loadPauseActionThreadMap(
  tx: DbOrTx,
  organizationId: string,
  actions: ReadonlyArray<{
    entityType: string | null;
    entityId: string | null;
    undoPayloadJson: unknown;
  }>
): Promise<
  Map<string, { status: string; snoozedUntil: string | null; autoRemindersPaused: boolean }>
> {
  const threadIds = Array.from(
    new Set(
      actions
        .map((act) => extractPauseActionThreadId(act))
        .filter((tid): tid is string => tid !== null)
    )
  );
  const map = new Map<
    string,
    { status: string; snoozedUntil: string | null; autoRemindersPaused: boolean }
  >();
  if (threadIds.length === 0) return map;
  const rows = await tx
    .select({
      id: schema.arInboxThreads.id,
      status: schema.arInboxThreads.status,
      snoozedUntil: schema.arInboxThreads.snoozedUntil,
      autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
    })
    .from(schema.arInboxThreads)
    .where(
      and(
        eq(schema.arInboxThreads.organizationId, organizationId),
        inArray(schema.arInboxThreads.id, threadIds)
      )
    );
  for (const row of rows) {
    map.set(row.id, row);
  }
  return map;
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

async function applyLearnedRuleUndoInTx(
  tx: DbOrTx,
  organizationId: string,
  policyRuleId: string | null | undefined,
  now: Date
): Promise<boolean> {
  if (!policyRuleId) return false;
  const [policy] = await tx
    .select()
    .from(schema.autopilotPolicies)
    .where(eq(schema.autopilotPolicies.organizationId, organizationId))
    .for('update')
    .limit(1);
  if (!policy) return false;
  const res = applyUndoToLearnedRules(
    policy.learnedRulesJson ?? [],
    policyRuleId,
    now.toISOString()
  );
  await tx
    .update(schema.autopilotPolicies)
    .set({ learnedRulesJson: res.rules, updatedAt: now })
    .where(
      and(
        eq(schema.autopilotPolicies.organizationId, organizationId),
        eq(schema.autopilotPolicies.id, policy.id)
      )
    );
  return res.autoPaused;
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
      key: `autopilot-undo:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });
    const { id } = await context.params;
    const actionId = parseUuidParam(id);

    const db = getDb();
    const now = new Date();

    const txResult = await db.transaction(async (tx) => {
      await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
      const [action] = await tx
        .select()
        .from(schema.agentActions)
        .where(
          and(
            eq(schema.agentActions.organizationId, ctx.organization.id),
            eq(schema.agentActions.id, actionId)
          )
        )
        .for('update')
        .limit(1);

      if (!action) {
        throw new ApiError(404, 'not_found', 'Agent action not found.');
      }
      if (action.status === 'undone' || action.status === 'cancelled') {
        return {
          payload: {
            undone: false,
            irreversible: false,
            autoPausedRule: false,
            message: 'Action was already undone or cancelled.',
          },
          qstashMessageIdToCancel: null as string | null,
        };
      }

      // 1. Queued job -> cancel before execution via Postgres + post-commit QStash cancel
      if (action.status === 'queued') {
        const jobId =
          typeof (action.undoPayloadJson as Record<string, unknown> | null)?.jobId === 'string'
            ? String((action.undoPayloadJson as Record<string, unknown>).jobId)
            : action.entityType === 'autopilot_job'
              ? action.entityId
              : null;

        if (jobId) {
          const [job] = await tx
            .select()
            .from(schema.autopilotJobs)
            .where(
              and(
                eq(schema.autopilotJobs.organizationId, ctx.organization.id),
                eq(schema.autopilotJobs.id, jobId)
              )
            )
            .for('update')
            .limit(1);

          if (!job) {
            throw new ApiError(404, 'not_found', 'Scheduled autopilot job not found.');
          }
          if (job.jobType === 'delayed_invoice_send') {
            assertPermission(ctx, 'invoice:send');
          }

          if (job.status === 'queued') {
            await tx
              .update(schema.autopilotJobs)
              .set({
                status: 'cancelled',
                leaseExpiresAt: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.autopilotJobs.organizationId, ctx.organization.id),
                  eq(schema.autopilotJobs.id, job.id),
                  eq(schema.autopilotJobs.status, 'queued')
                )
              );

            if (job.jobType === 'delayed_invoice_send') {
              const draftId =
                typeof job.payloadJson.draftId === 'string' ? job.payloadJson.draftId : null;
              if (draftId) {
                await tx
                  .update(schema.inboundDrafts)
                  .set({ reviewStatus: 'cancelled', updatedAt: now })
                  .where(
                    and(
                      eq(schema.inboundDrafts.organizationId, ctx.organization.id),
                      eq(schema.inboundDrafts.id, draftId),
                      eq(schema.inboundDrafts.reviewStatus, 'auto_queued')
                    )
                  );
              }
            }

            await tx
              .update(schema.agentActions)
              .set({ status: 'cancelled' })
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(schema.agentActions.entityId, job.id),
                  eq(schema.agentActions.status, 'queued')
                )
              );

            const autoPausedRule = await applyLearnedRuleUndoInTx(
              tx,
              ctx.organization.id,
              action.policyRuleId,
              now
            );

            await writeAuditLog(
              {
                organizationId: ctx.organization.id,
                actorUserId: ctx.user.id,
                actorType: 'user',
                actorRole: ctx.role,
                action: 'autopilot.job_cancelled_before_send',
                entityType: 'autopilot_job',
                entityId: job.id,
                diff: {
                  jobType: job.jobType,
                  qstashCancelled: Boolean(job.qstashMessageId),
                  autoPausedRule,
                },
                req,
              },
              tx
            );

            return {
              payload: {
                undone: true,
                irreversible: false,
                autoPausedRule,
                message: autoPausedRule
                  ? 'Queued send cancelled before delivery and learned rule was auto-paused (2 undos).'
                  : 'Queued send cancelled before delivery.',
              },
              qstashMessageIdToCancel: job.qstashMessageId ?? null,
            };
          }

          if (job.status === 'completed') {
            const autoPausedRule = await applyLearnedRuleUndoInTx(
              tx,
              ctx.organization.id,
              action.policyRuleId,
              now
            );
            await tx
              .update(schema.agentActions)
              .set({ status: 'executed' })
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(schema.agentActions.id, action.id)
                )
              );
            return {
              payload: {
                undone: false,
                irreversible: true,
                autoPausedRule,
                message:
                  'Email already delivered — future automated reminders paused / rule flagged instead.',
              },
              qstashMessageIdToCancel: null,
            };
          }

          if (job.status === 'cancelled') {
            if (job.jobType === 'delayed_invoice_send') {
              const draftId =
                typeof job.payloadJson.draftId === 'string' ? job.payloadJson.draftId : null;
              if (draftId) {
                await tx
                  .update(schema.inboundDrafts)
                  .set({ reviewStatus: 'cancelled', updatedAt: now })
                  .where(
                    and(
                      eq(schema.inboundDrafts.organizationId, ctx.organization.id),
                      eq(schema.inboundDrafts.id, draftId),
                      eq(schema.inboundDrafts.reviewStatus, 'auto_queued')
                    )
                  );
              }
            }
            await tx
              .update(schema.agentActions)
              .set({ status: 'cancelled' })
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(schema.agentActions.id, action.id)
                )
              );
            return {
              payload: {
                undone: false,
                irreversible: false,
                autoPausedRule: false,
                message: 'Scheduled send was already cancelled.',
              },
              qstashMessageIdToCancel: null,
            };
          }

          if (job.status === 'dead_letter') {
            if (job.jobType === 'delayed_invoice_send') {
              const draftId =
                typeof job.payloadJson.draftId === 'string' ? job.payloadJson.draftId : null;
              if (draftId) {
                await tx
                  .update(schema.inboundDrafts)
                  .set({ reviewStatus: 'cancelled', updatedAt: now })
                  .where(
                    and(
                      eq(schema.inboundDrafts.organizationId, ctx.organization.id),
                      eq(schema.inboundDrafts.id, draftId),
                      eq(schema.inboundDrafts.reviewStatus, 'auto_queued')
                    )
                  );
              }
            }
            await tx
              .update(schema.agentActions)
              .set({ status: 'failed' })
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(schema.agentActions.id, action.id)
                )
              );
            return {
              payload: {
                undone: false,
                irreversible: false,
                autoPausedRule: false,
                message: 'Scheduled send failed permanently and will not be delivered.',
              },
              qstashMessageIdToCancel: null,
            };
          }

          return {
            payload: {
              undone: false,
              irreversible: false,
              autoPausedRule: false,
              message: 'Scheduled send is currently in progress and cannot be cancelled.',
            },
            qstashMessageIdToCancel: null,
          };
        }
      }

      // 2. Irreversible already-executed send -> never pretend to unsend mail
      if (action.status === 'executed' && IRREVERSIBLE_SEND_ACTIONS.has(action.actionType)) {
        const autoPausedRule = await applyLearnedRuleUndoInTx(
          tx,
          ctx.organization.id,
          action.policyRuleId,
          now
        );
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'autopilot.undo_after_send_flagged',
            entityType: 'agent_action',
            entityId: action.id,
            diff: { actionType: action.actionType, autoPausedRule },
            req,
          },
          tx
        );

        return {
          payload: {
            undone: false,
            irreversible: true,
            autoPausedRule,
            message:
              'Email already delivered — future automated reminders paused / rule flagged instead.',
          },
          qstashMessageIdToCancel: null,
        };
      }

      // 3. Reversible deterministic auto-pause -> resume reminders if requested
      const undoPayload = (action.undoPayloadJson ?? {}) as {
        resumeInvoiceIds?: string[];
        threadId?: string;
        appliedSnoozeUntil?: string;
        previousSnoozeByInvoiceId?: Record<string, string | null>;
      };
      if (
        action.actionType === 'ar.auto_pause_on_reply' &&
        Array.isArray(undoPayload.resumeInvoiceIds) &&
        undoPayload.resumeInvoiceIds.length > 0
      ) {
        assertPermission(ctx, 'invoice:send');
        const threadId =
          typeof undoPayload.threadId === 'string' && isUuid(undoPayload.threadId)
            ? undoPayload.threadId
            : null;
        if (threadId) {
          const [thread] = await tx
            .select({
              id: schema.arInboxThreads.id,
              status: schema.arInboxThreads.status,
              lastMessageAt: schema.arInboxThreads.lastMessageAt,
            })
            .from(schema.arInboxThreads)
            .where(
              and(
                eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                eq(schema.arInboxThreads.id, threadId)
              )
            )
            .for('update')
            .limit(1);
          if (thread?.status === 'disputed') {
            return {
              payload: {
                undone: false,
                irreversible: false,
                autoPausedRule: false,
                message:
                  'Reminders remain paused because this thread is disputed. Resolve it from AR Inbox to resume.',
              },
              qstashMessageIdToCancel: null,
            };
          }
          if (thread) {
            const [newerPauseAction] = await tx
              .select({ id: schema.agentActions.id })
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
                  eq(schema.agentActions.status, 'executed'),
                  gt(schema.agentActions.createdAt, action.createdAt)
                )
              )
              .limit(1);

            const hasNewerClientActivity =
              (thread.lastMessageAt !== null &&
                thread.lastMessageAt.getTime() > action.createdAt.getTime()) ||
              Boolean(newerPauseAction);

            if (hasNewerClientActivity) {
              return {
                payload: {
                  undone: false,
                  irreversible: false,
                  autoPausedRule: false,
                  message:
                    'A newer client message or pause is active on this thread. Resolve it from AR Inbox.',
                },
                qstashMessageIdToCancel: null,
              };
            }

            await tx
              .update(schema.arInboxThreads)
              .set({
                status: 'resolved',
                snoozedUntil: null,
                autoRemindersPaused: false,
                pauseReason: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  eq(schema.arInboxThreads.id, thread.id)
                )
              );
          }
        }

        const autoPausedRule = await applyLearnedRuleUndoInTx(
          tx,
          ctx.organization.id,
          action.policyRuleId,
          now
        );

        const candidateIds = Array.from(
          new Set(
            undoPayload.resumeInvoiceIds.filter(
              (invId): invId is string => typeof invId === 'string' && isUuid(invId)
            )
          )
        );

        let resumedCount = 0;
        if (candidateIds.length > 0) {
          const todayIso = utcIsoDate(now);
          const [coveringThreads, otherPauseActions] = await Promise.all([
            tx
              .select({ invoiceId: schema.arInboxThreads.invoiceId })
              .from(schema.arInboxThreads)
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  inArray(schema.arInboxThreads.invoiceId, candidateIds),
                  ...(threadId ? [ne(schema.arInboxThreads.id, threadId)] : []),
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
                  ne(schema.agentActions.id, action.id),
                  eq(schema.agentActions.status, 'executed'),
                  inArray(schema.agentActions.actionType, [
                    'ar.auto_pause_on_reply',
                    'ar.payment_sent_snooze',
                    'ar.client_hub_snooze',
                  ])
                )
              ),
          ]);
          const otherThreadMap = await loadPauseActionThreadMap(
            tx,
            ctx.organization.id,
            otherPauseActions
          );
          const coveredIds = new Set(
            coveringThreads
              .map((t) => t.invoiceId)
              .filter((invId): invId is string => typeof invId === 'string')
          );
          for (const otherAct of otherPauseActions) {
            if (!isOtherPauseActionActive(otherAct, otherThreadMap, todayIso)) {
              continue;
            }
            const otherIds = (
              otherAct.undoPayloadJson as { resumeInvoiceIds?: unknown } | null
            )?.resumeInvoiceIds;
            if (Array.isArray(otherIds)) {
              for (const rawId of otherIds) {
                if (typeof rawId === 'string' && isUuid(rawId)) {
                  coveredIds.add(rawId);
                }
              }
            }
          }
          const resumableIds = candidateIds.filter((invId) => !coveredIds.has(invId));
          if (resumableIds.length > 0) {
            const updatedInvoices = await tx
              .update(schema.invoices)
              .set({ reminderEnabled: true, updatedAt: now })
              .where(
                and(
                  eq(schema.invoices.organizationId, ctx.organization.id),
                  inArray(schema.invoices.id, resumableIds),
                  isNull(schema.invoices.voidedAt),
                  ne(schema.invoices.status, 'Paid'),
                  ne(schema.invoices.status, 'Cancelled')
                )
              )
              .returning({ id: schema.invoices.id });
            resumedCount = updatedInvoices.length;
          }
        }

        await tx
          .update(schema.agentActions)
          .set({ status: 'undone' })
          .where(
            and(
              eq(schema.agentActions.organizationId, ctx.organization.id),
              eq(schema.agentActions.id, action.id)
            )
          );
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'autopilot.action_undone',
            entityType: 'agent_action',
            entityId: action.id,
            diff: {
              actionType: action.actionType,
              threadId,
              resumedCount,
              autoPausedRule,
            },
            req,
          },
          tx
        );

        return {
          payload: {
            undone: true,
            irreversible: false,
            autoPausedRule,
            message: `Resumed automated reminders on ${resumedCount} invoice(s).`,
          },
          qstashMessageIdToCancel: null,
        };
      }

      if (
        action.actionType === 'ar.payment_sent_snooze' ||
        action.actionType === 'ar.client_hub_snooze'
      ) {
        assertPermission(ctx, 'invoice:send');
        const threadId =
          typeof undoPayload.threadId === 'string' && isUuid(undoPayload.threadId)
            ? undoPayload.threadId
            : null;
        if (threadId) {
          const [thread] = await tx
            .select({
              id: schema.arInboxThreads.id,
              status: schema.arInboxThreads.status,
              lastMessageAt: schema.arInboxThreads.lastMessageAt,
            })
            .from(schema.arInboxThreads)
            .where(
              and(
                eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                eq(schema.arInboxThreads.id, threadId)
              )
            )
            .for('update')
            .limit(1);
          if (thread?.status === 'disputed') {
            return {
              payload: {
                undone: false,
                irreversible: false,
                autoPausedRule: false,
                message:
                  'Reminders remain paused because this thread is disputed. Resolve it from AR Inbox to resume.',
              },
              qstashMessageIdToCancel: null,
            };
          }
          if (thread) {
            const [newerPauseAction] = await tx
              .select({ id: schema.agentActions.id })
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
                  eq(schema.agentActions.status, 'executed'),
                  gt(schema.agentActions.createdAt, action.createdAt)
                )
              )
              .limit(1);

            const hasNewerClientActivity =
              (thread.status === 'open' && action.actionType === 'ar.payment_sent_snooze') ||
              (thread.lastMessageAt !== null &&
                thread.lastMessageAt.getTime() > action.createdAt.getTime()) ||
              Boolean(newerPauseAction);

            if (hasNewerClientActivity) {
              return {
                payload: {
                  undone: false,
                  irreversible: false,
                  autoPausedRule: false,
                  message:
                    'A newer client message or pause is active on this thread. Resolve it from AR Inbox.',
                },
                qstashMessageIdToCancel: null,
              };
            }

            await tx
              .update(schema.arInboxThreads)
              .set({
                status: 'resolved',
                snoozedUntil: null,
                autoRemindersPaused: false,
                pauseReason: null,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  eq(schema.arInboxThreads.id, thread.id)
                )
              );
          }
        }

        const autoPausedRule = await applyLearnedRuleUndoInTx(
          tx,
          ctx.organization.id,
          action.policyRuleId,
          now
        );

        const candidateIds = Array.isArray(undoPayload.resumeInvoiceIds)
          ? Array.from(
              new Set(
                undoPayload.resumeInvoiceIds.filter(
                  (invId): invId is string => typeof invId === 'string' && isUuid(invId)
                )
              )
            )
          : [];

        let resumedCount = 0;
        if (candidateIds.length > 0) {
          const todayIso = utcIsoDate(now);
          const [coveringThreads, otherPauseActions] = await Promise.all([
            tx
              .select({ invoiceId: schema.arInboxThreads.invoiceId })
              .from(schema.arInboxThreads)
              .where(
                and(
                  eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                  inArray(schema.arInboxThreads.invoiceId, candidateIds),
                  ...(threadId ? [ne(schema.arInboxThreads.id, threadId)] : []),
                  or(
                    inArray(schema.arInboxThreads.status, ['open', 'disputed']),
                    and(
                      eq(schema.arInboxThreads.status, 'snoozed'),
                      gte(schema.arInboxThreads.snoozedUntil, todayIso)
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
                status: schema.agentActions.status,
                createdAt: schema.agentActions.createdAt,
                undoPayloadJson: schema.agentActions.undoPayloadJson,
                evidenceRefsJson: schema.agentActions.evidenceRefsJson,
              })
              .from(schema.agentActions)
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  ne(schema.agentActions.id, action.id),
                  inArray(schema.agentActions.status, ['executed', 'undone']),
                  inArray(schema.agentActions.actionType, [
                    'ar.auto_pause_on_reply',
                    'ar.payment_sent_snooze',
                    'ar.client_hub_snooze',
                  ])
                )
              )
              .orderBy(desc(schema.agentActions.createdAt)),
          ]);
          const executedOtherPauses = otherPauseActions.filter(
            (a) => a.status === 'executed'
          );
          const otherThreadMap = await loadPauseActionThreadMap(
            tx,
            ctx.organization.id,
            executedOtherPauses
          );
          const coveredIds = new Set(
            coveringThreads
              .map((t) => t.invoiceId)
              .filter((invId): invId is string => typeof invId === 'string')
          );
          const undonePriorPauses: typeof otherPauseActions = [];
          for (const otherAct of otherPauseActions) {
            if (otherAct.status === 'executed') {
              if (!isOtherPauseActionActive(otherAct, otherThreadMap, todayIso)) {
                continue;
              }
              const otherIds = (
                otherAct.undoPayloadJson as { resumeInvoiceIds?: unknown } | null
              )?.resumeInvoiceIds;
              if (Array.isArray(otherIds)) {
                for (const rawId of otherIds) {
                  if (typeof rawId === 'string' && isUuid(rawId)) {
                    coveredIds.add(rawId);
                  }
                }
              }
            } else if (
              otherAct.status === 'undone' &&
              otherAct.createdAt.getTime() <= action.createdAt.getTime()
            ) {
              undonePriorPauses.push(otherAct);
            }
          }
          const resumableIds = candidateIds.filter((invId) => !coveredIds.has(invId));
          if (resumableIds.length > 0) {
            const appliedSnoozeUntil =
              typeof undoPayload.appliedSnoozeUntil === 'string' &&
              undoPayload.appliedSnoozeUntil.trim()
                ? undoPayload.appliedSnoozeUntil.trim()
                : null;
            const prevSnoozeMap =
              undoPayload.previousSnoozeByInvoiceId &&
              typeof undoPayload.previousSnoozeByInvoiceId === 'object' &&
              !Array.isArray(undoPayload.previousSnoozeByInvoiceId)
                ? undoPayload.previousSnoozeByInvoiceId
                : null;

            const currentInvoices = await tx
              .select({
                id: schema.invoices.id,
                reminderSnoozedUntil: schema.invoices.reminderSnoozedUntil,
              })
              .from(schema.invoices)
              .where(
                and(
                  eq(schema.invoices.organizationId, ctx.organization.id),
                  inArray(schema.invoices.id, resumableIds)
                )
              );

            const idsByTargetSnooze = new Map<string | null, string[]>();
            for (const invRow of currentInvoices) {
              if (
                appliedSnoozeUntil &&
                invRow.reminderSnoozedUntil &&
                invRow.reminderSnoozedUntil > appliedSnoozeUntil
              ) {
                continue;
              }
              const rawPrev =
                prevSnoozeMap &&
                Object.prototype.hasOwnProperty.call(prevSnoozeMap, invRow.id)
                  ? prevSnoozeMap[invRow.id]
                  : null;
              let targetSnooze =
                typeof rawPrev === 'string' && rawPrev.trim() ? rawPrev.trim() : null;
              if (targetSnooze) {
                for (const priorUndone of undonePriorPauses) {
                  if (!targetSnooze) break;
                  const pPayload = (priorUndone.undoPayloadJson ?? {}) as {
                    resumeInvoiceIds?: unknown;
                    appliedSnoozeUntil?: unknown;
                    previousSnoozeByInvoiceId?: Record<string, string | null>;
                  };
                  if (
                    !Array.isArray(pPayload.resumeInvoiceIds) ||
                    !pPayload.resumeInvoiceIds.includes(invRow.id)
                  ) {
                    continue;
                  }
                  const priorApplied =
                    typeof pPayload.appliedSnoozeUntil === 'string' &&
                    pPayload.appliedSnoozeUntil.trim()
                      ? pPayload.appliedSnoozeUntil.trim()
                      : null;
                  if (priorApplied === targetSnooze) {
                    const pPrevMap = pPayload.previousSnoozeByInvoiceId;
                    const pRawPrev =
                      pPrevMap &&
                      typeof pPrevMap === 'object' &&
                      !Array.isArray(pPrevMap) &&
                      Object.prototype.hasOwnProperty.call(pPrevMap, invRow.id)
                        ? pPrevMap[invRow.id]
                        : null;
                    targetSnooze =
                      typeof pRawPrev === 'string' && pRawPrev.trim()
                        ? pRawPrev.trim()
                        : null;
                  }
                }
              }
              const bucket = idsByTargetSnooze.get(targetSnooze) ?? [];
              bucket.push(invRow.id);
              idsByTargetSnooze.set(targetSnooze, bucket);
            }

            for (const [targetSnooze, groupIds] of idsByTargetSnooze) {
              const updatedInvoices = await tx
                .update(schema.invoices)
                .set({ reminderSnoozedUntil: targetSnooze, updatedAt: now })
                .where(
                  and(
                    eq(schema.invoices.organizationId, ctx.organization.id),
                    inArray(schema.invoices.id, groupIds)
                  )
                )
                .returning({ id: schema.invoices.id });
              resumedCount += updatedInvoices.length;
            }
          }
        }

        await tx
          .update(schema.agentActions)
          .set({ status: 'undone' })
          .where(
            and(
              eq(schema.agentActions.organizationId, ctx.organization.id),
              eq(schema.agentActions.id, action.id)
            )
          );
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'autopilot.action_undone',
            entityType: 'agent_action',
            entityId: action.id,
            diff: {
              actionType: action.actionType,
              threadId,
              resumedCount,
              autoPausedRule,
            },
            req,
          },
          tx
        );

        return {
          payload: {
            undone: true,
            irreversible: false,
            autoPausedRule,
            message: `Resumed automated reminders on ${resumedCount} invoice(s).`,
          },
          qstashMessageIdToCancel: null,
        };
      }

      // 3b. Reversible payment reconciliation batch -> fail rows, unlock fingerprints & reopen invoices
      const reconcilePayload = (action.undoPayloadJson ?? {}) as {
        paymentIds?: unknown;
        invoiceIds?: unknown;
        sendReceipt?: boolean;
      };
      if (action.actionType === 'payment.reconciled') {
        assertPermission(ctx, 'invoice:privileged_state');
        const paymentIds = Array.isArray(reconcilePayload.paymentIds)
          ? reconcilePayload.paymentIds.filter((p): p is string => typeof p === 'string' && isUuid(p))
          : [];
        const payloadInvoiceIds = Array.isArray(reconcilePayload.invoiceIds)
          ? reconcilePayload.invoiceIds.filter((i): i is string => typeof i === 'string' && isUuid(i))
          : [];

        const autoPausedRule = await applyLearnedRuleUndoInTx(
          tx,
          ctx.organization.id,
          action.policyRuleId,
          now
        );

        const rows =
          paymentIds.length > 0
            ? await tx
                .select()
                .from(schema.payments)
                .where(
                  and(
                    eq(schema.payments.organizationId, ctx.organization.id),
                    inArray(schema.payments.id, paymentIds),
                    eq(schema.payments.status, 'succeeded')
                  )
                )
            : [];

        const affectedInvoiceIds = new Set<string>(payloadInvoiceIds);
        for (const row of rows) {
          if (row.invoiceId) affectedInvoiceIds.add(row.invoiceId);
          await tx
            .update(schema.payments)
            .set({
              status: 'failed',
              idempotencyKey: `${row.idempotencyKey}:undone:${action.id.slice(0, 8)}`.slice(0, 160),
              notes: `${row.notes ? `${row.notes} · ` : ''}[Undone via Autopilot]`,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.payments.organizationId, ctx.organization.id),
                eq(schema.payments.id, row.id)
              )
            );
        }

        const sortedInvoiceIds = Array.from(affectedInvoiceIds).sort();
        for (const invId of sortedInvoiceIds) {
          await recomputeInvoiceSettlement(tx, ctx.organization.id, invId);
        }

        await tx
          .update(schema.agentActions)
          .set({ status: 'undone' })
          .where(
            and(
              eq(schema.agentActions.organizationId, ctx.organization.id),
              eq(schema.agentActions.id, action.id)
            )
          );

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'payment.reconcile_undone',
            entityType: 'agent_action',
            entityId: action.id,
            diff: {
              reversedPaymentCount: rows.length,
              recomputedInvoiceCount: sortedInvoiceIds.length,
              autoPausedRule,
            },
            req,
          },
          tx
        );

        return {
          payload: {
            undone: true,
            irreversible: false,
            autoPausedRule,
            message: reconcilePayload.sendReceipt
              ? `Reversed ${rows.length} payment(s) across ${sortedInvoiceIds.length} invoice(s). Receipt emails already sent cannot be recalled.`
              : `Reversed ${rows.length} payment(s) across ${sortedInvoiceIds.length} invoice(s).`,
          },
          qstashMessageIdToCancel: null,
        };
      }

      // 4. Generic flag/undo record update (never falsely claims external mail recall)
      const autoPausedRule = await applyLearnedRuleUndoInTx(
        tx,
        ctx.organization.id,
        action.policyRuleId,
        now
      );
      await tx
        .update(schema.agentActions)
        .set({ status: 'undone' })
        .where(
          and(
            eq(schema.agentActions.organizationId, ctx.organization.id),
            eq(schema.agentActions.id, action.id)
          )
        );
      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'autopilot.action_undone',
          entityType: 'agent_action',
          entityId: action.id,
          diff: { actionType: action.actionType, autoPausedRule },
          req,
        },
        tx
      );

      return {
        payload: {
          undone: true,
          irreversible: false,
          autoPausedRule,
          message: autoPausedRule
            ? 'Action marked undone and learned rule auto-paused after 2 undos.'
            : 'Action marked undone.',
        },
        qstashMessageIdToCancel: null,
      };
    });

    if (txResult.qstashMessageIdToCancel) {
      await cancelQStashMessage(txResult.qstashMessageIdToCancel);
    }

    return jsonNoStore(txResult.payload);
  } catch (err) {
    return handleApiError(err);
  }
}
