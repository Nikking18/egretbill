import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan, getEntitlements } from '../../../../../lib/entitlements';
import {
  MAX_AGREEMENT_TEMPLATES,
  mergeAgreementTemplatesMetadata,
  parseAgreementTemplates,
  STARTER_AGREEMENT_TEMPLATES,
} from '../../../../../lib/server/agreementTemplates';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { getDb } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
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

const AgreementTemplateSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(8000),
});

const PutTemplatesSchema = z.object({
  templates: z.array(AgreementTemplateSchema).max(MAX_AGREEMENT_TEMPLATES),
});

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    const effectivePlan = getEffectivePlan(ctx.organization);
    const entitlements = getEntitlements(effectivePlan);
    const templates = parseAgreementTemplates(ctx.organization.metadata);
    return jsonNoStore({
      allowed: entitlements.estimateAgreements,
      starters: STARTER_AGREEMENT_TEMPLATES,
      templates,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'profile:write');

    await enforceRateLimit({
      key: `agreement-templates:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const effectivePlan = getEffectivePlan(ctx.organization);
    if (!getEntitlements(effectivePlan).estimateAgreements) {
      throw new ApiError(
        403,
        'plan_required',
        'Saved estimate agreements require a Pro or Business plan.'
      );
    }

    const input = await parseJsonBody(req, PutTemplatesSchema, 96_000);
    const db = getDb();

    await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      const merged = mergeAgreementTemplatesMetadata(lockedOrg.metadata, input.templates);
      await tx
        .update(schema.organization)
        .set({ metadata: merged, updatedAt: new Date() })
        .where(eq(schema.organization.id, ctx.organization.id));

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'agreement_templates.updated',
          entityType: 'organization',
          entityId: ctx.organization.id,
          diff: { count: input.templates.length },
          req,
        },
        tx
      );
    });

    return jsonNoStore({
      ok: true,
      starters: STARTER_AGREEMENT_TEMPLATES,
      templates: input.templates,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
