import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getLLMExtractionProvider } from '../../../../../lib/adapters/llmExtractionProvider';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
} from '../../../../../lib/server/inboundRouting';
import { assertPermission } from '../../../../../lib/server/permissions';
import { isQStashConfigured } from '../../../../../lib/server/qstash';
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
    const db = getDb();
    const [policy, slug] = await Promise.all([
      getOrCreatePolicy(ctx.organization.id),
      ensureOrgInboundSlug(db, ctx.organization.id),
    ]);
    const llm = getLLMExtractionProvider();

    return jsonNoStore({
      policy,
      inboundAddresses: {
        bill: buildOrgInboundAddress('bill', slug),
        ar: buildOrgInboundAddress('ar', slug),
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
    const input = await parseJsonBody(req, UpdatePolicySchema, 8_000);
    const db = getDb();
    const existing = await getOrCreatePolicy(ctx.organization.id);
    const now = new Date();

    let learnedRules = [...(existing.learnedRulesJson ?? [])];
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

    const updated = await db.transaction(async (tx) => {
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
          learnedRulesJson: learnedRules,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.autopilotPolicies.id, existing.id),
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
