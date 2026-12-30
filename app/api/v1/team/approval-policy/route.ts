import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  mergeDualApprovalMetadata,
  parseDualApprovalPolicy,
} from '../../../../../lib/server/dualApproval';
import {
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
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
});

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'workspace:read');
    return jsonNoStore({
      dualApproval: parseDualApprovalPolicy(ctx.organization.metadata),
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
    const db = getDb();

    const updatedPolicy = await db.transaction(async (tx) => {
      const [org] = await tx
        .select({
          id: schema.organization.id,
          metadata: schema.organization.metadata,
        })
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id))
        .for('update')
        .limit(1);

      const current = parseDualApprovalPolicy(org?.metadata);
      const nextThresholdMu =
        input.thresholdMu !== undefined
          ? input.thresholdMu
          : input.thresholdDollars !== undefined
            ? Math.round(input.thresholdDollars * 100)
            : current.thresholdMu;

      const nextPolicy = {
        enabled: input.enabled,
        thresholdMu: Math.max(0, nextThresholdMu),
        requireDifferentApprover:
          input.requireDifferentApprover ?? current.requireDifferentApprover,
      };
      const nextMetadata = mergeDualApprovalMetadata(org?.metadata, nextPolicy);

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
