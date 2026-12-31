import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import {
  mergeDualApprovalMetadata,
  parseDualApprovalPolicy,
} from '../../../../../lib/server/dualApproval';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { toMinorUnits } from '../../../../../lib/server/money';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UpdateApprovalPolicySchema = z.object({
  enabled: z.boolean(),
  thresholdDollars: z.number().finite().min(0).max(10_000_000).optional(),
  thresholdMu: z.number().int().min(0).max(1_000_000_000_000).optional(),
  requireDifferentApprover: z.boolean().optional(),
  currencyCode: z.string().trim().regex(/^[A-Za-z]{3}$/).optional(),
});

async function getDefaultProfileCurrency(organizationId: string): Promise<string> {
  const db = getDb();
  const [profile] = await db
    .select({ defaultCurrency: schema.businessProfiles.defaultCurrency })
    .from(schema.businessProfiles)
    .where(
      and(
        eq(schema.businessProfiles.organizationId, organizationId),
        eq(schema.businessProfiles.isDefault, true)
      )
    )
    .limit(1);
  return (profile?.defaultCurrency || 'USD').trim().toUpperCase();
}

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'workspace:read');
    const policy = parseDualApprovalPolicy(ctx.organization.metadata);
    const defaultCurrency = await getDefaultProfileCurrency(ctx.organization.id);
    return jsonNoStore({
      dualApproval: {
        ...policy,
        currencyCode: policy.currencyCode || defaultCurrency,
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
    assertPermission(ctx, 'team:manage');
    await enforceRateLimit({
      key: `approval-policy:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, UpdateApprovalPolicySchema, 4_000);
    if (input.enabled && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Dual Approval policies are included in the Business plan. Upgrade to Business to customize approval thresholds.'
      );
    }
    const db = getDb();

    const updatedPolicy = await db.transaction(async (tx) => {
      const org = await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
      if (!org) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      if (input.enabled && getEffectivePlan(org) !== 'business') {
        throw new ApiError(
          403,
          'plan_required',
          'Dual Approval policies are included in the Business plan. Upgrade to Business to customize approval thresholds.'
        );
      }

      const [profileRow] = await tx
        .select({ defaultCurrency: schema.businessProfiles.defaultCurrency })
        .from(schema.businessProfiles)
        .where(
          and(
            eq(schema.businessProfiles.organizationId, ctx.organization.id),
            eq(schema.businessProfiles.isDefault, true)
          )
        )
        .limit(1);
      const current = parseDualApprovalPolicy(org.metadata);
      const nextCurrencyCode = (
        input.currencyCode ||
        current.currencyCode ||
        profileRow?.defaultCurrency ||
        'USD'
      )
        .trim()
        .toUpperCase();
      const nextThresholdMu =
        input.thresholdMu !== undefined
          ? input.thresholdMu
          : input.thresholdDollars !== undefined
            ? toMinorUnits(input.thresholdDollars, nextCurrencyCode)
            : current.thresholdMu;

      const nextPolicy = {
        enabled: input.enabled,
        thresholdMu: Math.max(0, nextThresholdMu),
        requireDifferentApprover:
          input.requireDifferentApprover ?? current.requireDifferentApprover,
        currencyCode: nextCurrencyCode,
      };
      const nextMetadata = mergeDualApprovalMetadata(org.metadata, nextPolicy);

      await tx
        .update(schema.organization)
        .set({ metadata: nextMetadata, updatedAt: new Date() })
        .where(eq(schema.organization.id, ctx.organization.id));

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'team.dual_approval_updated',
          entityType: 'organization',
          entityId: ctx.organization.id,
          diff: { ...nextPolicy },
          req,
        },
        tx
      );

      return nextPolicy;
    });

    return jsonNoStore({ dualApproval: updatedPolicy });
  } catch (err) {
    return handleApiError(err);
  }
}
