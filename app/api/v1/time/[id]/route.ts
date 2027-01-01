import { and, eq } from 'drizzle-orm';
import { getEntitlements } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
} from '../../../../../lib/server/http';
import { toMinorUnits } from '../../../../../lib/server/money';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';
import {
  parseDurationInput,
  serializeTimeEntry,
  stopLiveTimer,
  TimeEntryUpdateSchema,
} from '../../../../../lib/server/timeTracking';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).timeTracking) {
      throw new ApiError(403, 'plan_required', 'Time Tracker requires a Pro or Business plan.');
    }

    await enforceRateLimit({
      key: `time-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, TimeEntryUpdateSchema, 16_000);
    const db = await ensureDbReady();

    if (input.action === 'stop') {
      const stopped = await stopLiveTimer(db, ctx, validId, new Date());
      return jsonNoStore({ entry: serializeTimeEntry(stopped) });
    }

    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.id, validId)
          )
        )
        .for('update')
        .limit(1);

      if (!existing) {
        throw new ApiError(404, 'not_found', 'Time entry not found.');
      }
      if (existing.billedInvoiceId) {
        throw new ApiError(409, 'conflict', 'Cannot edit a time entry that has already been billed.');
      }
      if (
        existing.startedAt &&
        !existing.endedAt &&
        (input.duration !== undefined || input.entryDate !== undefined)
      ) {
        throw new ApiError(
          409,
          'conflict',
          'Stop the running timer before editing its duration or date.'
        );
      }

      const nextCur = input.currencyCode ?? (existing.currencyCode.trim().toUpperCase() || 'USD');
      const nextDuration =
        input.duration !== undefined ? parseDurationInput(input.duration) : existing.durationMinutes;
      if (input.duration !== undefined && !nextDuration) {
        throw new ApiError(400, 'validation_error', 'Enter a valid duration like 1.5, 1:30, or 1h 30m.');
      }

      let verifiedClientId = existing.clientId;
      if (input.clientId !== undefined) {
        verifiedClientId = await withOrgScope(
          ctx.organization.id,
          tx
        ).assertClientBelongsToOrg(input.clientId);
      }

      const nextRateMu =
        input.hourlyRate !== undefined ? toMinorUnits(input.hourlyRate, nextCur) : existing.hourlyRateMu;

      const [saved] = await tx
        .update(schema.timeEntries)
        .set({
          ...(input.entryDate !== undefined ? { entryDate: input.entryDate } : {}),
          durationMinutes: nextDuration ?? existing.durationMinutes,
          hourlyRateMu: nextRateMu,
          currencyCode: nextCur,
          ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.isBillable !== undefined ? { isBillable: input.isBillable } : {}),
          clientId: verifiedClientId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.id, existing.id)
          )
        )
        .returning();

      return saved;
    });

    return jsonNoStore({ entry: serializeTimeEntry(updated) });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).timeTracking) {
      throw new ApiError(403, 'plan_required', 'Time Tracker requires a Pro or Business plan.');
    }

    await enforceRateLimit({
      key: `time-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = await ensureDbReady();

    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.id, validId)
          )
        )
        .for('update')
        .limit(1);

      if (!existing) {
        throw new ApiError(404, 'not_found', 'Time entry not found.');
      }
      if (existing.billedInvoiceId) {
        throw new ApiError(409, 'conflict', 'Cannot delete a time entry that has already been billed.');
      }

      await tx
        .delete(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.id, existing.id)
          )
        );

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'time_entry.deleted',
          entityType: 'time_entry',
          entityId: validId,
          diff: { durationMinutes: existing.durationMinutes, projectName: existing.projectName },
          req,
        },
        tx
      );
    });

    return jsonNoStore({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
