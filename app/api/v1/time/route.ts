import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { getEntitlements } from '../../../../lib/entitlements';
import { writeAuditLog } from '../../../../lib/server/audit';
import { ensureDbReady } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
} from '../../../../lib/server/http';
import { fromMinorUnits, toMinorUnits } from '../../../../lib/server/money';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { isValidIsoCalendarDate } from '../../../../lib/server/schemas';
import { requireOrgContext } from '../../../../lib/server/session';
import {
  computeTimeEntryAmountMu,
  parseDurationInput,
  serializeTimeEntry,
  startLiveTimer,
  TimeEntryCreateSchema,
} from '../../../../lib/server/timeTracking';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');

    if (!getEntitlements(ctx.effectivePlan).timeTracking) {
      throw new ApiError(
        403,
        'plan_required',
        'Time Tracker requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `time-read:${ctx.organization.id}`,
      limit: 240,
      windowSeconds: 60,
      req,
    });

    const { searchParams } = new URL(req.url);
    const clientId = searchParams.get('clientId')?.trim();
    const status = searchParams.get('status')?.trim() || 'all';
    const from = searchParams.get('from')?.trim();
    const to = searchParams.get('to')?.trim();

    const db = await ensureDbReady();
    const conds = [eq(schema.timeEntries.organizationId, ctx.organization.id)];
    if (clientId && clientId !== 'all') {
      conds.push(eq(schema.timeEntries.clientId, parseUuidParam(clientId)));
    }
    if (status === 'unbilled') {
      conds.push(isNull(schema.timeEntries.billedInvoiceId));
    } else if (status === 'billed') {
      conds.push(isNotNull(schema.timeEntries.billedInvoiceId));
    }
    if (from) {
      if (!isValidIsoCalendarDate(from)) {
        throw new ApiError(400, 'validation_error', 'from must be a valid YYYY-MM-DD calendar date.');
      }
      conds.push(gte(schema.timeEntries.entryDate, from));
    }
    if (to) {
      if (!isValidIsoCalendarDate(to)) {
        throw new ApiError(400, 'validation_error', 'to must be a valid YYYY-MM-DD calendar date.');
      }
      conds.push(lte(schema.timeEntries.entryDate, to));
    }

    const nowDate = new Date();
    const monthYear = nowDate.getUTCFullYear();
    const monthNum = nowDate.getUTCMonth() + 1;
    const monthStart = `${monthYear}-${String(monthNum).padStart(2, '0')}-01`;
    const nextMonthYear = monthNum === 12 ? monthYear + 1 : monthYear;
    const nextMonthNum = monthNum === 12 ? 1 : monthNum + 1;
    const nextMonthStart = `${nextMonthYear}-${String(nextMonthNum).padStart(2, '0')}-01`;

    const [rows, allUnbilled, runningTimerRows, billedMonthRows] = await Promise.all([
      db
        .select()
        .from(schema.timeEntries)
        .where(and(...conds))
        .orderBy(desc(schema.timeEntries.entryDate), desc(schema.timeEntries.createdAt))
        .limit(500),
      db
        .select()
        .from(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            isNull(schema.timeEntries.billedInvoiceId)
          )
        )
        .orderBy(desc(schema.timeEntries.createdAt)),
      db
        .select()
        .from(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.createdByUserId, ctx.user.id),
            isNotNull(schema.timeEntries.startedAt),
            isNull(schema.timeEntries.endedAt)
          )
        )
        .orderBy(desc(schema.timeEntries.startedAt), desc(schema.timeEntries.createdAt))
        .limit(1),
      db
        .select({
          total: sql<number>`coalesce(sum(${schema.timeEntries.durationMinutes}), 0)::int`,
        })
        .from(schema.timeEntries)
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            isNotNull(schema.timeEntries.billedInvoiceId),
            gte(schema.timeEntries.entryDate, monthStart),
            lt(schema.timeEntries.entryDate, nextMonthStart)
          )
        ),
    ]);

    const runningRow = runningTimerRows[0] ?? null;

    const referencedClientIds = Array.from(
      new Set(
        [...rows, ...allUnbilled, ...(runningRow ? [runningRow] : [])]
          .map((r) => r.clientId)
          .filter((v): v is string => Boolean(v))
      )
    );
    const referencedInvoiceIds = Array.from(
      new Set(rows.map((r) => r.billedInvoiceId).filter((v): v is string => Boolean(v)))
    );

    const [clients, invRows] = await Promise.all([
      referencedClientIds.length > 0
        ? db
            .select({ id: schema.clients.id, name: schema.clients.name })
            .from(schema.clients)
            .where(
              and(
                eq(schema.clients.organizationId, ctx.organization.id),
                inArray(schema.clients.id, referencedClientIds)
              )
            )
        : Promise.resolve([]),
      referencedInvoiceIds.length > 0
        ? db
            .select({ id: schema.invoices.id, invoiceNumber: schema.invoices.invoiceNumber })
            .from(schema.invoices)
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                inArray(schema.invoices.id, referencedInvoiceIds)
              )
            )
            .limit(500)
        : Promise.resolve([]),
    ]);

    const clientMap = new Map(clients.map((c) => [c.id, c.name]));
    const invMap = new Map(invRows.map((i) => [i.id, i.invoiceNumber]));
    const serialized = rows.map((r) =>
      serializeTimeEntry(
        r,
        r.clientId ? clientMap.get(r.clientId) ?? null : null,
        r.billedInvoiceId ? invMap.get(r.billedInvoiceId) ?? null : null
      )
    );

    const runningTimer = runningRow
      ? serializeTimeEntry(
          runningRow,
          runningRow.clientId ? clientMap.get(runningRow.clientId) ?? null : null,
          null
        )
      : null;

    // Group unbilled billable completed entries by client + currency
    const groupMap = new Map<
      string,
      {
        clientId: string;
        clientName: string;
        currencyCode: string;
        totalMinutes: number;
        amountMu: number;
        entryIds: string[];
      }
    >();
    const currencyMap = new Map<
      string,
      { currencyCode: string; minutes: number; amountMu: number }
    >();
    const lastRateByClient: Record<string, { hourlyRate: number; currencyCode: string }> = {};
    let unbilledMinutes = 0;

    for (const r of allUnbilled) {
      const cc = r.currencyCode.trim().toUpperCase() || 'USD';
      if (r.clientId && r.hourlyRateMu > 0 && !lastRateByClient[r.clientId]) {
        lastRateByClient[r.clientId] = {
          hourlyRate: fromMinorUnits(r.hourlyRateMu, cc),
          currencyCode: cc,
        };
      }
      if (!r.isBillable || (r.startedAt && !r.endedAt) || r.durationMinutes <= 0) continue;
      const amtMu = computeTimeEntryAmountMu(r.durationMinutes, r.hourlyRateMu);
      unbilledMinutes += r.durationMinutes;
      const curBucket = currencyMap.get(cc) ?? {
        currencyCode: cc,
        minutes: 0,
        amountMu: 0,
      };
      curBucket.minutes += r.durationMinutes;
      curBucket.amountMu += amtMu;
      currencyMap.set(cc, curBucket);
      if (r.clientId) {
        const key = `${r.clientId}::${cc}`;
        const bucket = groupMap.get(key) ?? {
          clientId: r.clientId,
          clientName: clientMap.get(r.clientId) || 'Client',
          currencyCode: cc,
          totalMinutes: 0,
          amountMu: 0,
          entryIds: [],
        };
        bucket.totalMinutes += r.durationMinutes;
        bucket.amountMu += amtMu;
        bucket.entryIds.push(r.id);
        groupMap.set(key, bucket);
      }
    }

    const unbilledByClient = Array.from(groupMap.values()).map((b) => ({
      ...b,
      amount: fromMinorUnits(b.amountMu, b.currencyCode),
    }));

    const unbilledByCurrency = Array.from(currencyMap.values()).map((c) => ({
      currencyCode: c.currencyCode,
      minutes: c.minutes,
      amountMu: c.amountMu,
      amount: fromMinorUnits(c.amountMu, c.currencyCode),
    }));

    const billedThisMonthMinutes = Number(billedMonthRows[0]?.total ?? 0);

    const primaryCurrency =
      unbilledByCurrency[0]?.currencyCode ||
      unbilledByClient[0]?.currencyCode ||
      serialized[0]?.currencyCode ||
      'USD';
    const primaryUnbilledValueMu = currencyMap.get(primaryCurrency)?.amountMu ?? 0;

    return jsonNoStore({
      entries: serialized,
      runningTimer,
      unbilledByClient,
      unbilledByCurrency,
      lastRateByClient,
      summary: {
        unbilledMinutes,
        unbilledValue: fromMinorUnits(primaryUnbilledValueMu, primaryCurrency),
        currencyCode: primaryCurrency,
        billedThisMonthMinutes,
        unbilledByCurrency,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).timeTracking) {
      throw new ApiError(
        403,
        'plan_required',
        'Time Tracker requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `time-read:${ctx.organization.id}`,
      limit: 240,
      windowSeconds: 60,
      req,
    });

    await enforceRateLimit({
      key: `time-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, TimeEntryCreateSchema, 16_000);
    const db = await ensureDbReady();

    if (input.mode === 'timer') {
      const started = await startLiveTimer(db, ctx, input, new Date());
      return jsonNoStore({ entry: serializeTimeEntry(started) }, 201);
    }

    const durationMinutes = parseDurationInput(input.duration);
    if (!durationMinutes) {
      throw new ApiError(
        400,
        'validation_error',
        'Enter a valid duration like 1.5, 1:30, or 1h 30m (between 1 min and 24 hours).'
      );
    }
    const verifiedClientId = await ctx.scoped.assertClientBelongsToOrg(input.clientId ?? null);
    const cc = input.currencyCode.trim().toUpperCase() || 'USD';
    const hourlyRateMu = toMinorUnits(input.hourlyRate, cc);

    const [created] = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(schema.timeEntries)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          clientId: verifiedClientId,
          entryDate: input.entryDate,
          durationMinutes,
          hourlyRateMu,
          currencyCode: cc,
          projectName: input.projectName,
          description: input.description,
          isBillable: Boolean(input.isBillable),
        })
        .returning();

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'time_entry.created',
          entityType: 'time_entry',
          entityId: inserted.id,
          diff: { durationMinutes, hourlyRateMu, currencyCode: cc },
          req,
        },
        tx
      );
      return [inserted];
    });

    return jsonNoStore({ entry: serializeTimeEntry(created) }, 201);
  } catch (err) {
    return handleApiError(err);
  }
}
