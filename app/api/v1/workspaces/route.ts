import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan } from '../../../../lib/entitlements';
import { writeAuditLog } from '../../../../lib/server/audit';
import { getDb } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../lib/server/http';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';
import { CURRENCIES } from '../../../../lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_OWNED_WORKSPACES = 10;

const VALID_CURRENCY_CODES = new Set(CURRENCIES.map((c) => c.code));
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

const WorkspaceCreateSchema = z.object({
  name: z
    .string()
    .transform((v) => v.replace(CONTROL_CHARS_RE, '').trim())
    .pipe(
      z
        .string()
        .min(1, 'Workspace name is required.')
        .max(80, 'Workspace name must be 80 characters or fewer.')
    ),
  currencyCode: z
    .string()
    .optional()
    .default('USD')
    .transform((v) => v.trim().toUpperCase())
    .refine((v) => VALID_CURRENCY_CODES.has(v), {
      message: 'Please select a supported 3-letter currency code.',
    }),
  switchToNew: z.boolean().optional().default(true),
});

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    await enforceRateLimit({
      key: `ws-create:${ctx.user.id}`,
      limit: 10,
      windowSeconds: 3600,
      req,
    });

    const input = await parseJsonBody(req, WorkspaceCreateSchema, 8_000);
    const currencyOption = CURRENCIES.find((c) => c.code === input.currencyCode);
    if (!currencyOption) {
      throw new ApiError(400, 'validation_error', 'Unsupported currency code.');
    }

    const db = getDb();
    const now = new Date();

    const created = await db.transaction(async (tx) => {
      // Serialize concurrent workspace creation for the same account
      await tx
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.id, ctx.user.id))
        .for('update');

      const memberships = await tx
        .select({
          role: schema.member.role,
          organizationId: schema.organization.id,
          plan: schema.organization.plan,
          subscriptionStatus: schema.organization.subscriptionStatus,
          trialEndsAt: schema.organization.trialEndsAt,
          gracePeriodEndsAt: schema.organization.gracePeriodEndsAt,
        })
        .from(schema.member)
        .innerJoin(
          schema.organization,
          eq(schema.member.organizationId, schema.organization.id)
        )
        .where(eq(schema.member.userId, ctx.user.id));

      // Count and evaluate plan eligibility ONLY on actively paid organizations owned by this user
      // (blocking unpaid 'trialing' and 'past_due' grace states from spawning 9 permanent Free workspaces).
      const ownedOrgs = memberships.filter((m) => m.role === 'owner');
      const hasPaidOwnedOrg = ownedOrgs.some((m) => {
        if (m.subscriptionStatus !== 'active') return false;
        const eff = getEffectivePlan(m, now);
        return eff === 'pro' || eff === 'business';
      });

      if (!hasPaidOwnedOrg) {
        throw new ApiError(
          403,
          'plan_required',
          'Creating additional workspaces requires an active Pro or Business plan.'
        );
      }

      if (ownedOrgs.length >= MAX_OWNED_WORKSPACES) {
        throw new ApiError(
          409,
          'plan_limit',
          `You can own up to ${MAX_OWNED_WORKSPACES} workspaces per account.`
        );
      }

      const newOrgId = `org_${randomBytes(12).toString('hex')}`;
      const slug = `ws-${randomBytes(8).toString('hex')}`;

      // Strict tenant & billing isolation: always start on Free with 1 seat and zero cloned Dodo/Stripe IDs
      await tx.insert(schema.organization).values({
        id: newOrgId,
        name: input.name,
        slug,
        type: 'personal',
        plan: 'free',
        subscriptionStatus: 'active',
        seatsPurchased: 1,
        createdAt: now,
        updatedAt: now,
      });

      await tx.insert(schema.member).values({
        id: `mem_${randomBytes(12).toString('hex')}`,
        organizationId: newOrgId,
        userId: ctx.user.id,
        role: 'owner',
        createdAt: now,
      });

      await tx.insert(schema.businessProfiles).values({
        organizationId: newOrgId,
        name: '',
        ownerName: ctx.user.name?.trim() || '',
        email: ctx.user.email,
        emailVerified: Boolean(ctx.user.emailVerified),
        defaultCurrency: currencyOption.code,
        defaultCurrencySymbol: currencyOption.symbol,
        defaultTaxRateBps: 0,
        defaultPaymentTerms: 'Net 15 Days',
        defaultTemplateStyle: 'classic',
        defaultInvoiceLanguage: 'en',
        isDefault: true,
        createdAt: now,
        updatedAt: now,
      });

      await writeAuditLog(
        {
          organizationId: newOrgId,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: 'owner',
          action: 'workspace.created',
          entityType: 'organization',
          entityId: newOrgId,
          diff: {
            name: input.name,
            currencyCode: currencyOption.code,
            plan: 'free',
            seatsPurchased: 1,
            switched: input.switchToNew,
          },
          req,
        },
        tx
      );

      if (input.switchToNew) {
        await tx
          .update(schema.user)
          .set({
            activeOrganizationId: newOrgId,
            updatedAt: now,
          })
          .where(eq(schema.user.id, ctx.user.id));

        if (!ctx.sessionId.startsWith('clerk:')) {
          await tx
            .update(schema.session)
            .set({
              activeOrganizationId: newOrgId,
              updatedAt: now,
            })
            .where(eq(schema.session.id, ctx.sessionId));
        }
      }

      return {
        workspace: {
          id: newOrgId,
          name: input.name,
          currencyCode: currencyOption.code,
          role: 'owner' as const,
          plan: 'free' as const,
          effectivePlan: 'free' as const,
        },
        switched: input.switchToNew,
      };
    });

    return jsonNoStore(created, 201);
  } catch (err) {
    return handleApiError(err);
  }
}
