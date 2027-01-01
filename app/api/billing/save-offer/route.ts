import { and, eq, like, sql } from 'drizzle-orm';
import { getBillingProvider } from '../../../../lib/billing/dodo';
import {
  getSaveOfferSpec,
  lockSaveOfferAllocation,
  PENDING_SAVE_OFFER_PREFIX,
  pruneStalePendingSaveOffers,
  SAVE_OFFER_GLOBAL_CAP,
} from '../../../../lib/billing/retention';
import { writeAuditLog } from '../../../../lib/server/audit';
import { getDb } from '../../../../lib/server/db';
import { withOrgScope } from '../../../../lib/server/db/orgScope';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  sanitizeErrorForLog,
} from '../../../../lib/server/http';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Claims the first-10-customers retention discount (50% off 3 months on Monthly,
 * 25% off next renewal on Annual), replacing EARLY25 so discounts never stack.
 */
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'billing:manage');
    await enforceRateLimit({
      key: `billing-save:${ctx.user.id}`,
      limit: 10,
      windowSeconds: 300,
      req,
    });

    const provider = getBillingProvider();
    if (!provider.isConfigured()) {
      throw new ApiError(503, 'billing_unavailable', 'Billing service is currently unavailable.');
    }

    const db = getDb();
    const now = new Date();

    // Phase 1: Acquire advisory lock + org row lock, verify live status & interval, reserve spot, commit BEFORE Dodo HTTP.
    const reservation = await db.transaction(async (tx) => {
      await lockSaveOfferAllocation(tx);
      await pruneStalePendingSaveOffers(tx, now);

      const lockedOrg = await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      const subscriptionId = lockedOrg.billingSubscriptionId;
      if (!subscriptionId || lockedOrg.subscriptionStatus === 'canceled') {
        throw new ApiError(400, 'no_active_subscription', 'No active paid subscription found.');
      }

      if (lockedOrg.subscriptionStatus === 'past_due') {
        throw new ApiError(
          409,
          'conflict',
          'Please update your payment method before claiming a retention discount.',
          { reason: 'subscription_past_due' }
        );
      }

      if (lockedOrg.subscriptionStatus === 'trialing') {
        throw new ApiError(
          409,
          'save_offer_trial_only',
          'This retention offer is reserved for paid subscriptions after your free trial ends. Cancel anytime before Day 7 to pay $0.'
        );
      }

      if (lockedOrg.billingProvider !== provider.providerName) {
        throw new ApiError(
          400,
          'no_active_subscription',
          'No active Dodo Payments subscription found.'
        );
      }

      if (lockedOrg.billingInterval !== 'month' && lockedOrg.billingInterval !== 'year') {
        throw new ApiError(
          400,
          'validation_error',
          'Active subscription billing interval is missing. Please contact support.'
        );
      }

      const spec = getSaveOfferSpec(lockedOrg.billingInterval);

      if (lockedOrg.saveOfferClaimedAt || lockedOrg.saveOfferCode) {
        throw new ApiError(
          409,
          'save_offer_already_claimed',
          'This workspace has already claimed the retention discount.'
        );
      }

      const [existingClaim] = await tx
        .select({
          id: schema.billingSaveOffers.id,
          code: schema.billingSaveOffers.code,
        })
        .from(schema.billingSaveOffers)
        .where(eq(schema.billingSaveOffers.organizationId, ctx.organization.id))
        .limit(1);

      if (existingClaim) {
        if (existingClaim.code.startsWith(PENDING_SAVE_OFFER_PREFIX)) {
          throw new ApiError(
            409,
            'conflict',
            'Your retention discount claim is already being processed. Please wait a moment and try again.'
          );
        }
        throw new ApiError(
          409,
          'save_offer_already_claimed',
          'This workspace has already claimed the retention discount.'
        );
      }

      const [countRes] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.billingSaveOffers);
      const totalClaimed = Number(countRes?.count ?? 0);

      if (totalClaimed >= SAVE_OFFER_GLOBAL_CAP) {
        throw new ApiError(
          409,
          'save_offer_exhausted',
          'All 10 retention discount spots have been claimed.'
        );
      }

      const [inserted] = await tx
        .insert(schema.billingSaveOffers)
        .values({
          organizationId: ctx.organization.id,
          userId: ctx.user.id,
          subscriptionId,
          code: `${PENDING_SAVE_OFFER_PREFIX}${spec.code}`,
          discountPercent: spec.discountPercent,
          cycles: spec.cycles,
          claimedAt: now,
        })
        .returning({ id: schema.billingSaveOffers.id });

      return {
        id: inserted.id,
        subscriptionId,
        spec,
        cancelAtPeriodEnd: lockedOrg.cancelAtPeriodEnd,
        spotsRemaining: Math.max(0, SAVE_OFFER_GLOBAL_CAP - (totalClaimed + 1)),
      };
    });

    const { subscriptionId, spec } = reservation;

    // Phase 2: Call Dodo outside all Postgres locks/transactions.
    try {
      await provider.applySubscriptionDiscount({
        subscriptionId,
        discountCode: spec.code,
      });
    } catch (err) {
      await db
        .delete(schema.billingSaveOffers)
        .where(
          and(
            eq(schema.billingSaveOffers.id, reservation.id),
            like(schema.billingSaveOffers.code, `${PENDING_SAVE_OFFER_PREFIX}%`)
          )
        )
        .catch((cleanupErr) => {
          console.error(
            '[billing/save-offer] failed to release pending reservation:',
            sanitizeErrorForLog(cleanupErr)
          );
        });
      throw err;
    }

    let cancelResumeFailed = false;
    if (reservation.cancelAtPeriodEnd) {
      try {
        await provider.cancelSubscriptionAtPeriodEnd({
          subscriptionId,
          cancelAtPeriodEnd: false,
        });
      } catch (resumeErr) {
        cancelResumeFailed = true;
        console.error('[billing/save-offer] reconciliation_needed: discount applied but resume failed', {
          organizationId: ctx.organization.id,
          subscriptionId,
          code: spec.code,
          error: sanitizeErrorForLog(resumeErr),
        });
      }
    }

    // Phase 3: Re-lock org, verify subscription was not detached, finalize spot & audit log.
    const finalizedAt = new Date();
    try {
      const phase3Result = await db.transaction(async (tx) => {
        const lockedOrg = await withOrgScope(ctx.organization.id, tx).lockOrgForUpdate();
        if (
          !lockedOrg ||
          lockedOrg.billingSubscriptionId !== subscriptionId ||
          lockedOrg.subscriptionStatus === 'canceled'
        ) {
          // Dodo already applied the discount in Phase 2; finalize the billingSaveOffers record
          // rather than leaving it in PENDING: state, without mutating the detached/canceled org.
          await tx
            .update(schema.billingSaveOffers)
            .set({
              code: spec.code,
              claimedAt: finalizedAt,
            })
            .where(eq(schema.billingSaveOffers.id, reservation.id));
          return { conflict: true as const };
        }

        await tx
          .update(schema.billingSaveOffers)
          .set({
            code: spec.code,
            claimedAt: finalizedAt,
          })
          .where(eq(schema.billingSaveOffers.id, reservation.id));

        await tx
          .update(schema.organization)
          .set({
            ...(cancelResumeFailed ? {} : { cancelAtPeriodEnd: false }),
            saveOfferClaimedAt: finalizedAt,
            saveOfferCode: spec.code,
            updatedAt: finalizedAt,
          })
          .where(eq(schema.organization.id, ctx.organization.id));

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'billing.save_offer_claimed',
            entityType: 'organization',
            entityId: ctx.organization.id,
            diff: {
              code: spec.code,
              discountPercent: spec.discountPercent,
              cycles: spec.cycles,
              ...(cancelResumeFailed ? { cancelResumePendingReconciliation: true } : {}),
            },
            req,
          },
          tx
        );
        return { conflict: false as const };
      });
      if (phase3Result.conflict) {
        throw new ApiError(
          409,
          'conflict',
          'Workspace subscription changed while applying your retention discount.'
        );
      }
    } catch (phase3Err) {
      if (phase3Err instanceof ApiError) {
        throw phase3Err;
      }
      console.error(
        '[billing/save-offer] reconciliation_needed: Dodo discount applied but Phase 3 DB finalize failed',
        {
          organizationId: ctx.organization.id,
          subscriptionId,
          reservationId: reservation.id,
          code: spec.code,
          error: sanitizeErrorForLog(phase3Err),
        }
      );
      await db
        .update(schema.billingSaveOffers)
        .set({
          code: spec.code,
          claimedAt: finalizedAt,
        })
        .where(eq(schema.billingSaveOffers.id, reservation.id))
        .catch(() => {});
      await db
        .update(schema.organization)
        .set({
          saveOfferClaimedAt: finalizedAt,
          saveOfferCode: spec.code,
          updatedAt: finalizedAt,
        })
        .where(eq(schema.organization.id, ctx.organization.id))
        .catch(() => {});
      throw phase3Err;
    }

    return jsonNoStore({
      ok: true,
      code: spec.code,
      discountPercent: spec.discountPercent,
      cycles: spec.cycles,
      label: spec.label,
      spotsRemaining: reservation.spotsRemaining,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
