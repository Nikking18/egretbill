import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan, getEntitlements } from '../../../../../lib/entitlements';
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
import {
  MAX_LATE_FEE_BPS,
  MAX_LATE_FEE_FLAT_MU,
  mergeLateFeeMetadata,
  parseLateFeePolicy,
} from '../../../../../lib/server/lateFees';
import { currencyMinorDigits } from '../../../../../lib/server/money';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LateFeeConfigSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(['flat', 'percent']),
    value: z.number().int().min(0).max(MAX_LATE_FEE_FLAT_MU),
    graceDays: z.number().int().min(1).max(90),
    label: z.string().trim().min(1).max(80).default('Late fee'),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/)
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'percent' && (val.value < 1 || val.value > MAX_LATE_FEE_BPS)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'Percentage late fee must be between 0.01% and 25% (1–2500 bps).',
      });
    }
  });

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    const effectivePlan = getEffectivePlan(ctx.organization);
    const entitlements = getEntitlements(effectivePlan);
    const policy = parseLateFeePolicy(ctx.organization.metadata);
    const defaultProfile = await ctx.scoped.getDefaultProfile();
    return jsonNoStore({
      allowed: entitlements.autoLateFees,
      policy: {
        ...policy,
        currencyCode:
          policy.currencyCode || defaultProfile?.defaultCurrency?.trim().toUpperCase() || 'USD',
      },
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
      key: `late-fees-config:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const effectivePlan = getEffectivePlan(ctx.organization);
    if (!getEntitlements(effectivePlan).autoLateFees) {
      throw new ApiError(
        403,
        'plan_required',
        'Automatic late fees require a Pro or Business plan.'
      );
    }

    const input = await parseJsonBody(req, LateFeeConfigSchema, 8_000);
    if (input.mode === 'flat' && input.currencyCode && currencyMinorDigits(input.currencyCode) === 0) {
      throw new ApiError(
        400,
        'validation_error',
        `Flat late fees are not supported for zero-decimal currency ${input.currencyCode}. Use a percentage late fee instead.`
      );
    }
    const db = getDb();

    const saved = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      const defaultProfile = await scoped.getDefaultProfile();
      const currencyCode =
        input.currencyCode || defaultProfile?.defaultCurrency?.trim().toUpperCase() || 'USD';
      if (input.mode === 'flat' && currencyMinorDigits(currencyCode) === 0) {
        throw new ApiError(
          400,
          'validation_error',
          `Flat late fees are not supported for zero-decimal currency ${currencyCode}. Use a percentage late fee instead.`
        );
      }
      const nextPolicy = {
        enabled: input.enabled,
        mode: input.mode,
        value: input.value,
        graceDays: input.graceDays,
        label: input.label,
        currencyCode,
      };
      const merged = mergeLateFeeMetadata(lockedOrg.metadata, nextPolicy);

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
          action: 'late_fee.config_updated',
          entityType: 'organization',
          entityId: ctx.organization.id,
          diff: nextPolicy,
          req,
        },
        tx
      );

      return nextPolicy;
    });

    return jsonNoStore({ ok: true, policy: saved });
  } catch (err) {
    return handleApiError(err);
  }
}
