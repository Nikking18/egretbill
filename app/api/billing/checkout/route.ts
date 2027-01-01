import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { clampBusinessSeats, MAX_BUSINESS_SEATS } from '../../../../lib/billing/plans';
import {
  normalizePromoCode,
  parsePromoFromCookieHeader,
  sanitizePromoSource,
} from '../../../../lib/billing/promo';
import { getBillingProvider } from '../../../../lib/billing/dodo';
import { getTrialEligibility } from '../../../../lib/billing/retention';
import { writeAuditLog } from '../../../../lib/server/audit';
import { getDb } from '../../../../lib/server/db';
import { withOrgScope } from '../../../../lib/server/db/orgScope';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  resolveAppOrigin,
  sanitizeErrorForLog,
} from '../../../../lib/server/http';
import { clientIp, trialIpHash } from '../../../../lib/server/ip';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TRIAL_PENDING_PROVIDER = 'trial_pending';
const TRIAL_RESERVATION_TTL_MS = 24 * 60 * 60_000;

function advisoryLockKeysForTag(tag: string): [number, number] {
  const digest = createHash('sha256').update(tag).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

const CheckoutRequestSchema = z.object({
  plan: z.enum(['pro', 'business']),
  interval: z.enum(['month', 'year']).default('month'),
  seats: z.number().int().min(3).max(MAX_BUSINESS_SEATS).optional(),
  promoCode: z.string().trim().max(32).optional(),
  promoSource: z.string().trim().max(64).optional(),
  acceptedTermsVersion: z.string().trim().max(40).optional(),
});

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'billing:manage');
    await enforceRateLimit({
      key: `billing:${ctx.user.id}`,
      limit: 20,
      windowSeconds: 300,
      req,
    });

    const input = await parseJsonBody(req, CheckoutRequestSchema, 16_000);
    const provider = getBillingProvider();
    if (!provider.isConfigured()) {
      throw new ApiError(
        503,
        'billing_unavailable',
        'Billing is currently being configured. Please try again shortly.'
      );
    }

    const origin = resolveAppOrigin(req);

    const cookiePromo = parsePromoFromCookieHeader(req.headers.get('cookie'));
    const resolvedPromo = normalizePromoCode(input.promoCode) ?? cookiePromo.promo;
    const resolvedSource = sanitizePromoSource(input.promoSource) ?? cookiePromo.source;

    const seats = input.plan === 'business' ? clampBusinessSeats(input.seats) : 1;
    const ipHash = trialIpHash(clientIp(req.headers));
    const db = getDb();
    const now = new Date();

    const prep = await db.transaction(async (tx) => {
      const lockedOrg = await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      const isSameProvider = lockedOrg.billingProvider === provider.providerName;
      const providerCustomerId = isSameProvider ? lockedOrg.billingCustomerId : null;
      const providerSubscriptionId = isSameProvider ? lockedOrg.billingSubscriptionId : null;

      // Prevent double-subscribing an organization that already has an active paid subscription
      // on the active billing provider. Redirect them directly to the Billing Portal to change plans.
      if (
        providerSubscriptionId &&
        providerCustomerId &&
        lockedOrg.subscriptionStatus !== 'canceled'
      ) {
        return {
          mode: 'portal' as const,
          providerCustomerId,
        };
      }

      // Prevent charging an organization that already has complimentary/admin-granted active access
      // on the requested plan (or a higher tier) — while still allowing legacy-provider migrations
      // that carry a billingSubscriptionId from another provider.
      if (
        !lockedOrg.billingSubscriptionId &&
        lockedOrg.subscriptionStatus === 'active' &&
        (lockedOrg.plan === input.plan ||
          (lockedOrg.plan === 'business' && input.plan === 'pro'))
      ) {
        throw new ApiError(
          409,
          'already_subscribed',
          `Your workspace already has active ${lockedOrg.plan === 'business' ? 'Business' : 'Pro'} access.`
        );
      }

      let trial = await getTrialEligibility(
        tx,
        ctx.user.id,
        ipHash,
        ctx.user.trialClaimedAt
      );
      let reservedForOrg = false;

      if (trial.eligible) {
        const userKey = `user:${ctx.user.id}`;
        const ipKey = `ip:${ipHash}`;
        const lockTags = [ipKey, userKey].sort();
        for (const tag of lockTags) {
          const [k1, k2] = advisoryLockKeysForTag(`checkout_trial:${tag}`);
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${k1}, ${k2})`);
        }

        // Re-verify permanent claims after acquiring advisory locks
        trial = await getTrialEligibility(
          tx,
          ctx.user.id,
          ipHash,
          ctx.user.trialClaimedAt
        );

        if (trial.eligible) {
          const cutoff = new Date(now.getTime() - TRIAL_RESERVATION_TTL_MS);
          const activePending = await tx
            .select({
              providerEventId: schema.webhookEvents.providerEventId,
              organizationId: schema.webhookEvents.organizationId,
              payloadSummary: schema.webhookEvents.payloadSummary,
            })
            .from(schema.webhookEvents)
            .where(
              and(
                eq(schema.webhookEvents.provider, TRIAL_PENDING_PROVIDER),
                inArray(schema.webhookEvents.providerEventId, [userKey, ipKey]),
                gt(schema.webhookEvents.receivedAt, cutoff)
              )
            );

          const userConflict = activePending.find((row) => {
            if (row.providerEventId !== userKey) return false;
            const rowOrgId =
              (row.payloadSummary as { orgId?: string } | null)?.orgId ?? row.organizationId;
            return Boolean(rowOrgId && rowOrgId !== ctx.organization.id);
          });
          const ipConflict = activePending.find((row) => {
            if (row.providerEventId !== ipKey) return false;
            const rowOrgId =
              (row.payloadSummary as { orgId?: string } | null)?.orgId ?? row.organizationId;
            return Boolean(rowOrgId && rowOrgId !== ctx.organization.id);
          });

          if (userConflict) {
            trial = { eligible: false, reason: 'already_used', trialDays: 0 };
          } else if (ipConflict) {
            trial = { eligible: false, reason: 'ip_used', trialDays: 0 };
          } else {
            for (const key of [userKey, ipKey]) {
              await tx
                .insert(schema.webhookEvents)
                .values({
                  provider: TRIAL_PENDING_PROVIDER,
                  providerEventId: key,
                  eventType: 'trial.pending',
                  organizationId: ctx.organization.id,
                  status: 'received',
                  signatureValid: true,
                  attempts: 1,
                  payloadSummary: { orgId: ctx.organization.id },
                  receivedAt: now,
                })
                .onConflictDoUpdate({
                  target: [schema.webhookEvents.provider, schema.webhookEvents.providerEventId],
                  set: {
                    organizationId: ctx.organization.id,
                    status: 'received',
                    attempts: 1,
                    payloadSummary: { orgId: ctx.organization.id },
                    receivedAt: now,
                    processedAt: null,
                  },
                });
            }
            reservedForOrg = true;
          }
        }
      }

      return {
        mode: 'checkout' as const,
        providerCustomerId,
        trial,
        reservedForOrg,
      };
    });

    if (prep.mode === 'portal') {
      const portal = await provider.createPortalSession({
        customerId: prep.providerCustomerId,
        returnUrl: `${origin}/settings/billing`,
      });
      return jsonNoStore({
        action: 'portal',
        url: portal.url,
      });
    }

    const { trial, providerCustomerId, reservedForOrg } = prep;
    let checkout: Awaited<ReturnType<typeof provider.createCheckoutSession>>;
    try {
      checkout = await provider.createCheckoutSession({
        organizationId: ctx.organization.id,
        plan: input.plan,
        interval: input.interval,
        seats,
        customerEmail: ctx.user.email,
        existingCustomerId: providerCustomerId,
        discountCode: resolvedPromo?.code ?? null,
        promoSource: resolvedSource,
        trialPeriodDays: trial.trialDays,
        trialUserId: trial.eligible ? ctx.user.id : null,
        trialIpHash: trial.eligible ? ipHash : null,
        successUrl: `${origin}/settings/billing?checkout=success`,
        cancelUrl: `${origin}/pricing?checkout=canceled`,
      });
    } catch (err) {
      if (reservedForOrg) {
        await db
          .delete(schema.webhookEvents)
          .where(
            and(
              eq(schema.webhookEvents.provider, TRIAL_PENDING_PROVIDER),
              eq(schema.webhookEvents.organizationId, ctx.organization.id)
            )
          )
          .catch((cleanupErr) => {
            console.error(
              '[billing/checkout] failed to release trial reservation:',
              sanitizeErrorForLog(cleanupErr)
            );
          });
      }
      throw err;
    }

    if (input.acceptedTermsVersion) {
      await writeAuditLog({
        organizationId: ctx.organization.id,
        actorUserId: ctx.user.id,
        actorType: 'user',
        actorRole: ctx.role,
        action: 'billing.terms_accepted',
        entityType: 'billing_checkout',
        entityId: checkout.sessionId,
        diff: {
          termsVersion: input.acceptedTermsVersion,
          plan: input.plan,
          interval: input.interval,
          seats,
          acceptedAt: new Date().toISOString(),
        },
        req,
      });
    }

    return jsonNoStore({
      action: 'checkout',
      url: checkout.url,
      sessionId: checkout.sessionId,
      appliedPromoCode: resolvedPromo?.code ?? null,
      trialApplied: trial.eligible,
      trialDays: trial.trialDays,
      ...(trial.reason ? { trialIneligibleReason: trial.reason } : {}),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
