import { and, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { writeAuditLog } from '../server/audit';
import { getDb, type DbOrTx } from '../server/db';
import * as schema from '../server/db/schema';
import {
  claimWebhookEvent,
  finalizeWebhookEvent,
  getLastProcessedEventTimestamp,
  isStaleEventTimestamp,
} from '../server/webhooks';
import { BILLING_GRACE_PERIOD_DAYS, BUSINESS_INCLUDED_SEATS } from './plans';
import { recordTrialClaim } from './retention';
import type {
  NormalizedBillingEvent,
  NormalizedSubscriptionSnapshot,
} from './provider';
import { getBillingProvider } from './dodo';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function parseDetachedSubscriptionMetadata(metadataText: string | null | undefined): {
  detachedSubId: string | null;
  detachedSubIds: Set<string>;
  detachedAt: Date | null;
} {
  if (!metadataText || !metadataText.trim()) {
    return { detachedSubId: null, detachedSubIds: new Set(), detachedAt: null };
  }
  try {
    const parsed = JSON.parse(metadataText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { detachedSubId: null, detachedSubIds: new Set(), detachedAt: null };
    }
    const detachedSubIds = new Set<string>();
    const detachedSubId =
      typeof parsed.detachedSubId === 'string' && parsed.detachedSubId.trim()
        ? parsed.detachedSubId.trim()
        : null;
    if (detachedSubId) {
      detachedSubIds.add(detachedSubId);
    }
    if (Array.isArray(parsed.detachedSubIds)) {
      for (const item of parsed.detachedSubIds) {
        if (typeof item === 'string' && item.trim()) {
          detachedSubIds.add(item.trim());
        }
      }
    }
    const rawDetachedAt =
      typeof parsed.detachedAt === 'string' ? new Date(parsed.detachedAt) : null;
    const detachedAt =
      rawDetachedAt && !Number.isNaN(rawDetachedAt.getTime()) ? rawDetachedAt : null;
    return { detachedSubId, detachedSubIds, detachedAt };
  } catch {
    return { detachedSubId: null, detachedSubIds: new Set(), detachedAt: null };
  }
}

function isDetachedSubscriptionId(
  detached: ReturnType<typeof parseDetachedSubscriptionMetadata>,
  subId: string | null | undefined
): boolean {
  return Boolean(subId && detached.detachedSubIds.has(subId));
}

async function resolveTargetOrg(
  executor: DbOrTx,
  hint: {
    organizationId?: string | null;
    subscriptionId?: string | null;
    customerId?: string | null;
  }
): Promise<typeof schema.organization.$inferSelect | null> {
  if (hint.organizationId) {
    const [byId] = await executor
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, hint.organizationId))
      .limit(1);
    if (byId) return byId;
  }

  if (hint.subscriptionId) {
    const [bySub] = await executor
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.billingSubscriptionId, hint.subscriptionId))
      .limit(1);
    if (bySub) return bySub;
  }

  if (hint.customerId) {
    const [byCust] = await executor
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.billingCustomerId, hint.customerId))
      .limit(1);
    if (byCust) return byCust;
  }

  return null;
}

async function getLastSubOrPaymentTimestamp(
  params: {
    provider: string;
    excludeEventId: string;
    organizationId: string;
    subscriptionId?: string | null;
  },
  tx: DbOrTx
): Promise<Date | null> {
  const subFilter = params.subscriptionId
    ? { summaryKey: 'subscriptionId', summaryValue: params.subscriptionId }
    : {};
  const [lastSubTs, lastPayTs, lastOrgSubTs] = await Promise.all([
    getLastProcessedEventTimestamp(
      {
        provider: params.provider,
        excludeEventId: params.excludeEventId,
        organizationId: params.organizationId,
        eventTypePrefix: 'subscription.',
        ...subFilter,
      },
      tx
    ),
    getLastProcessedEventTimestamp(
      {
        provider: params.provider,
        excludeEventId: params.excludeEventId,
        organizationId: params.organizationId,
        eventTypePrefix: 'payment.',
        ...subFilter,
      },
      tx
    ),
    params.subscriptionId
      ? getLastProcessedEventTimestamp(
          {
            provider: params.provider,
            excludeEventId: params.excludeEventId,
            organizationId: params.organizationId,
            eventTypePrefix: 'subscription.',
          },
          tx
        )
      : Promise.resolve(null),
  ]);

  let latest: Date | null = null;
  for (const ts of [lastSubTs, lastPayTs, lastOrgSubTs]) {
    if (ts && (!latest || ts.getTime() > latest.getTime())) {
      latest = ts;
    }
  }
  return latest;
}

async function isOrgEligibleForTrialGrant(
  executor: DbOrTx,
  org: typeof schema.organization.$inferSelect,
  snapshot: NormalizedSubscriptionSnapshot
): Promise<boolean> {
  const ownerMembers = await executor
    .select({
      userId: schema.member.userId,
      trialClaimedAt: schema.user.trialClaimedAt,
    })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
    .where(
      and(
        eq(schema.member.organizationId, org.id),
        eq(schema.member.role, 'owner')
      )
    );

  const userIdSet = new Set<string>();
  if (snapshot.trialUserId) {
    userIdSet.add(snapshot.trialUserId);
  }
  for (const owner of ownerMembers) {
    userIdSet.add(owner.userId);
  }
  const userIds = Array.from(userIdSet);

  const claimFilters = [];
  if (userIds.length > 0) {
    claimFilters.push(inArray(schema.trialClaims.userId, userIds));
  }
  if (snapshot.trialIpHash) {
    claimFilters.push(eq(schema.trialClaims.ipHash, snapshot.trialIpHash));
  }

  let hasOwnOrgClaim = false;
  if (claimFilters.length > 0) {
    const claims = await executor
      .select({
        userId: schema.trialClaims.userId,
        ipHash: schema.trialClaims.ipHash,
        organizationId: schema.trialClaims.organizationId,
      })
      .from(schema.trialClaims)
      .where(claimFilters.length === 1 ? claimFilters[0] : or(...claimFilters));

    for (const claim of claims) {
      if (claim.organizationId === org.id) {
        hasOwnOrgClaim = true;
      } else {
        return false;
      }
    }
  }

  if (!hasOwnOrgClaim && ownerMembers.some((owner) => owner.trialClaimedAt !== null)) {
    return false;
  }

  if (userIds.length > 0) {
    const [otherTrialingOrg] = await executor
      .select({ id: schema.organization.id })
      .from(schema.member)
      .innerJoin(
        schema.organization,
        eq(schema.member.organizationId, schema.organization.id)
      )
      .where(
        and(
          inArray(schema.member.userId, userIds),
          eq(schema.member.role, 'owner'),
          ne(schema.organization.id, org.id),
          eq(schema.organization.subscriptionStatus, 'trialing'),
          ne(schema.organization.plan, 'free'),
          isNotNull(schema.organization.trialEndsAt)
        )
      )
      .limit(1);

    if (otherTrialingOrg) {
      return false;
    }
  }

  return true;
}

export async function applySubscriptionSnapshot(
  executor: DbOrTx,
  org: typeof schema.organization.$inferSelect,
  snapshot: NormalizedSubscriptionSnapshot,
  now: Date = new Date()
): Promise<typeof schema.organization.$inferSelect> {
  if (snapshot.subscriptionStatus === 'pending') {
    // Never downgrade or mutate an organization while a checkout/subscription is still pending.
    return org;
  }

  const isCanceled = snapshot.subscriptionStatus === 'canceled' || snapshot.plan === 'free';
  const incomingSubId = snapshot.sourceSubscriptionId ?? snapshot.subscriptionId;
  const detached = parseDetachedSubscriptionMetadata(org.metadata);
  if (isDetachedSubscriptionId(detached, incomingSubId)) {
    console.warn('[billing-sync] Ignoring webhook for admin-detached subscription', {
      organizationId: org.id,
      detachedSubscriptionId: incomingSubId,
      incomingStatus: snapshot.subscriptionStatus,
    });
    return org;
  }
  // Guard against out-of-order or historical webhooks from a prior subscription wiping a newer active plan.
  if (
    (isCanceled || snapshot.subscriptionStatus === 'past_due') &&
    org.billingSubscriptionId &&
    incomingSubId &&
    incomingSubId !== org.billingSubscriptionId
  ) {
    console.warn('[billing-sync] Ignoring stale subscription snapshot for non-active subscription', {
      organizationId: org.id,
      activeSubscriptionId: org.billingSubscriptionId,
      incomingSubscriptionId: incomingSubId,
      incomingStatus: snapshot.subscriptionStatus,
    });
    return org;
  }
  if (!isCanceled && snapshot.subscriptionStatus === 'trialing') {
    const eligibleForTrial = await isOrgEligibleForTrialGrant(executor, org, snapshot);
    if (!eligibleForTrial) {
      console.warn('[billing-sync] Blocked duplicate trial grant for ineligible org/user/IP', {
        organizationId: org.id,
        incomingSubscriptionId: incomingSubId,
      });
      return org;
    }
  }
  const nextPlan: 'free' | 'pro' | 'business' = isCanceled ? 'free' : snapshot.plan;
  const nextStatus: 'active' | 'trialing' | 'past_due' | 'canceled' = isCanceled
    ? 'canceled'
    : snapshot.subscriptionStatus;

  const nextGraceEnd =
    nextStatus === 'past_due'
      ? org.gracePeriodEndsAt ??
        new Date(now.getTime() + BILLING_GRACE_PERIOD_DAYS * 86_400_000)
      : null;

  const nextSeats = isCanceled
    ? 1
    : nextPlan === 'business'
      ? Math.max(BUSINESS_INCLUDED_SEATS, snapshot.seatsPurchased)
      : 1;

  const [updated] = await executor
    .update(schema.organization)
    .set({
      plan: nextPlan,
      type: nextPlan === 'business' ? 'team' : org.type,
      subscriptionStatus: nextStatus,
      seatsPurchased: nextSeats,
      billingProvider: snapshot.provider,
      billingInterval: isCanceled ? null : snapshot.billingInterval,
      billingCustomerId: snapshot.customerId ?? org.billingCustomerId,
      billingSubscriptionId: isCanceled ? null : (snapshot.subscriptionId ?? org.billingSubscriptionId),
      billingSeatItemId: isCanceled ? null : snapshot.seatItemId,
      currentPeriodEnd: isCanceled ? null : snapshot.currentPeriodEnd,
      cancelAtPeriodEnd: isCanceled ? false : snapshot.cancelAtPeriodEnd,
      ...(isCanceled ? { saveOfferCode: null } : {}),
      gracePeriodEndsAt: nextGraceEnd,
      // Persist unpaid Dodo trial window when trialing; clear once a paid cycle becomes active.
      ...(nextStatus === 'trialing' && snapshot.trialEndsAt
        ? { trialEndsAt: snapshot.trialEndsAt }
        : nextStatus === 'active' && !isCanceled
          ? { trialEndsAt: null }
          : {}),
      updatedAt: now,
    })
    .where(eq(schema.organization.id, org.id))
    .returning();

  // Persist 7-day trial claim (user + privacy-safe IP hash) once checkout activates.
  if (
    !isCanceled &&
    (nextStatus === 'active' || nextStatus === 'trialing') &&
    snapshot.trialApplied &&
    snapshot.trialUserId &&
    snapshot.trialIpHash
  ) {
    await recordTrialClaim(executor, {
      userId: snapshot.trialUserId,
      ipHash: snapshot.trialIpHash,
      organizationId: org.id,
      now,
    });
  }

  return updated;
}

export interface ProcessBillingEventResult {
  processed: boolean;
  duplicate: boolean;
  stale?: boolean;
  organizationId: string | null;
}

/**
 * Idempotently processes a verified billing webhook event inside a single database transaction.
 * Duplicate deliveries of the same provider event ID are ignored safely.
 */
export async function processBillingEvent(
  event: NormalizedBillingEvent,
  now: Date = new Date()
): Promise<ProcessBillingEventResult> {
  const db = getDb();

  return db.transaction(async (tx) => {
    // 1. Resolve target organization first (best-effort)
    let org: typeof schema.organization.$inferSelect | null = null;
    if (event.kind === 'subscription_sync') {
      org = await resolveTargetOrg(tx, {
        organizationId: event.snapshot.organizationId,
        subscriptionId: event.snapshot.subscriptionId ?? event.snapshot.sourceSubscriptionId,
        customerId: event.snapshot.customerId,
      });
    } else if (event.kind === 'payment_failed' || event.kind === 'payment_succeeded') {
      org = await resolveTargetOrg(tx, {
        organizationId: event.organizationId,
        subscriptionId: event.subscriptionId,
        customerId: event.customerId,
      });
    }

    // 2. Durable webhook_events idempotency claim (survives Redis outages & logs attempts)
    const fallbackSubId =
      event.kind === 'payment_failed' || event.kind === 'payment_succeeded'
        ? event.subscriptionId
        : event.kind === 'subscription_sync'
          ? event.snapshot.sourceSubscriptionId ?? event.snapshot.subscriptionId
          : null;
    const summaryWithSub: Record<string, unknown> | null =
      event.rawSummary || fallbackSubId
        ? {
            ...(event.rawSummary ?? {}),
            ...(fallbackSubId ? { subscriptionId: fallbackSubId } : {}),
          }
        : null;
    const claim = await claimWebhookEvent(
      {
        provider: event.provider,
        providerEventId: event.id,
        eventType: event.type,
        organizationId: org?.id ?? null,
        eventTimestamp: event.eventTimestamp ?? null,
        signatureValid: true,
        payloadSummary: summaryWithSub,
        now,
      },
      tx
    );

    if (!claim.claimed) {
      return { processed: false, duplicate: true, organizationId: org?.id ?? null };
    }

    // 3. Keep legacy billing_events table intact for backward compatibility
    const inserted = await tx
      .insert(schema.billingEvents)
      .values({
        id: event.id,
        provider: event.provider,
        type: event.type,
        organizationId: org?.id ?? null,
        processedAt: now,
        payloadSummary: claim.event.payloadSummary ?? null,
      })
      .onConflictDoNothing({ target: schema.billingEvents.id })
      .returning({ id: schema.billingEvents.id });

    if (inserted.length === 0) {
      await finalizeWebhookEvent(
        claim.event.id,
        'ignored_dup',
        { organizationId: org?.id ?? null, processedAt: now },
        tx
      );
      return { processed: false, duplicate: true, organizationId: org?.id ?? null };
    }

    if (!org || event.kind === 'ignored') {
      await finalizeWebhookEvent(
        claim.event.id,
        'processed',
        { organizationId: org?.id ?? null, processedAt: now },
        tx
      );
      return { processed: true, duplicate: false, organizationId: org?.id ?? null };
    }

    // Lock org row for concurrent webhook ordering safety
    const [lockedOrg] = await tx
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, org.id))
      .for('update');

    if (!lockedOrg) {
      await finalizeWebhookEvent(
        claim.event.id,
        'processed',
        { organizationId: null, processedAt: now },
        tx
      );
      return { processed: true, duplicate: false, organizationId: null };
    }

    let isStale = false;
    const detached = parseDetachedSubscriptionMetadata(lockedOrg.metadata);

    if (event.kind === 'subscription_sync') {
      const subId = event.snapshot.sourceSubscriptionId ?? event.snapshot.subscriptionId;
      if (event.eventTimestamp) {
        const lastProcessedTs = await getLastSubOrPaymentTimestamp(
          {
            provider: event.provider,
            excludeEventId: claim.event.id,
            organizationId: lockedOrg.id,
            subscriptionId: subId,
          },
          tx
        );
        if (isStaleEventTimestamp(event.eventTimestamp, lastProcessedTs)) {
          isStale = true;
        }
      }

      if (!isStale) {
        const incomingSubId = event.snapshot.sourceSubscriptionId ?? event.snapshot.subscriptionId;
        const isNonActive =
          event.snapshot.subscriptionStatus === 'canceled' ||
          event.snapshot.plan === 'free' ||
          event.snapshot.subscriptionStatus === 'past_due';

        if (isDetachedSubscriptionId(detached, incomingSubId)) {
          isStale = true;
        } else if (
          isNonActive &&
          lockedOrg.billingSubscriptionId &&
          incomingSubId &&
          incomingSubId !== lockedOrg.billingSubscriptionId
        ) {
          isStale = true;
        } else if (
          !isNonActive &&
          lockedOrg.billingSubscriptionId &&
          incomingSubId &&
          incomingSubId !== lockedOrg.billingSubscriptionId &&
          event.eventTimestamp
        ) {
          const orgLastSubTs = await getLastProcessedEventTimestamp(
            {
              provider: event.provider,
              excludeEventId: claim.event.id,
              organizationId: lockedOrg.id,
              eventTypePrefix: 'subscription.',
            },
            tx
          );
          if (isStaleEventTimestamp(event.eventTimestamp, orgLastSubTs)) {
            isStale = true;
          }
        }
      }

      if (!isStale) {
        await applySubscriptionSnapshot(tx, lockedOrg, event.snapshot, now);
      }
    } else if (event.kind === 'payment_failed') {
      if (
        !lockedOrg.billingSubscriptionId ||
        lockedOrg.plan === 'free'
      ) {
        isStale = true;
      } else if (isDetachedSubscriptionId(detached, event.subscriptionId)) {
        isStale = true;
      } else if (
        lockedOrg.billingSubscriptionId &&
        event.subscriptionId &&
        event.subscriptionId !== lockedOrg.billingSubscriptionId
      ) {
        console.warn('[billing-sync] Ignoring payment_failed for non-active subscription', {
          organizationId: lockedOrg.id,
          activeSubscriptionId: lockedOrg.billingSubscriptionId,
          incomingSubscriptionId: event.subscriptionId,
        });
        isStale = true;
      } else if (event.eventTimestamp) {
        const lastTs = await getLastSubOrPaymentTimestamp(
          {
            provider: event.provider,
            excludeEventId: claim.event.id,
            organizationId: lockedOrg.id,
            subscriptionId: event.subscriptionId,
          },
          tx
        );
        if (isStaleEventTimestamp(event.eventTimestamp, lastTs)) {
          isStale = true;
        }
      }

      if (!isStale) {
        // 7-day grace period on failed renewals (preserved if already started)
        const graceEnd =
          lockedOrg.gracePeriodEndsAt ??
          new Date(now.getTime() + BILLING_GRACE_PERIOD_DAYS * 86_400_000);
        await tx
          .update(schema.organization)
          .set({
            subscriptionStatus: 'past_due',
            gracePeriodEndsAt: graceEnd,
            updatedAt: now,
          })
          .where(eq(schema.organization.id, lockedOrg.id));
      }
    } else if (event.kind === 'payment_succeeded') {
      if (
        !lockedOrg.billingSubscriptionId ||
        lockedOrg.plan === 'free'
      ) {
        isStale = true;
      } else if (isDetachedSubscriptionId(detached, event.subscriptionId)) {
        isStale = true;
      } else if (
        lockedOrg.billingSubscriptionId &&
        event.subscriptionId &&
        event.subscriptionId !== lockedOrg.billingSubscriptionId
      ) {
        console.warn('[billing-sync] Ignoring payment_succeeded for non-active subscription', {
          organizationId: lockedOrg.id,
          activeSubscriptionId: lockedOrg.billingSubscriptionId,
          incomingSubscriptionId: event.subscriptionId,
        });
        isStale = true;
      } else if (event.eventTimestamp) {
        const lastTs = await getLastSubOrPaymentTimestamp(
          {
            provider: event.provider,
            excludeEventId: claim.event.id,
            organizationId: lockedOrg.id,
            subscriptionId: event.subscriptionId,
          },
          tx
        );
        if (isStaleEventTimestamp(event.eventTimestamp, lastTs)) {
          isStale = true;
        }
      }

      const inActiveUnpaidTrial =
        lockedOrg.subscriptionStatus === 'trialing' &&
        lockedOrg.trialEndsAt !== null &&
        lockedOrg.trialEndsAt.getTime() > now.getTime();
      const isZeroTrialSetup = event.amountCents === 0 && inActiveUnpaidTrial;

      if (!isStale && lockedOrg.plan !== 'free' && !isZeroTrialSetup) {
        await tx
          .update(schema.organization)
          .set({
            subscriptionStatus: 'active',
            gracePeriodEndsAt: null,
            trialEndsAt: null,
            updatedAt: now,
          })
          .where(eq(schema.organization.id, lockedOrg.id));
      }
    }

    await finalizeWebhookEvent(
      claim.event.id,
      isStale ? 'ignored_stale' : 'processed',
      { organizationId: lockedOrg.id, processedAt: now },
      tx
    );

    if (isStale) {
      return { processed: false, duplicate: false, stale: true, organizationId: lockedOrg.id };
    }

    return { processed: true, duplicate: false, organizationId: lockedOrg.id };
  });
}

/**
 * Synchronizes an organization directly from a Dodo Payments checkout / subscription redirect,
 * so the user's plan unlocks immediately even if the asynchronous webhook takes a moment.
 */
export type SyncOrgCheckoutResult =
  | (typeof schema.organization.$inferSelect & { syncPending?: boolean })
  | null;

export interface SyncOrgCheckoutOptions {
  audit?: { actorUserId: string; actorRole: string; req?: Request };
}

export async function syncOrgFromCheckoutSession(
  organizationId: string,
  sessionId: string,
  options?: SyncOrgCheckoutOptions
): Promise<SyncOrgCheckoutResult> {
  const syncStartedAt = new Date();
  const provider = getBillingProvider();
  const snapshot = await provider.retrieveCheckoutSession(sessionId);
  if (!snapshot) return null;

  // Strict ownership verification: prevent cross-org checkout session spoofing
  if (snapshot.organizationId !== organizationId) {
    return null;
  }

  const db = getDb();
  return db.transaction(async (tx) => {
    const [lockedOrg] = await tx
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, organizationId))
      .for('update');
    if (!lockedOrg) return null;
    if (snapshot.subscriptionStatus === 'pending') {
      return { ...lockedOrg, syncPending: true };
    }

    const incomingSubId = snapshot.sourceSubscriptionId ?? snapshot.subscriptionId;
    const detached = parseDetachedSubscriptionMetadata(lockedOrg.metadata);
    if (isDetachedSubscriptionId(detached, incomingSubId)) {
      return lockedOrg;
    }

    const lastOrgSubTs = await getLastProcessedEventTimestamp(
      {
        provider: snapshot.provider,
        excludeEventId: NIL_UUID,
        organizationId,
        eventTypePrefix: 'subscription.',
      },
      tx
    );
    if (lastOrgSubTs && lastOrgSubTs.getTime() > syncStartedAt.getTime()) {
      return lockedOrg;
    }
    if (
      incomingSubId &&
      lockedOrg.billingSubscriptionId &&
      incomingSubId !== lockedOrg.billingSubscriptionId &&
      lastOrgSubTs
    ) {
      const lastIncomingSubTs = await getLastProcessedEventTimestamp(
        {
          provider: snapshot.provider,
          excludeEventId: NIL_UUID,
          organizationId,
          eventTypePrefix: 'subscription.',
          summaryKey: 'subscriptionId',
          summaryValue: incomingSubId,
        },
        tx
      );
      if (lastIncomingSubTs && isStaleEventTimestamp(lastIncomingSubTs, lastOrgSubTs)) {
        return lockedOrg;
      }
    }
    if (
      (lockedOrg.billingSubscriptionId === incomingSubId ||
        lockedOrg.billingSubscriptionId === null) &&
      lockedOrg.updatedAt.getTime() > syncStartedAt.getTime()
    ) {
      return lockedOrg;
    }

    const updated = await applySubscriptionSnapshot(tx, lockedOrg, snapshot);
    if (options?.audit) {
      await writeAuditLog(
        {
          organizationId,
          actorUserId: options.audit.actorUserId,
          actorType: 'user',
          actorRole: options.audit.actorRole,
          action: 'billing.checkout_synced',
          entityType: 'organization',
          entityId: organizationId,
          diff: {
            plan: updated.plan,
            subscriptionStatus: updated.subscriptionStatus,
            billingInterval: updated.billingInterval,
            seatsPurchased: updated.seatsPurchased,
          },
          req: options.audit.req,
        },
        tx
      );
    }
    return updated;
  });
}
