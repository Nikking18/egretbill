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
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  resolveAppOrigin,
} from '../../../../lib/server/http';
import { clientIp, trialIpHash } from '../../../../lib/server/ip';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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

    const isSameProvider = ctx.organization.billingProvider === provider.providerName;
    const providerCustomerId = isSameProvider ? ctx.organization.billingCustomerId : null;
    const providerSubscriptionId = isSameProvider ? ctx.organization.billingSubscriptionId : null;

    // Prevent double-subscribing an organization that already has an active paid subscription
    // on the active billing provider. Redirect them directly to the Billing Portal to change plans.
    if (
      providerSubscriptionId &&
      providerCustomerId &&
      ctx.organization.subscriptionStatus !== 'canceled'
    ) {
      const portal = await provider.createPortalSession({
        customerId: providerCustomerId,
        returnUrl: `${origin}/settings/billing`,
      });
      return jsonNoStore({
        action: 'portal',
        url: portal.url,
      });
    }

    // Prevent charging an organization that already has complimentary/admin-granted active access
    // on the requested plan (or a higher tier) — while still allowing legacy-provider migrations
    // that carry a billingSubscriptionId from another provider.
    if (
      !ctx.organization.billingSubscriptionId &&
      ctx.organization.subscriptionStatus === 'active' &&
      (ctx.organization.plan === input.plan ||
        (ctx.organization.plan === 'business' && input.plan === 'pro'))
    ) {
      throw new ApiError(
        409,
        'already_subscribed',
        `Your workspace already has active ${ctx.organization.plan === 'business' ? 'Business' : 'Pro'} access.`
      );
    }

    const cookiePromo = parsePromoFromCookieHeader(req.headers.get('cookie'));
    const resolvedPromo = normalizePromoCode(input.promoCode) ?? cookiePromo.promo;
    const resolvedSource = sanitizePromoSource(input.promoSource) ?? cookiePromo.source;

    const seats = input.plan === 'business' ? clampBusinessSeats(input.seats) : 1;
    const ipHash = trialIpHash(clientIp(req.headers));
    const db = getDb();
    const trial = await getTrialEligibility(db, ctx.user.id, ipHash, ctx.user.trialClaimedAt);

    const checkout = await provider.createCheckoutSession({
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
