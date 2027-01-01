import { and, count, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { BUSINESS_INCLUDED_SEATS, MAX_BUSINESS_SEATS } from '../../../../../lib/billing/plans';
import { requireAdminContext } from '../../../../../lib/server/admin';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { utcMonth } from '../../../../../lib/server/monthlyQuota';
import { PAID_SEAT_ROLES } from '../../../../../lib/server/permissions';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function mergeDetachedSubscriptionMetadata(
  existingMetadataText: string | null | undefined,
  detachedSubId: string | null | undefined,
  detachedAt: Date
): string | null {
  if (!detachedSubId) return existingMetadataText ?? null;
  const trimmedSubId = detachedSubId.trim();
  if (!trimmedSubId) return existingMetadataText ?? null;
  let base: Record<string, unknown> = {};
  if (existingMetadataText && existingMetadataText.trim()) {
    try {
      const parsed = JSON.parse(existingMetadataText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }
  const priorIds: string[] = [];
  if (typeof base.detachedSubId === 'string' && base.detachedSubId.trim()) {
    priorIds.push(base.detachedSubId.trim());
  }
  if (Array.isArray(base.detachedSubIds)) {
    for (const item of base.detachedSubIds) {
      if (typeof item === 'string' && item.trim()) {
        priorIds.push(item.trim());
      }
    }
  }
  const nextIds = [trimmedSubId, ...priorIds.filter((id) => id !== trimmedSubId)].slice(0, 20);
  base.detachedSubId = trimmedSubId;
  base.detachedSubIds = nextIds;
  base.detachedAt = detachedAt.toISOString();
  return JSON.stringify(base);
}

const AdminWorkspaceActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('set_plan'),
    plan: z.enum(['free', 'pro', 'business']),
    seatsPurchased: z.number().int().min(1).max(MAX_BUSINESS_SEATS).optional(),
    trialDays: z.number().int().min(0).max(365).optional(),
    clearBillingSubscription: z.boolean().optional(),
    confirmActiveSubscriptionOverride: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('set_email_pause'),
    paused: z.boolean(),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    action: z.literal('reset_monthly_quota'),
  }),
]);

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    await enforceRateLimit({
      key: `admin-probe:${ipRateLimitIdentifier(req)}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });
    const admin = await requireAdminContext(req);
    await enforceRateLimit({
      key: `admin:${admin.user.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const { id } = await context.params;
    const input = await parseJsonBody(req, AdminWorkspaceActionSchema, 8_000);
    const db = await ensureDbReady();
    const now = new Date();

    const outcome = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, id))
        .for('update')
        .limit(1);

      if (!existing) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      if (input.action === 'set_plan') {
        const [memberCountRow] = await tx
          .select({ total: count() })
          .from(schema.member)
          .where(
            and(
              eq(schema.member.organizationId, id),
              inArray(schema.member.role, [...PAID_SEAT_ROLES])
            )
          );
        const activeMembers = Number(memberCountRow?.total ?? 1);

        const isTrialGrant = Boolean(
          input.trialDays && input.trialDays > 0 && input.plan !== 'free'
        );
        const nextSeats =
          input.plan === 'business'
            ? Math.max(
                BUSINESS_INCLUDED_SEATS,
                input.seatsPurchased ?? existing.seatsPurchased ?? 3
              )
            : 1;

        if (input.plan === 'business' && nextSeats < activeMembers) {
          throw new ApiError(
            400,
            'seats_below_members',
            `This workspace currently has ${activeMembers} active paid members. Set seats to at least ${activeMembers} or remove members first.`
          );
        }

        const detachBilling = Boolean(input.clearBillingSubscription);
        const hasActiveBillingSub = Boolean(
          existing.billingSubscriptionId && existing.subscriptionStatus !== 'canceled'
        );
        if (hasActiveBillingSub) {
          if (isTrialGrant) {
            throw new ApiError(
              409,
              'conflict',
              'Cannot grant a trial while an active paid billing subscription is attached. Detach or cancel the subscription first.'
            );
          }
          const allowedOverride =
            Boolean(input.confirmActiveSubscriptionOverride) ||
            (input.plan === 'free' && detachBilling);
          if (!allowedOverride) {
            throw new ApiError(
              409,
              'conflict',
              'This workspace has an active billing subscription. Pass confirmActiveSubscriptionOverride (or clearBillingSubscription when setting Free) to proceed.'
            );
          }
        }

        const nextStatus =
          input.plan === 'free' ? 'canceled' : isTrialGrant ? 'trialing' : 'active';
        const nextMetadata = detachBilling
          ? mergeDetachedSubscriptionMetadata(
              existing.metadata,
              existing.billingSubscriptionId,
              now
            )
          : existing.metadata;

        const [orgRow] = await tx
          .update(schema.organization)
          .set({
            plan: input.plan,
            type: input.plan === 'business' ? 'team' : existing.type,
            subscriptionStatus: nextStatus,
            trialEndsAt: isTrialGrant
              ? new Date(now.getTime() + input.trialDays! * 86_400_000)
              : null,
            gracePeriodEndsAt: null,
            seatsPurchased: nextSeats,
            ...(detachBilling
              ? {
                  billingSubscriptionId: null,
                  billingSeatItemId: null,
                  billingInterval: null,
                  cancelAtPeriodEnd: false,
                  currentPeriodEnd: null,
                  metadata: nextMetadata,
                }
              : {}),
            updatedAt: now,
          })
          .where(eq(schema.organization.id, id))
          .returning();

        const auditRow = await writeAuditLog(
          {
            organizationId: id,
            actorUserId: admin.user.id,
            actorType: 'admin',
            actorRole: 'super_admin',
            action: 'admin.set_plan',
            entityType: 'organization',
            entityId: id,
            diff: {
              previousPlan: existing.plan,
              nextPlan: input.plan,
              seatsPurchased: nextSeats,
              trialDays: input.trialDays ?? 0,
              detachedBilling: detachBilling,
            },
            req,
          },
          tx
        );

        const auditSummary = `Set plan to ${input.plan.toUpperCase()}${
          input.plan === 'business' ? ` (${nextSeats} seats)` : ''
        }${isTrialGrant ? ` (${input.trialDays}-day trial)` : ''}${
          detachBilling ? ' [Billing subscription detached]' : ''
        }`;

        const auditEvent = {
          id: auditRow.id,
          action: input.action,
          adminEmail: admin.user.email,
          orgId: id,
          orgName: existing.name,
          summary: auditSummary,
          timestamp: now.toISOString(),
          persistedTo: 'audit_logs' as const,
        };

        return {
          responseBody: {
            ok: true,
            workspace: {
              id: orgRow.id,
              plan: orgRow.plan,
              subscriptionStatus: orgRow.subscriptionStatus,
              seatsPurchased: orgRow.seatsPurchased,
              billingSubscriptionId: orgRow.billingSubscriptionId,
              trialEndsAt: orgRow.trialEndsAt?.toISOString() ?? null,
            },
            auditEvent,
          },
          logPayload: {
            adminEmail: admin.user.email,
            action: input.action,
            orgId: id,
            orgName: existing.name,
            plan: input.plan,
            seatsPurchased: nextSeats,
            trialDays: input.trialDays ?? 0,
            detachedBilling: detachBilling,
            timestamp: now.toISOString(),
          },
        };
      }

      if (input.action === 'set_email_pause') {
        const [orgRow] = await tx
          .update(schema.organization)
          .set({
            emailSendingPaused: input.paused,
            emailPauseReason: input.paused
              ? input.reason?.trim() ||
                'Email sending has been temporarily paused by EgretBill Support. Please contact support@egretbill.com.'
              : null,
            updatedAt: now,
          })
          .where(eq(schema.organization.id, id))
          .returning();

        const auditRow = await writeAuditLog(
          {
            organizationId: id,
            actorUserId: admin.user.id,
            actorType: 'admin',
            actorRole: 'super_admin',
            action: 'admin.set_email_pause',
            entityType: 'organization',
            entityId: id,
            diff: {
              previousPaused: existing.emailSendingPaused,
              paused: input.paused,
            },
            req,
          },
          tx
        );

        const auditEvent = {
          id: auditRow.id,
          action: input.action,
          adminEmail: admin.user.email,
          orgId: id,
          orgName: existing.name,
          summary: input.paused
            ? `Paused email sending (${orgRow.emailPauseReason || 'default support notice'})`
            : 'Resumed email sending',
          timestamp: now.toISOString(),
          persistedTo: 'audit_logs' as const,
        };

        return {
          responseBody: {
            ok: true,
            emailSendingPaused: orgRow.emailSendingPaused,
            auditEvent,
          },
          logPayload: {
            adminEmail: admin.user.email,
            action: input.action,
            orgId: id,
            orgName: existing.name,
            paused: input.paused,
            timestamp: now.toISOString(),
          },
        };
      }

      // reset_monthly_quota
      const month = utcMonth(now);
      await tx
        .update(schema.usageMonthly)
        .set({ pdfExportsCount: 0, updatedAt: now })
        .where(
          and(
            eq(schema.usageMonthly.organizationId, id),
            eq(schema.usageMonthly.month, month)
          )
        );

      const dbAudit = await writeAuditLog(
        {
          organizationId: id,
          actorUserId: admin.user.id,
          actorType: 'admin',
          actorRole: 'super_admin',
          action: 'admin.reset_monthly_quota',
          entityType: 'usage_monthly',
          entityId: `${id}:${month}`,
          diff: { month, pdfExportsCount: 0 },
          req,
        },
        tx
      );

      const auditEvent = {
        id: dbAudit.id,
        action: input.action,
        adminEmail: admin.user.email,
        orgId: id,
        orgName: existing.name,
        summary: `Reset ${month} monthly PDF export counter to 0`,
        timestamp: now.toISOString(),
        persistedTo: 'audit_logs' as const,
      };

      return {
        responseBody: { ok: true, month, pdfExportsCount: 0, auditEvent },
        logPayload: {
          adminEmail: admin.user.email,
          action: input.action,
          orgId: id,
          orgName: existing.name,
          month,
          timestamp: now.toISOString(),
        },
      };
    });

    console.info('[admin-audit]', JSON.stringify(outcome.logPayload));

    return jsonNoStore(outcome.responseBody);
  } catch (err) {
    return handleApiError(err);
  }
}
