import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { FREE_CLOUD_LIMITS, getEffectivePlan, getEntitlements } from '../entitlements';
import { computeDueDate } from '../invoiceDefaults';
import { writeAuditLog } from './audit';
import type { AppDb } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import { ApiError, planLimitError } from './http';
import { fromMinorUnits, toMinorUnits } from './money';
import { generatePublicToken, resolveCurrencySymbol } from './serializers';
import type { OrgContext } from './session';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Parses flexible duration strings ("1.5", "1:30", "0:45", "1h 30m", "2h", "45m", "1hr 15min")
 * or numeric hours (1.5, 2) into integer minutes clamped to 1..1440.
 */
export function parseDurationInput(raw: string | number): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const mins = Math.round(raw * 60);
    return mins >= 1 && mins <= 1440 ? mins : null;
  }

  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed) return null;

  // Colon form: H:MM
  const colonMatch = /^(\d+):(\d{1,2})$/.exec(trimmed);
  if (colonMatch) {
    const hrs = Number(colonMatch[1]);
    const mins = Number(colonMatch[2]);
    if (mins >= 60) return null;
    const total = hrs * 60 + mins;
    return total >= 1 && total <= 1440 ? total : null;
  }

  // Human unit form: "1h 30m", "2h", "45m", "1hr 15min", "1.5 hrs"
  const unitMatch = /^(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?$/.exec(
    trimmed
  );
  if (unitMatch && (unitMatch[1] !== undefined || unitMatch[2] !== undefined)) {
    const hrs = unitMatch[1] ? Number(unitMatch[1]) : 0;
    const mins = unitMatch[2] ? Number(unitMatch[2]) : 0;
    const total = Math.round(hrs * 60 + mins);
    return total >= 1 && total <= 1440 ? total : null;
  }

  // Plain decimal hours: "1.5", "2", "0.25"
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    const total = Math.round(num * 60);
    return total >= 1 && total <= 1440 ? total : null;
  }

  return null;
}

export function computeTimeEntryAmountMu(durationMinutes: number, hourlyRateMu: number): number {
  const rate = Math.max(0, Math.round(hourlyRateMu || 0));
  const quantityMilli = minutesToQuantityMilli(durationMinutes);
  return Math.round((quantityMilli * rate) / 1000);
}

export function minutesToQuantityMilli(durationMinutes: number): number {
  const mins = Math.max(0, Math.round(durationMinutes || 0));
  return Math.round((mins / 60) * 1000);
}

export function formatDurationLabel(durationMinutes: number): string {
  const total = Math.max(0, Math.round(durationMinutes || 0));
  const hrs = Math.floor(total / 60);
  const mins = total % 60;
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h`;
  return `${mins}m`;
}

export const TimeEntryCreateSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('timer'),
    clientId: z.string().uuid().nullable().optional(),
    projectName: z.string().trim().max(160).optional().default(''),
    description: z.string().trim().max(1000).optional().default(''),
    hourlyRate: z.number().finite().min(0).max(999_999).optional().default(0),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(CURRENCY_CODE_RE)
      .optional()
      .default('USD'),
    isBillable: z.boolean().optional().default(true),
  }),
  z.object({
    mode: z.literal('manual'),
    entryDate: z
      .string()
      .trim()
      .refine(isValidIsoCalendarDate, 'Date must be a valid YYYY-MM-DD calendar date.'),
    duration: z.union([z.string().trim().min(1).max(32), z.number().finite().positive()]),
    clientId: z.string().uuid().nullable().optional(),
    projectName: z.string().trim().max(160).optional().default(''),
    description: z.string().trim().max(1000).optional().default(''),
    hourlyRate: z.number().finite().min(0).max(999_999).optional().default(0),
    currencyCode: z
      .string()
      .trim()
      .toUpperCase()
      .regex(CURRENCY_CODE_RE)
      .optional()
      .default('USD'),
    isBillable: z.boolean().optional().default(true),
  }),
]);

export const TimeEntryUpdateSchema = z.object({
  action: z.enum(['stop']).optional(),
  entryDate: z
    .string()
    .trim()
    .refine(isValidIsoCalendarDate, 'Date must be a valid YYYY-MM-DD calendar date.')
    .optional(),
  duration: z.union([z.string().trim().min(1).max(32), z.number().finite().positive()]).optional(),
  clientId: z.string().uuid().nullable().optional(),
  projectName: z.string().trim().max(160).optional(),
  description: z.string().trim().max(1000).optional(),
  hourlyRate: z.number().finite().min(0).max(999_999).optional(),
  currencyCode: z.string().trim().toUpperCase().regex(CURRENCY_CODE_RE).optional(),
  isBillable: z.boolean().optional(),
});

export const ConvertTimeEntriesSchema = z.object({
  entryIds: z.array(z.string().uuid()).min(1, 'Select at least one time entry.').max(200),
  groupBy: z.enum(['detailed', 'by_project']).optional().default('detailed'),
});

export type TimeEntryRow = typeof schema.timeEntries.$inferSelect;

export interface SerializedTimeEntry {
  id: string;
  entryDate: string;
  startedAt: string | null;
  endedAt: string | null;
  isRunning: boolean;
  durationMinutes: number;
  durationLabel: string;
  hourlyRateMu: number;
  hourlyRate: number;
  amountMu: number;
  amount: number;
  currencyCode: string;
  projectName: string;
  description: string;
  isBillable: boolean;
  clientId: string | null;
  clientName: string | null;
  billedInvoiceId: string | null;
  billedInvoiceNumber: string | null;
  createdAt: string;
  updatedAt: string;
}

export function serializeTimeEntry(
  row: TimeEntryRow,
  clientName?: string | null,
  billedInvoiceNumber?: string | null
): SerializedTimeEntry {
  const cc = row.currencyCode.trim().toUpperCase() || 'USD';
  const amountMu = computeTimeEntryAmountMu(row.durationMinutes, row.hourlyRateMu);
  return {
    id: row.id,
    entryDate: row.entryDate,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    isRunning: Boolean(row.startedAt && !row.endedAt),
    durationMinutes: row.durationMinutes,
    durationLabel: formatDurationLabel(row.durationMinutes),
    hourlyRateMu: row.hourlyRateMu,
    hourlyRate: fromMinorUnits(row.hourlyRateMu, cc),
    amountMu,
    amount: fromMinorUnits(amountMu, cc),
    currencyCode: cc,
    projectName: row.projectName,
    description: row.description,
    isBillable: row.isBillable,
    clientId: row.clientId ?? null,
    clientName: clientName ?? null,
    billedInvoiceId: row.billedInvoiceId ?? null,
    billedInvoiceNumber: billedInvoiceNumber ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function startLiveTimer(
  db: AppDb,
  ctx: OrgContext,
  input: {
    clientId?: string | null;
    projectName: string;
    description: string;
    hourlyRate: number;
    currencyCode: string;
    isBillable: boolean;
  },
  now: Date = new Date()
): Promise<TimeEntryRow> {
  const verifiedClientId = await ctx.scoped.assertClientBelongsToOrg(input.clientId ?? null);
  const cc = input.currencyCode.trim().toUpperCase() || 'USD';
  const hourlyRateMu = toMinorUnits(input.hourlyRate, cc);
  const entryDate = now.toISOString().slice(0, 10);

  return db.transaction(async (tx) => {
    // Lock the caller's membership row so concurrent startLiveTimer calls serialize in READ COMMITTED
    await tx
      .select({ id: schema.member.id })
      .from(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, ctx.organization.id),
          eq(schema.member.userId, ctx.user.id)
        )
      )
      .for('update');

    // Auto-stop any existing running timer for this user inside this org
    const runningRows = await tx
      .select()
      .from(schema.timeEntries)
      .where(
        and(
          eq(schema.timeEntries.organizationId, ctx.organization.id),
          eq(schema.timeEntries.createdByUserId, ctx.user.id),
          sql`${schema.timeEntries.startedAt} IS NOT NULL`,
          isNull(schema.timeEntries.endedAt)
        )
      )
      .for('update');

    for (const r of runningRows) {
      const elapsedMins = r.startedAt
        ? Math.max(1, Math.min(1440, Math.round((now.getTime() - r.startedAt.getTime()) / 60_000)))
        : 1;
      await tx
        .update(schema.timeEntries)
        .set({ endedAt: now, durationMinutes: elapsedMins, updatedAt: now })
        .where(
          and(
            eq(schema.timeEntries.organizationId, ctx.organization.id),
            eq(schema.timeEntries.id, r.id)
          )
        );
    }

    const [created] = await tx
      .insert(schema.timeEntries)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        clientId: verifiedClientId,
        entryDate,
        startedAt: now,
        endedAt: null,
        durationMinutes: 0,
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
        action: 'time_entry.timer_started',
        entityType: 'time_entry',
        entityId: created.id,
        diff: { projectName: input.projectName, clientId: verifiedClientId, hourlyRateMu },
      },
      tx
    );

    return created;
  });
}

export async function stopLiveTimer(
  db: AppDb,
  ctx: OrgContext,
  entryId: string,
  now: Date = new Date()
): Promise<TimeEntryRow> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.timeEntries)
      .where(
        and(
          eq(schema.timeEntries.organizationId, ctx.organization.id),
          eq(schema.timeEntries.id, entryId)
        )
      )
      .for('update')
      .limit(1);

    if (!existing) {
      throw new ApiError(404, 'not_found', 'Time entry not found.');
    }
    if (!existing.startedAt || existing.endedAt) {
      throw new ApiError(409, 'conflict', 'This timer is not currently running.');
    }

    const durationMinutes = Math.max(
      1,
      Math.min(1440, Math.round((now.getTime() - existing.startedAt.getTime()) / 60_000))
    );

    const [updated] = await tx
      .update(schema.timeEntries)
      .set({
        endedAt: now,
        durationMinutes,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.timeEntries.organizationId, ctx.organization.id),
          eq(schema.timeEntries.id, existing.id)
        )
      )
      .returning();

    await writeAuditLog(
      {
        organizationId: ctx.organization.id,
        actorUserId: ctx.user.id,
        actorType: 'user',
        actorRole: ctx.role,
        action: 'time_entry.timer_stopped',
        entityType: 'time_entry',
        entityId: existing.id,
        diff: { durationMinutes },
      },
      tx
    );

    return updated;
  });
}

export async function convertTimeEntriesToInvoice(
  db: AppDb,
  ctx: OrgContext,
  entryIds: string[],
  groupBy: 'detailed' | 'by_project' = 'detailed'
): Promise<{ invoiceId: string; invoiceNumber: string }> {
  const uniqueIds = Array.from(new Set(entryIds));
  if (uniqueIds.length === 0) {
    throw new ApiError(400, 'validation_error', 'Select at least one time entry.');
  }
  if (uniqueIds.length > 200) {
    throw new ApiError(400, 'validation_error', 'Cannot convert more than 200 entries at once.');
  }

  return db.transaction(async (tx) => {
    const scoped = withOrgScope(ctx.organization.id, tx);
    const lockedOrg = await scoped.lockOrgForUpdate();
    if (!lockedOrg) {
      throw new ApiError(404, 'not_found', 'Workspace not found.');
    }
    const effectivePlan = getEffectivePlan(lockedOrg);
    if (!getEntitlements(effectivePlan).timeTracking) {
      throw new ApiError(403, 'plan_required', 'Time Tracker requires a Pro or Business plan.');
    }
    if (effectivePlan === 'free') {
      const invoiceCount = await scoped.countInvoices();
      if (invoiceCount >= FREE_CLOUD_LIMITS.maxInvoices) {
        throw planLimitError('invoices', invoiceCount, FREE_CLOUD_LIMITS.maxInvoices);
      }
    }
    const rows = await tx
      .select()
      .from(schema.timeEntries)
      .where(
        and(
          eq(schema.timeEntries.organizationId, ctx.organization.id),
          inArray(schema.timeEntries.id, uniqueIds)
        )
      )
      .orderBy(asc(schema.timeEntries.entryDate), asc(schema.timeEntries.createdAt))
      .for('update');

    if (rows.length !== uniqueIds.length) {
      throw new ApiError(404, 'not_found', 'One or more selected time entries were not found.');
    }

    for (const r of rows) {
      if (r.billedInvoiceId) {
        throw new ApiError(409, 'conflict', 'One or more selected time entries are already billed.');
      }
      if (r.startedAt && !r.endedAt) {
        throw new ApiError(400, 'validation_error', 'Stop the running timer before creating an invoice.');
      }
      if (r.durationMinutes <= 0) {
        throw new ApiError(400, 'validation_error', 'All entries must have positive duration.');
      }
      if (!r.isBillable) {
        throw new ApiError(400, 'validation_error', 'All selected entries must be marked billable.');
      }
    }

    const clientIds = new Set(rows.map((r) => r.clientId));
    if (clientIds.size !== 1 || !rows[0].clientId) {
      throw new ApiError(400, 'validation_error', 'All selected time entries must belong to the same client.');
    }
    const clientId = rows[0].clientId;

    const currencies = new Set(rows.map((r) => r.currencyCode.trim().toUpperCase()));
    if (currencies.size !== 1) {
      throw new ApiError(400, 'validation_error', 'All selected time entries must share the same currency.');
    }
    const currencyCode = rows[0].currencyCode.trim().toUpperCase() || 'USD';

    const [client] = await tx
      .select()
      .from(schema.clients)
      .where(
        and(
          eq(schema.clients.organizationId, ctx.organization.id),
          eq(schema.clients.id, clientId)
        )
      )
      .limit(1);
    if (!client) {
      throw new ApiError(404, 'not_found', 'Assigned client was not found.');
    }

    const defaultProfile = await scoped.getDefaultProfile();
    const prefix = (defaultProfile?.invoiceNumberPrefix || 'INV-').trim() || 'INV-';
    const invoiceNumber = await scoped.computeNextInvoiceNumber(prefix);

    const lineSpecs: Array<{
      description: string;
      quantityMilli: number;
      unitPriceMu: number;
      lineTotalMu: number;
    }> = [];

    if (groupBy === 'by_project') {
      const grouped = new Map<
        string,
        { label: string; totalMinutes: number; hourlyRateMu: number }
      >();
      for (const r of rows) {
        const label = r.projectName.trim() || 'Tracked Time';
        const key = `${label}::${r.hourlyRateMu}`;
        const bucket = grouped.get(key) ?? {
          label,
          totalMinutes: 0,
          hourlyRateMu: r.hourlyRateMu,
        };
        bucket.totalMinutes += r.durationMinutes;
        grouped.set(key, bucket);
      }
      for (const bucket of grouped.values()) {
        const quantityMilli = minutesToQuantityMilli(bucket.totalMinutes);
        const lineTotalMu = Math.round((quantityMilli * bucket.hourlyRateMu) / 1000);
        lineSpecs.push({
          description: `${bucket.label} (${formatDurationLabel(bucket.totalMinutes)})`,
          quantityMilli,
          unitPriceMu: bucket.hourlyRateMu,
          lineTotalMu,
        });
      }
    } else {
      for (const r of rows) {
        const quantityMilli = minutesToQuantityMilli(r.durationMinutes);
        const lineTotalMu = Math.round((quantityMilli * r.hourlyRateMu) / 1000);
        const labelParts = [r.projectName.trim() || 'Tracked Time'];
        if (r.description.trim()) labelParts.push(r.description.trim());
        lineSpecs.push({
          description: `${labelParts.join(' — ')} (${r.entryDate})`,
          quantityMilli,
          unitPriceMu: r.hourlyRateMu,
          lineTotalMu,
        });
      }
    }

    const totalMu = lineSpecs.reduce((sum, l) => sum + l.lineTotalMu, 0);
    const todayIso = new Date().toISOString().slice(0, 10);
    const paymentTerms = defaultProfile?.defaultPaymentTerms || 'Net 15 Days';
    const dueDate = computeDueDate(todayIso, paymentTerms);
    const currencySymbol = resolveCurrencySymbol(
      currencyCode,
      undefined,
      defaultProfile?.defaultCurrencySymbol || '$'
    );

    const [newInvoice] = await tx
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        businessProfileId: defaultProfile?.id ?? null,
        clientId: client.id,
        invoiceNumber,
        publicToken: generatePublicToken(),
        status: 'Draft',
        issueDate: todayIso,
        dueDate,
        paymentTerms,
        currencyCode,
        currencySymbol,
        templateStyle: (defaultProfile?.defaultTemplateStyle || 'classic') as typeof schema.invoices.$inferInsert.templateStyle,
        invoiceLanguage: defaultProfile?.defaultInvoiceLanguage?.trim() || 'en',
        clientSnapshot: {
          name: client.name,
          ...(client.company ? { company: client.company } : {}),
          ...(client.email ? { email: client.email } : {}),
          ...(client.phone ? { phone: client.phone } : {}),
          ...(client.taxId ? { taxId: client.taxId } : {}),
          address: client.address || '',
        },
        issuerSnapshot: {
          name: defaultProfile?.name || '',
          ownerName: defaultProfile?.ownerName || '',
          email: defaultProfile?.email || '',
          phone: defaultProfile?.phone || '',
          website: defaultProfile?.website || '',
          address: defaultProfile?.address || '',
          ...(defaultProfile?.taxId ? { taxId: defaultProfile.taxId } : {}),
          documentType: 'invoice',
        },
        projectTitle: rows.length === 1 ? rows[0].projectName || 'Tracked Time' : 'Tracked Time',
        subtotalMu: totalMu,
        discountTotalMu: 0,
        taxableSubtotalMu: 0,
        taxTotalMu: 0,
        grandTotalMu: totalMu,
        amountPaidMu: 0,
        balanceDueMu: totalMu,
        notes: defaultProfile?.defaultNotes?.trim()
          ? `Time billed from tracked hours.\n\n${defaultProfile.defaultNotes.trim()}`
          : 'Time billed from tracked hours.',
        paymentInstructions: defaultProfile?.defaultPaymentInstructions || '',
        paymentLink: defaultProfile?.defaultPaymentLink || '',
        terms: defaultProfile?.defaultTerms || '',
      })
      .returning();

    await tx.insert(schema.invoiceLineItems).values(
      lineSpecs.map((spec, idx) => ({
        organizationId: ctx.organization.id,
        invoiceId: newInvoice.id,
        position: idx,
        description: spec.description,
        quantityMilli: spec.quantityMilli,
        unitType: 'hour',
        unitPriceMu: spec.unitPriceMu,
        discountMu: 0,
        taxable: false,
      }))
    );

    const updated = await tx
      .update(schema.timeEntries)
      .set({ billedInvoiceId: newInvoice.id, updatedAt: new Date() })
      .where(
        and(
          eq(schema.timeEntries.organizationId, ctx.organization.id),
          inArray(schema.timeEntries.id, uniqueIds),
          isNull(schema.timeEntries.billedInvoiceId)
        )
      )
      .returning({ id: schema.timeEntries.id });

    if (updated.length !== uniqueIds.length) {
      throw new ApiError(409, 'conflict', 'One or more time entries were already billed.');
    }

    await writeAuditLog(
      {
        organizationId: ctx.organization.id,
        actorUserId: ctx.user.id,
        actorType: 'user',
        actorRole: ctx.role,
        action: 'time_entry.billed',
        entityType: 'invoice',
        entityId: newInvoice.id,
        diff: { invoiceNumber, entryIds: uniqueIds, groupBy, totalMu, currencyCode },
      },
      tx
    );

    return { invoiceId: newInvoice.id, invoiceNumber };
  });
}
