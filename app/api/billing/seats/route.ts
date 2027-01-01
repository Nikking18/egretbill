import { and, count, eq, gt, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { BUSINESS_INCLUDED_SEATS, MAX_BUSINESS_SEATS } from '../../../../lib/billing/plans';
import { getBillingProvider } from '../../../../lib/billing/dodo';
import { writeAuditLog } from '../../../../lib/server/audit';
import { getDb, type DbOrTx } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  sanitizeErrorForLog,
} from '../../../../lib/server/http';
import { assertPermission, PAID_SEAT_ROLES } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UpdateSeatsSchema = z.object({
  seats: z.number().int().min(BUSINESS_INCLUDED_SEATS).max(MAX_BUSINESS_SEATS),
});

async function countPaidAllocations(executor: DbOrTx, organizationId: string, now: Date) {
  const [memberRow] = await executor
    .select({ total: count() })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, organizationId),
        inArray(schema.member.role, [...PAID_SEAT_ROLES])
      )
    );
  const activeMembers = Number(memberRow?.total ?? 1);

  const [inviteRow] = await executor
    .select({ total: count() })
    .from(schema.invitation)
    .where(
      and(
        eq(schema.invitation.organizationId, organizationId),
        eq(schema.invitation.status, 'pending'),
        gt(schema.invitation.expiresAt, now),
        inArray(schema.invitation.role, [...PAID_SEAT_ROLES])
      )
    );
  const pendingInvites = Number(inviteRow?.total ?? 0);
  return { activeMembers, pendingInvites, allocatedSeats: activeMembers + pendingInvites };
}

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

    const provider = getBillingProvider();
    if (
      ctx.effectivePlan !== 'business' ||
      ctx.organization.subscriptionStatus !== 'active' ||
      !ctx.organization.billingSubscriptionId ||
      ctx.organization.billingProvider !== provider.providerName
    ) {
      throw new ApiError(
        403,
        'plan_required',
        'Seat management requires an active Business subscription.'
      );
    }

    const input = await parseJsonBody(req, UpdateSeatsSchema, 8_000);
    if (!provider.isConfigured()) {
      throw new ApiError(503, 'billing_unavailable', 'Billing provider is not configured.');
    }

    const db = getDb();

    // Phase 1: Lock org, verify seat allocation constraints, snapshot previous state, release lock.
    const phase1 = await db.transaction(async (tx) => {
      const [lockedOrg] = await tx
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id))
        .for('update');
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      if (
        lockedOrg.plan !== 'business' ||
        lockedOrg.subscriptionStatus !== 'active' ||
        !lockedOrg.billingSubscriptionId ||
        lockedOrg.billingProvider !== provider.providerName
      ) {
        throw new ApiError(
          403,
          'plan_required',
          'Seat management requires an active Business subscription.'
        );
      }

      const fresh = await countPaidAllocations(tx, ctx.organization.id, new Date());

      if (input.seats < fresh.activeMembers) {
        throw new ApiError(
          400,
          'seats_below_members',
          `You currently have ${fresh.activeMembers} active members. Remove members before lowering seats below ${fresh.activeMembers}.`
        );
      }

      if (input.seats < fresh.allocatedSeats) {
        throw new ApiError(
          400,
          'seats_below_allocated',
          `You currently have ${fresh.activeMembers} active members and ${fresh.pendingInvites} pending invitations (${fresh.allocatedSeats} total). Revoke pending invitations before lowering seats below ${fresh.allocatedSeats}.`
        );
      }

      return {
        billingSubscriptionId: lockedOrg.billingSubscriptionId,
        interval: (lockedOrg.billingInterval === 'year' ? 'year' : 'month') as 'year' | 'month',
        previousSeats: lockedOrg.seatsPurchased,
        previousSeatItemId: lockedOrg.billingSeatItemId,
      };
    });

    // Phase 2: Call Dodo outside all Postgres locks/transactions.
    const result = await provider.updateSubscriptionSeats({
      subscriptionId: phase1.billingSubscriptionId,
      interval: phase1.interval,
      totalSeats: input.seats,
      existingSeatItemId: phase1.previousSeatItemId,
    });

    // Phase 3: Re-lock org, verify no concurrent seat allocation race occurred, persist + audit.
    const committed = await db.transaction(async (tx) => {
      const [lockedOrg] = await tx
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id))
        .for('update');
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      if (lockedOrg.billingSubscriptionId !== phase1.billingSubscriptionId) {
        throw new ApiError(
          409,
          'conflict',
          'Workspace subscription changed while updating seats. Please refresh and try again.'
        );
      }

      if (lockedOrg.subscriptionStatus !== 'active' || lockedOrg.plan !== 'business') {
        await tx
          .update(schema.organization)
          .set({
            seatsPurchased: result.seatsPurchased,
            billingSeatItemId: result.seatItemId,
            updatedAt: new Date(),
          })
          .where(eq(schema.organization.id, ctx.organization.id));

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'billing.seats_updated',
            entityType: 'organization',
            entityId: ctx.organization.id,
            diff: {
              previousSeats: lockedOrg.seatsPurchased,
              seatsPurchased: result.seatsPurchased,
              reconciliationNeeded: true,
              subscriptionStatus: lockedOrg.subscriptionStatus,
              plan: lockedOrg.plan,
            },
            req,
          },
          tx
        );

        return { statusConflict: true as const };
      }

      const fresh = await countPaidAllocations(tx, ctx.organization.id, new Date());
      if (result.seatsPurchased < fresh.allocatedSeats) {
        return {
          statusConflict: false as const,
          raceDetected: true as const,
          allocatedSeats: fresh.allocatedSeats,
        };
      }

      await tx
        .update(schema.organization)
        .set({
          seatsPurchased: result.seatsPurchased,
          billingSeatItemId: result.seatItemId,
          updatedAt: new Date(),
        })
        .where(eq(schema.organization.id, ctx.organization.id));

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'billing.seats_updated',
          entityType: 'organization',
          entityId: ctx.organization.id,
          diff: {
            previousSeats: lockedOrg.seatsPurchased,
            seatsPurchased: result.seatsPurchased,
          },
          req,
        },
        tx
      );

      return {
        statusConflict: false as const,
        raceDetected: false as const,
        seatsPurchased: result.seatsPurchased,
        activeMembers: fresh.activeMembers,
        pendingInvites: fresh.pendingInvites,
        availableSeats: Math.max(0, result.seatsPurchased - fresh.allocatedSeats),
      };
    });

    if (committed.statusConflict) {
      throw new ApiError(
        409,
        'conflict',
        'Workspace subscription status changed while updating seats. Please refresh and try again.'
      );
    }

    if (committed.raceDetected) {
      console.error('[billing/seats] concurrent seat allocation race detected; attempting provider rollback', {
        organizationId: ctx.organization.id,
        requestedSeats: result.seatsPurchased,
        previousSeats: phase1.previousSeats,
        allocatedSeats: committed.allocatedSeats,
      });
      if (
        input.seats !== phase1.previousSeats &&
        phase1.previousSeats >= committed.allocatedSeats
      ) {
        try {
          await provider.updateSubscriptionSeats({
            subscriptionId: phase1.billingSubscriptionId,
            interval: phase1.interval,
            totalSeats: phase1.previousSeats,
            existingSeatItemId: phase1.previousSeatItemId,
          });
        } catch (rollbackErr) {
          console.error('[billing/seats] CRITICAL compensating updateSubscriptionSeats rollback failed:', {
            organizationId: ctx.organization.id,
            previousSeats: phase1.previousSeats,
            error: sanitizeErrorForLog(rollbackErr),
          });
        }
      }
      throw new ApiError(
        409,
        'conflict',
        'Team seats changed while updating your subscription. Please refresh and try again.'
      );
    }

    return jsonNoStore({
      seatsPurchased: committed.seatsPurchased,
      activeMembers: committed.activeMembers,
      pendingInvites: committed.pendingInvites,
      availableSeats: committed.availableSeats,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
