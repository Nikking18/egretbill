import { and, eq, gte, isNotNull, like, lt, ne, notLike, or, sql } from 'drizzle-orm';
import type { DbOrTx } from '../server/db';
import * as schema from '../server/db/schema';
import type { BillingInterval } from './plans';

export const PAID_TRIAL_DAYS = 7;
export const SAVE_OFFER_GLOBAL_CAP = 10;
export const SAVE_OFFER_ADVISORY_LOCK_KEY = 7340119;
export const PENDING_SAVE_OFFER_PREFIX = 'PENDING:';
export const PENDING_SAVE_OFFER_TTL_MS = 5 * 60_000;

export function isPendingSaveOfferCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && code.startsWith(PENDING_SAVE_OFFER_PREFIX);
}

/**
 * Deletes abandoned `PENDING:` reservation rows older than 5 minutes so crashed
 * requests never permanently consume the 10-customer global cap.
 */
export async function pruneStalePendingSaveOffers(
  tx: DbOrTx,
  now: Date = new Date()
): Promise<void> {
  const staleCutoff = new Date(now.getTime() - PENDING_SAVE_OFFER_TTL_MS);
  await tx
    .delete(schema.billingSaveOffers)
    .where(
      and(
        like(schema.billingSaveOffers.code, `${PENDING_SAVE_OFFER_PREFIX}%`),
        lt(schema.billingSaveOffers.claimedAt, staleCutoff)
      )
    );
}

export interface SaveOfferSpec {
  code: string;
  discountPercent: number;
  cycles: number;
  label: string;
}

export function getSaveOfferSpec(interval: BillingInterval | null | undefined): SaveOfferSpec {
  if (interval === 'year') {
    return {
      code: process.env.DODO_DISCOUNT_SAVE_YEARLY?.trim() || 'STAY25Y',
      discountPercent: 25,
      cycles: 1,
      label: '25% off your next annual renewal',
    };
  }
  return {
    code: process.env.DODO_DISCOUNT_SAVE_MONTHLY?.trim() || 'STAY50M',
    discountPercent: 50,
    cycles: 3,
    label: '50% off for your next 3 months',
  };
}

export interface TrialEligibility {
  eligible: boolean;
  reason?: 'already_used' | 'ip_used';
  trialDays: number;
}

/**
 * Checks whether the current user and hashed network IP can receive a 7-day free trial.
 * Strictly 1 trial per user account and 1 trial per hashed IP address (privacy-safe HMAC).
 */
export async function getTrialEligibility(
  db: DbOrTx,
  userId: string,
  ipHash: string | null,
  legacyTrialClaimedAt?: Date | null,
  excludeOrganizationId?: string
): Promise<TrialEligibility> {
  if (legacyTrialClaimedAt) {
    return { eligible: false, reason: 'already_used', trialDays: 0 };
  }

  const conditions = ipHash
    ? or(eq(schema.trialClaims.userId, userId), eq(schema.trialClaims.ipHash, ipHash))
    : eq(schema.trialClaims.userId, userId);

  const existing = await db
    .select({
      userId: schema.trialClaims.userId,
      ipHash: schema.trialClaims.ipHash,
    })
    .from(schema.trialClaims)
    .where(conditions)
    .limit(1);

  if (existing.length > 0) {
    const row = existing[0];
    if (row.userId === userId) {
      return { eligible: false, reason: 'already_used', trialDays: 0 };
    }
    return { eligible: false, reason: 'ip_used', trialDays: 0 };
  }

  const otherTrialConditions = [
    eq(schema.member.userId, userId),
    eq(schema.member.role, 'owner'),
    eq(schema.organization.subscriptionStatus, 'trialing'),
    ne(schema.organization.plan, 'free'),
    isNotNull(schema.organization.trialEndsAt),
  ];
  if (excludeOrganizationId) {
    otherTrialConditions.push(ne(schema.organization.id, excludeOrganizationId));
  }
  const [otherTrialingOrg] = await db
    .select({ id: schema.organization.id })
    .from(schema.member)
    .innerJoin(
      schema.organization,
      eq(schema.member.organizationId, schema.organization.id)
    )
    .where(and(...otherTrialConditions))
    .limit(1);

  if (otherTrialingOrg) {
    return { eligible: false, reason: 'already_used', trialDays: 0 };
  }

  return { eligible: true, trialDays: PAID_TRIAL_DAYS };
}

/**
 * Idempotently records a claimed 7-day trial once Dodo confirms the subscription activated.
 */
export async function recordTrialClaim(
  tx: DbOrTx,
  params: { userId: string; ipHash: string; organizationId: string; now?: Date }
): Promise<void> {
  const now = params.now ?? new Date();
  await tx
    .insert(schema.trialClaims)
    .values({
      userId: params.userId,
      ipHash: params.ipHash,
      organizationId: params.organizationId,
      claimedAt: now,
    })
    .onConflictDoNothing();

  await tx
    .update(schema.user)
    .set({ trialClaimedAt: now, updatedAt: now })
    .where(eq(schema.user.id, params.userId));
}

export interface SaveOfferStatus {
  eligible: boolean;
  claimed: boolean;
  spotsRemaining: number;
  totalCap: number;
  code: string | null;
  discountPercent: number;
  cycles: number;
  label: string;
}

export async function getSaveOfferStatus(
  db: DbOrTx,
  organizationId: string,
  interval: BillingInterval | null | undefined,
  hasActivePaidSubscription: boolean,
  isInFreeTrial = false,
  now: Date = new Date()
): Promise<SaveOfferStatus> {
  const spec = getSaveOfferSpec(interval);
  const staleCutoff = new Date(now.getTime() - PENDING_SAVE_OFFER_TTL_MS);
  const activeClaimCondition = or(
    notLike(schema.billingSaveOffers.code, `${PENDING_SAVE_OFFER_PREFIX}%`),
    gte(schema.billingSaveOffers.claimedAt, staleCutoff)
  );

  const [countRes] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.billingSaveOffers)
    .where(activeClaimCondition);
  const totalClaimed = Number(countRes?.count ?? 0);
  const spotsRemaining = Math.max(0, SAVE_OFFER_GLOBAL_CAP - totalClaimed);

  const [existingClaim] = await db
    .select({ id: schema.billingSaveOffers.id })
    .from(schema.billingSaveOffers)
    .where(
      and(
        eq(schema.billingSaveOffers.organizationId, organizationId),
        activeClaimCondition
      )
    )
    .limit(1);

  const claimed = Boolean(existingClaim);
  const eligible = hasActivePaidSubscription && !isInFreeTrial && !claimed && spotsRemaining > 0;

  return {
    eligible,
    claimed,
    spotsRemaining,
    totalCap: SAVE_OFFER_GLOBAL_CAP,
    code: eligible ? spec.code : null,
    discountPercent: spec.discountPercent,
    cycles: spec.cycles,
    label: spec.label,
  };
}

/**
 * Acquires a transaction-scoped lock so the global 10-customer cap cannot be
 * exceeded under concurrent requests.
 */
export async function lockSaveOfferAllocation(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${SAVE_OFFER_ADVISORY_LOCK_KEY})`);
}
