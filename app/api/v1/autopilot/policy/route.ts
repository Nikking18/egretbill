import { and, count, desc, eq, gte } from 'drizzle-orm';
import { z } from 'zod';
import { getLLMExtractionProvider } from '../../../../../lib/adapters/llmExtractionProvider';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
} from '../../../../../lib/server/inboundRouting';
import { assertPermission, hasPermission } from '../../../../../lib/server/permissions';
import { isQStashConfigured } from '../../../../../lib/server/qstash';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UpdatePolicySchema = z.object({
  globalTrustLevel: z.enum(['off', 'copilot', 'autopilot']).optional(),
  switchRoutineReplies: z.boolean().optional(),
  switchSavedClientsAutoSend: z.boolean().optional(),
  switchNewClientsAutoSend: z.boolean().optional(),
  maxAutoAmountMu: z.number().int().min(0).max(1_000_000_000).optional(),
  minConfidenceBps: z.number().int().min(5000).max(10000).optional(),
  dailyAutoActionLimit: z.number().int().min(0).max(250).optional(),
  collectionTone: z.enum(['gentle', 'professional', 'firm']).optional(),
  weeklyDigestEnabled: z.boolean().optional(),
  weeklyDigestDay: z.number().int().min(0).max(6).optional(),
  approveRuleId: z.string().trim().max(64).optional(),
  pauseRuleId: z.string().trim().max(64).optional(),
});

async function getOrCreatePolicy(
  organizationId: string
): Promise<typeof schema.autopilotPolicies.$inferSelect> {
  const db = getDb();
  const [existing] = await db
    .select()
    .from(schema.autopilotPolicies)
    .where(eq(schema.autopilotPolicies.organizationId, organizationId))
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(schema.autopilotPolicies)
    .values({ organizationId })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [reread] = await db
    .select()
    .from(schema.autopilotPolicies)
    .where(eq(schema.autopilotPolicies.organizationId, organizationId))
    .limit(1);
  return reread;
}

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
      key: `autopilot-policy-get:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const canWriteDraft = hasPermission(ctx.role, 'invoice:write_draft');
    const db = getDb();
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [policy, slug, draftCountRows, arReplyCountRows, verificationRows] =
      await Promise.all([
        getOrCreatePolicy(ctx.organization.id),
        ensureOrgInboundSlug(db, ctx.organization.id),
        db
          .select({ total: count() })
          .from(schema.inboundDrafts)
          .where(
            and(
              eq(schema.inboundDrafts.organizationId, ctx.organization.id),
              eq(schema.inboundDrafts.sourceChannel, 'email')
            )
          ),
        db
          .select({ total: count() })
          .from(schema.arInboxThreads)
          .where(eq(schema.arInboxThreads.organizationId, ctx.organization.id)),
        canWriteDraft
          ? db
              .select({
                id: schema.agentActions.id,
                evidenceRefsJson: schema.agentActions.evidenceRefsJson,
                createdAt: schema.agentActions.createdAt,
              })
              .from(schema.agentActions)
              .where(
                and(
                  eq(schema.agentActions.organizationId, ctx.organization.id),
                  eq(
                    schema.agentActions.actionType,
                    'inbound.forwarding_verification_received'
                  ),
                  gte(schema.agentActions.createdAt, sevenDaysAgo)
                )
              )
              .orderBy(desc(schema.agentActions.createdAt))
              .limit(3)
          : Promise.resolve([]),
      ]);
    const llm = getLLMExtractionProvider();
    const recentVerifications = canWriteDraft
      ? verificationRows.map((row) => {
          const ref = (row.evidenceRefsJson ?? {}) as Record<string, unknown>;
          const provider =
            ref.provider === 'gmail' || ref.provider === 'outlook' ? ref.provider : 'other';
          const targetKind = ref.targetKind === 'ar' ? 'ar' : 'bill';
          const senderAuthStatus =
            ref.senderAuthStatus === 'pass' || ref.senderAuthStatus === 'fail'
              ? ref.senderAuthStatus
              : 'unknown';
          return {
            id: row.id,
            provider,
            targetKind,
            confirmationCode:
              typeof ref.confirmationCode === 'string' && ref.confirmationCode.length > 0
                ? ref.confirmationCode
                : null,
            confirmationUrl:
              typeof ref.confirmationUrl === 'string' && ref.confirmationUrl.length > 0
                ? ref.confirmationUrl
                : null,
            senderAuthStatus,
            receivedAt:
              typeof ref.receivedAt === 'string' && ref.receivedAt.length > 0
                ? ref.receivedAt
                : row.createdAt.toISOString(),
          };
        })
      : [];

    return jsonNoStore({
      policy,
      inboundAddresses: {
        bill: canWriteDraft ? buildOrgInboundAddress('bill', slug) : null,
        ar: buildOrgInboundAddress('ar', slug),
      },
      forwardingStatus: {
        forwardedDraftsCount: Number(draftCountRows[0]?.total ?? 0),
        arRepliesCount: Number(arReplyCountRows[0]?.total ?? 0),
        recentVerifications,
      },
      adapters: {
        llmConfigured: llm.isConfigured(),
        llmProvider: llm.providerName,
        llmModel: llm.modelName,
        qstashConfigured: isQStashConfigured(),
        killSwitchActive: process.env.AUTOPILOT_GLOBAL_KILL === 'true',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'profile:write');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Autopilot features require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `autopilot-policy-patch:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });
    const input = await parseJsonBody(req, UpdatePolicySchema, 8_000);
    const db = getDb();
    await getOrCreatePolicy(ctx.organization.id);
    const now = new Date();
    const hasLearnedRuleMutation = Boolean(input.approveRuleId || input.pauseRuleId);

    const updated = await db.transaction(async (tx) => {
      let [lockedPolicy] = await tx
        .select()
        .from(schema.autopilotPolicies)
        .where(eq(schema.autopilotPolicies.organizationId, ctx.organization.id))
        .for('update')
        .limit(1);

      if (!lockedPolicy) {
        await tx
          .insert(schema.autopilotPolicies)
          .values({ organizationId: ctx.organization.id })
          .onConflictDoNothing();
        [lockedPolicy] = await tx
          .select()
          .from(schema.autopilotPolicies)
          .where(eq(schema.autopilotPolicies.organizationId, ctx.organization.id))
          .for('update')
          .limit(1);
      }

      let learnedRules: typeof lockedPolicy.learnedRulesJson | undefined;
      if (hasLearnedRuleMutation) {
        learnedRules = [...(lockedPolicy.learnedRulesJson ?? [])];
        if (input.approveRuleId) {
          learnedRules = learnedRules.map((r) =>
            r.id === input.approveRuleId
              ? { ...r, approved: true, paused: false, approvedAt: now.toISOString() }
              : r
          );
        }
        if (input.pauseRuleId) {
          learnedRules = learnedRules.map((r) =>
            r.id === input.pauseRuleId
              ? { ...r, paused: true, pausedAt: now.toISOString() }
              : r
          );
        }
      }

      const [row] = await tx
        .update(schema.autopilotPolicies)
        .set({
          ...(input.globalTrustLevel !== undefined
            ? { globalTrustLevel: input.globalTrustLevel }
            : {}),
          ...(input.switchRoutineReplies !== undefined
            ? { switchRoutineReplies: input.switchRoutineReplies }
            : {}),
          ...(input.switchSavedClientsAutoSend !== undefined
            ? { switchSavedClientsAutoSend: input.switchSavedClientsAutoSend }
            : {}),
          ...(input.switchNewClientsAutoSend !== undefined
            ? { switchNewClientsAutoSend: input.switchNewClientsAutoSend }
            : {}),
          ...(input.maxAutoAmountMu !== undefined
            ? { maxAutoAmountMu: input.maxAutoAmountMu }
            : {}),
          ...(input.minConfidenceBps !== undefined
            ? { minConfidenceBps: input.minConfidenceBps }
            : {}),
          ...(input.dailyAutoActionLimit !== undefined
            ? { dailyAutoActionLimit: input.dailyAutoActionLimit }
            : {}),
          ...(input.collectionTone !== undefined
            ? { collectionTone: input.collectionTone }
            : {}),
          ...(input.weeklyDigestEnabled !== undefined
            ? { weeklyDigestEnabled: input.weeklyDigestEnabled }
            : {}),
          ...(input.weeklyDigestDay !== undefined
            ? { weeklyDigestDay: input.weeklyDigestDay }
            : {}),
          ...(hasLearnedRuleMutation && learnedRules !== undefined
            ? { learnedRulesJson: learnedRules }
            : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.autopilotPolicies.id, lockedPolicy.id),
            eq(schema.autopilotPolicies.organizationId, ctx.organization.id)
          )
        )
        .returning();

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'autopilot.policy_updated',
          entityType: 'autopilot_policy',
          entityId: row.id,
          diff: {
            globalTrustLevel: row.globalTrustLevel,
            switchRoutineReplies: row.switchRoutineReplies,
            switchSavedClientsAutoSend: row.switchSavedClientsAutoSend,
            switchNewClientsAutoSend: row.switchNewClientsAutoSend,
            maxAutoAmountMu: row.maxAutoAmountMu,
            minConfidenceBps: row.minConfidenceBps,
          },
          req,
        },
        tx
      );
      return row;
    });

    return jsonNoStore({ policy: updated });
  } catch (err) {
    return handleApiError(err);
  }
}
