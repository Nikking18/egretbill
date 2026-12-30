import { and, eq, inArray } from 'drizzle-orm';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
import { cancelQueuedAutopilotJob } from '../../../../../../../lib/server/autopilotJobs';
import { getDb } from '../../../../../../../lib/server/db';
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

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    const { id } = await context.params;
    const actionId = parseUuidParam(id);

    const db = getDb();
    const now = new Date();
    const [action] = await db
      .select()
      .from(schema.agentActions)
      .where(
        and(
          eq(schema.agentActions.organizationId, ctx.organization.id),
          eq(schema.agentActions.id, actionId)
        )
      )
      .limit(1);

    if (!action) {
      throw new ApiError(404, 'not_found', 'Agent action not found.');
    }
    if (action.status === 'undone' || action.status === 'cancelled') {
      return jsonNoStore({
        undone: false,
        irreversible: false,
        autoPausedRule: false,
        message: 'Action was already undone or cancelled.',
      });
    }

    let autoPausedRule = false;
    if (action.policyRuleId) {
      const [policy] = await db
        .select()
        .from(schema.autopilotPolicies)
        .where(eq(schema.autopilotPolicies.organizationId, ctx.organization.id))
        .limit(1);
      if (policy) {
        const res = applyUndoToLearnedRules(
          policy.learnedRulesJson ?? [],
          action.policyRuleId,
          now.toISOString()
        );
        autoPausedRule = res.autoPaused;
        await db
          .update(schema.autopilotPolicies)
          .set({ learnedRulesJson: res.rules, updatedAt: now })
          .where(eq(schema.autopilotPolicies.id, policy.id));
      }
    }

    // 1. Queued job -> cancel before execution via Postgres + QStash
    if (action.status === 'queued') {
      const jobId =
        typeof (action.undoPayloadJson as Record<string, unknown> | null)?.jobId === 'string'
          ? String((action.undoPayloadJson as Record<string, unknown>).jobId)
          : action.entityType === 'autopilot_job'
            ? action.entityId
            : null;

      if (jobId) {
        const cancelRes = await cancelQueuedAutopilotJob(db, {
          organizationId: ctx.organization.id,
          jobId,
          actorUserId: ctx.user.id,
          actorRole: ctx.role,
          now,
        });
        if (cancelRes.cancelled) {
          return jsonNoStore({
            undone: true,
            irreversible: false,
            autoPausedRule,
            message: autoPausedRule
              ? 'Queued send cancelled before delivery and learned rule was auto-paused (2 undos).'
              : 'Queued send cancelled before delivery.',
          });
        }
        if (cancelRes.alreadyExecuted) {
          return jsonNoStore({
            undone: false,
            irreversible: true,
            autoPausedRule,
            message:
              'Email already delivered — future automated reminders paused / rule flagged instead.',
          });
        }
        if (!cancelRes.job) {
          throw new ApiError(404, 'not_found', 'Scheduled autopilot job not found.');
        }
      }
    }

    // 2. Irreversible already-executed send -> never pretend to unsend mail
    if (action.status === 'executed' && IRREVERSIBLE_SEND_ACTIONS.has(action.actionType)) {
      await writeAuditLog({
        organizationId: ctx.organization.id,
        actorUserId: ctx.user.id,
        actorType: 'user',
        actorRole: ctx.role,
        action: 'autopilot.undo_after_send_flagged',
        entityType: 'agent_action',
        entityId: action.id,
        diff: { actionType: action.actionType, autoPausedRule },
        req,
      });

      return jsonNoStore({
        undone: false,
        irreversible: true,
        autoPausedRule,
        message:
          'Email already delivered — future automated reminders paused / rule flagged instead.',
      });
    }

    // 3. Reversible deterministic auto-pause -> resume reminders if requested
    const undoPayload = (action.undoPayloadJson ?? {}) as {
      resumeInvoiceIds?: string[];
      threadId?: string;
    };
    if (
      action.actionType === 'ar.auto_pause_on_reply' &&
      Array.isArray(undoPayload.resumeInvoiceIds) &&
      undoPayload.resumeInvoiceIds.length > 0
    ) {
      const skippedDispute = await db.transaction(async (tx) => {
        if (undoPayload.threadId) {
          const [thread] = await tx
            .select({ status: schema.arInboxThreads.status })
            .from(schema.arInboxThreads)
            .where(
              and(
                eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                eq(schema.arInboxThreads.id, undoPayload.threadId)
              )
            )
            .limit(1);
          if (thread?.status === 'disputed') {
            return true;
          }
        }
        await tx
          .update(schema.invoices)
          .set({ reminderEnabled: true, updatedAt: now })
          .where(
            and(
              eq(schema.invoices.organizationId, ctx.organization.id),
              inArray(schema.invoices.id, undoPayload.resumeInvoiceIds!)
            )
          );
        if (undoPayload.threadId) {
          await tx
            .update(schema.arInboxThreads)
            .set({ autoRemindersPaused: false, pauseReason: null, updatedAt: now })
            .where(
              and(
                eq(schema.arInboxThreads.organizationId, ctx.organization.id),
                eq(schema.arInboxThreads.id, undoPayload.threadId)
              )
            );
        }
        await tx
          .update(schema.agentActions)
          .set({ status: 'undone' })
          .where(eq(schema.agentActions.id, action.id));
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'autopilot.action_undone',
            entityType: 'agent_action',
            entityId: action.id,
            diff: { actionType: action.actionType, resumedCount: undoPayload.resumeInvoiceIds!.length },
            req,
          },
          tx
        );
        return false;
      });

      if (skippedDispute) {
        return jsonNoStore({
          undone: false,
          irreversible: false,
          autoPausedRule,
          message:
            'Reminders remain paused because this thread is disputed. Resolve it from AR Inbox to resume.',
        });
      }

      return jsonNoStore({
        undone: true,
        irreversible: false,
        autoPausedRule,
        message: `Resumed automated reminders on ${undoPayload.resumeInvoiceIds.length} invoice(s).`,
      });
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

      const undoneResult = await db.transaction(async (tx) => {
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
          .where(eq(schema.agentActions.id, action.id));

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
            },
            req,
          },
          tx
        );

        return { reversedCount: rows.length, invoiceCount: sortedInvoiceIds.length };
      });

      return jsonNoStore({
        undone: true,
        irreversible: false,
        autoPausedRule,
        message: reconcilePayload.sendReceipt
          ? `Reversed ${undoneResult.reversedCount} payment(s) across ${undoneResult.invoiceCount} invoice(s). Receipt emails already sent cannot be recalled.`
          : `Reversed ${undoneResult.reversedCount} payment(s) across ${undoneResult.invoiceCount} invoice(s).`,
      });
    }

    // 4. Generic flag/undo record update (never falsely claims external mail recall)
    await db.transaction(async (tx) => {
      await tx
        .update(schema.agentActions)
        .set({ status: 'undone' })
        .where(eq(schema.agentActions.id, action.id));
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
    });

    return jsonNoStore({
      undone: true,
      irreversible: false,
      autoPausedRule,
      message: autoPausedRule
        ? 'Action marked undone and learned rule auto-paused after 2 undos.'
        : 'Action marked undone.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
