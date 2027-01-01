import { randomBytes } from 'node:crypto';
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, not, or, sql } from 'drizzle-orm';
import { calculateInvoiceTotals, formatCurrency } from '../calculations';
import { getEffectivePlan, getEntitlements } from '../entitlements';
import { policyFor, renderInvoicePdf } from '../pdf/render';
import type { LineItem } from '../types';
import { getLatestInvoiceApprovals } from './approvals';
import { writeAuditLog } from './audit';
import { claimNextAutopilotJobs, executeAutopilotJob } from './autopilotJobs';
import { ensureDbReady, type AppDb, type DbOrTx } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import { countEmailsSentToday, getDailyEmailLimit, utcStartOfDay } from './delivery';
import {
  checkDualApprovalForSend,
  getLatestInvoiceEditorUserId,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from './dualApproval';
import {
  assertSingleRecipientEmail,
  getResendClient,
  normalizeSingleRecipientEmail,
  sanitizeEmailHeaderValue,
  withResendTimeout,
} from './email';
import { buildOrgInboundAddress } from './inboundRouting';
import { applyLateFeeToInvoice } from './lateFees';
import { loadOrgLogoDataUri } from './logo';
import {
  bpsToPercent,
  fromMinorUnits,
  milliToQuantity,
  resolveEffectiveTaxRatePercent,
  toMinorUnits,
} from './money';
import { utcMonth } from './monthlyQuota';
import { computeNetPayableMu } from './payments';
import {
  sendRecurringInvoiceNoticeEmail,
  sendReminderEmail,
  type ReminderBucket,
} from './remindersEmail';
import { safeFileName } from './renderRequest';
import {
  applyIssuerSnapshot,
  serializeInvoice,
  serializeProfile,
} from './serializers';
import { claimWebhookEvent } from './webhooks';
import {
  buildWeeklyCashDigest,
  getIsoWeekKey,
  sendWeeklyCashDigestEmail,
} from './weeklyDigest';

export const MAX_AR_REMINDERS_PER_RUN = 100;
export const MAX_AR_RECURRING_PER_RUN = 50;
export const AR_LEASE_STALE_MS = 90_000;

export const REMINDER_BUCKETS = ['-3d', '+1d', '+7d', '+14d'] as const;
export const DEFAULT_REMINDER_OFFSETS = [-3, 1, 7, 14] as const;

export const RECURRING_FREQUENCIES = [
  'weekly',
  'biweekly',
  'monthly',
  'quarterly',
  'yearly',
] as const;

export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export interface ArAutomationResult {
  skipped: boolean;
  reason?: 'kill_switch' | 'lease_held';
  runAt: string;
  todayIso: string;
  reminders: {
    evaluated: number;
    sent: number;
    skippedDuplicate: number;
    suppressed: number;
    failed: number;
  };
  recurring: {
    evaluated: number;
    generated: number;
    sent: number;
    skippedDuplicate: number;
    failed: number;
  };
  autopilotJobs?: {
    claimed: number;
    completed: number;
    skipped: number;
    requeued: number;
    deadLetter: number;
  };
  weeklyDigests?: {
    evaluated: number;
    sent: number;
    skippedDuplicate: number;
    failed: number;
  };
  lateFees?: {
    evaluated: number;
    applied: number;
    skippedDuplicate: number;
    suppressed: number;
    failed: number;
  };
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function utcIsoDate(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidIsoDate(isoDate: string): boolean {
  const match = ISO_DATE_RE.exec(isoDate);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function parseIsoUtcMs(isoDate: string): number | null {
  if (!isValidIsoDate(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function formatUtcDate(dt: Date): string {
  return utcIsoDate(dt);
}

function addMonthsClamped(
  isoDate: string,
  monthsToAdd: number,
  anchorDay?: number | null
): string {
  const match = ISO_DATE_RE.exec(isoDate);
  if (!match) throw new RangeError(`Invalid ISO date: ${isoDate}`);
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const parsedDay = Number(match[3]);
  const day =
    typeof anchorDay === 'number' &&
    Number.isSafeInteger(anchorDay) &&
    anchorDay >= 1 &&
    anchorDay <= 31
      ? anchorDay
      : parsedDay;

  const totalMonths = year * 12 + monthIndex + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return formatUtcDate(new Date(Date.UTC(targetYear, targetMonthIndex, clampedDay)));
}

function addDaysIso(isoDate: string, days: number): string {
  const ms = parseIsoUtcMs(isoDate);
  if (ms === null) throw new RangeError(`Invalid ISO date: ${isoDate}`);
  return formatUtcDate(new Date(ms + days * 86_400_000));
}

export function advanceRecurringDate(
  isoDate: string,
  frequency: RecurringFrequency,
  anchorDay?: number | null
): string {
  switch (frequency) {
    case 'weekly':
      return addDaysIso(isoDate, 7);
    case 'biweekly':
      return addDaysIso(isoDate, 14);
    case 'monthly':
      return addMonthsClamped(isoDate, 1, anchorDay);
    case 'quarterly':
      return addMonthsClamped(isoDate, 3, anchorDay);
    case 'yearly':
      return addMonthsClamped(isoDate, 12, anchorDay);
  }
}

export function formatReminderBucket(offsetDays: number): ReminderBucket {
  const safe = Math.trunc(offsetDays);
  if (safe < 0) return `${safe}d`;
  if (safe === 0) return '0d';
  return `+${safe}d`;
}

export function isReminderSnoozed(
  snoozedUntilIso: string | null | undefined,
  todayIso: string
): boolean {
  if (!snoozedUntilIso || !isValidIsoDate(snoozedUntilIso) || !isValidIsoDate(todayIso)) {
    return false;
  }
  return snoozedUntilIso >= todayIso;
}

export function resolveReminderBucket(
  dueDateIso: string,
  todayIso: string,
  customOffsets?: readonly number[] | null
): ReminderBucket | null {
  const dueMs = parseIsoUtcMs(dueDateIso);
  const todayMs = parseIsoUtcMs(todayIso);
  if (dueMs === null || todayMs === null) return null;

  const diffDays = Math.round((todayMs - dueMs) / 86_400_000);
  const activeOffsets: readonly number[] =
    Array.isArray(customOffsets) && customOffsets.length > 0
      ? customOffsets
      : DEFAULT_REMINDER_OFFSETS;

  if (activeOffsets.includes(diffDays)) {
    return formatReminderBucket(diffDays);
  }
  return null;
}

function resolveAppBaseUrl(): string {
  const raw =
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim() ||
    'https://www.egretbill.com';
  return raw.replace(/\/+$/, '');
}

function buildErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 500);
  return String(err).slice(0, 500);
}

export function sanitizeErrorForLog(err: unknown): string {
  const raw = buildErrorMessage(err);
  const firstBlock = raw.split(/\r?\n\s+at\s+/)[0] ?? raw;
  return firstBlock
    .replace(/Failed query:[\s\S]*/i, 'Database query error')
    .replace(/\b(?:params|parameters)\s*:\s*\[[\s\S]*/i, '')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/]+@/g, '$1[redacted]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s,;'"&]+['"]?/gi,
      '$1=[redacted]'
    )
    .replace(/(?:[A-Za-z]:\\|\/(?:var|app|home|Users|usr|tmp|etc|opt|srv)\/)[^\s:'"]+/g, '[redacted-path]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .trim()
    .slice(0, 300);
}

async function incrementUsageEmailsSent(
  tx: DbOrTx,
  organizationId: string,
  month: string,
  now: Date
): Promise<void> {
  await tx
    .insert(schema.usageMonthly)
    .values({
      organizationId,
      month,
      pdfExportsCount: 0,
      emailsSentCount: 1,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [schema.usageMonthly.organizationId, schema.usageMonthly.month],
      set: {
        emailsSentCount: sql`${schema.usageMonthly.emailsSentCount} + 1`,
        updatedAt: now,
      },
    });
}

async function bestEffortFinalizeRecurringSend(params: {
  db: AppDb;
  orgId: string;
  invoiceId: string;
  notifId: string;
  scheduleId: string | null;
  deliveryId: string;
  providerMessageId: string | null;
  attemptCount: number;
  month: string;
  now: Date;
}): Promise<boolean> {
  const {
    db,
    orgId,
    invoiceId,
    notifId,
    scheduleId,
    deliveryId,
    providerMessageId,
    attemptCount,
    month,
    now,
  } = params;

  let invoiceOk = false;
  try {
    await db
      .update(schema.invoices)
      .set({
        status: 'Sent',
        sentAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.invoices.id, invoiceId),
          eq(schema.invoices.status, 'Draft'),
          isNull(schema.invoices.sentAt)
        )
      );
    invoiceOk = true;
  } catch (err) {
    console.error(
      '[ar-automation] recurring best-effort invoice update failed:',
      sanitizeErrorForLog(err)
    );
  }

  let notifOk = false;
  try {
    await db
      .update(schema.notifications)
      .set({
        status: 'sent',
        sentAt: now,
        attempts: attemptCount,
        lastError: null,
      })
      .where(eq(schema.notifications.id, notifId));
    notifOk = true;
  } catch (err) {
    console.error(
      '[ar-automation] recurring best-effort notification update failed:',
      sanitizeErrorForLog(err)
    );
  }

  if (scheduleId) {
    await db
      .update(schema.recurringSchedules)
      .set({
        lastRunStatus: 'ok',
        lastRunError: null,
        updatedAt: now,
      })
      .where(eq(schema.recurringSchedules.id, scheduleId))
      .catch((err) => {
        console.error(
          '[ar-automation] recurring best-effort schedule update failed:',
          sanitizeErrorForLog(err)
        );
      });
  }

  await db
    .update(schema.invoiceDeliveries)
    .set({
      providerMessageId,
      status: 'sent',
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.invoiceDeliveries.organizationId, orgId),
        eq(schema.invoiceDeliveries.id, deliveryId)
      )
    )
    .catch((err) => {
      console.error(
        '[ar-automation] recurring best-effort delivery update failed:',
        sanitizeErrorForLog(err)
      );
    });

  await incrementUsageEmailsSent(db, orgId, month, now).catch((err) => {
    console.error(
      '[ar-automation] recurring best-effort usage increment failed:',
      sanitizeErrorForLog(err)
    );
  });

  return invoiceOk && notifOk;
}

function extractScheduleIdFromDedupeKey(dedupeKey: string): string | null {
  if (!dedupeKey.startsWith('rec:')) return null;
  const parts = dedupeKey.split(':');
  return parts[1] && parts[1].length >= 8 ? parts[1] : null;
}

async function sendOwnerRecurringFailureAlert(params: {
  db: AppDb;
  org: typeof schema.organization.$inferSelect;
  scheduleId: string;
  dedupeKey: string;
  reason: string;
  invoiceNumber?: string | null;
  now: Date;
}): Promise<void> {
  const { db, org, scheduleId, dedupeKey, reason, invoiceNumber, now } = params;
  const [ownerMember] = await db
    .select({ email: schema.user.email })
    .from(schema.member)
    .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
    .where(
      and(
        eq(schema.member.organizationId, org.id),
        eq(schema.member.role, 'owner')
      )
    )
    .limit(1);

  const recipient = normalizeSingleRecipientEmail(ownerMember?.email?.trim().toLowerCase()) || '';
  const [alertNotif] = await db
    .insert(schema.notifications)
    .values({
      organizationId: org.id,
      invoiceId: null,
      channel: 'in_app',
      eventType: 'recurring.failure_alert',
      recipient,
      status: 'sent',
      dedupeKey,
      attempts: 1,
      lastError: reason.slice(0, 300),
      scheduledFor: now,
      sentAt: now,
    })
    .onConflictDoNothing({ target: schema.notifications.dedupeKey })
    .returning({ id: schema.notifications.id });

  if (!alertNotif) return;

  const apiKey = process.env.RESEND_API_KEY?.trim();
  const safeRecipient = normalizeSingleRecipientEmail(recipient);
  if (!apiKey || !safeRecipient || org.emailSendingPaused) {
    return;
  }

  try {
    const resend = getResendClient(apiKey);
    const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
    const from =
      process.env.RESEND_FROM_EMAIL?.trim() || `EgretBill <notifications@${fromDomain}>`;
    const safeTo = assertSingleRecipientEmail(safeRecipient, 'recurring.failure_alert');
    const label = invoiceNumber
      ? `recurring schedule (${invoiceNumber})`
      : `recurring schedule ${scheduleId}`;
    const safeSubject =
      sanitizeEmailHeaderValue(`Action needed: ${label} failed`, 200) ||
      'Action needed: recurring schedule failed';
    const { error } = await withResendTimeout(
      resend.emails.send({
        from,
        to: safeTo,
        subject: safeSubject,
        text: `Your ${label} failed to run: ${reason}\n\nOpen your workspace dashboard to review and resolve the issue.`,
      }),
      'recurring.failure_alert'
    );
    if (error) {
      throw new Error(error.message || 'Resend email delivery failed.');
    }
  } catch (emailErr) {
    console.error(
      '[ar-automation] owner failure alert email failed:',
      sanitizeErrorForLog(emailErr)
    );
  }
}

/**
 * Reusable AR Automation Engine (Reminders + Recurring Invoices).
 * Safe to invoke multiple times per day — Postgres lease row + atomic dedupe keys prevent duplicate emails & invoices.
 */
export async function runArAutomation(now: Date = new Date()): Promise<ArAutomationResult> {
  const todayIso = utcIsoDate(now);
  const month = utcMonth(now);
  const emptyResult: ArAutomationResult = {
    skipped: false,
    runAt: now.toISOString(),
    todayIso,
    reminders: {
      evaluated: 0,
      sent: 0,
      skippedDuplicate: 0,
      suppressed: 0,
      failed: 0,
    },
    recurring: {
      evaluated: 0,
      generated: 0,
      sent: 0,
      skippedDuplicate: 0,
      failed: 0,
    },
  };

  if (process.env.DISABLE_AR_CRON === 'true') {
    return {
      ...emptyResult,
      skipped: true,
      reason: 'kill_switch',
    };
  }

  const db = await ensureDbReady();
  const lease = await claimWebhookEvent(
    {
      provider: 'internal_cron',
      providerEventId: 'ar_automation_lease',
      eventType: 'cron.ar_automation',
      staleLeaseMs: AR_LEASE_STALE_MS,
      now,
    },
    db
  );

  if (!lease.claimed) {
    return {
      ...emptyResult,
      skipped: true,
      reason: 'lease_held',
    };
  }

  const baseUrl = resolveAppBaseUrl();
  const paidEffectivePlanCondition = and(
    inArray(schema.organization.plan, ['pro', 'business']),
    or(
      eq(schema.organization.subscriptionStatus, 'active'),
      and(
        eq(schema.organization.subscriptionStatus, 'trialing'),
        isNotNull(schema.organization.trialEndsAt),
        gt(schema.organization.trialEndsAt, now)
      ),
      and(
        eq(schema.organization.subscriptionStatus, 'past_due'),
        isNotNull(schema.organization.gracePeriodEndsAt),
        gt(schema.organization.gracePeriodEndsAt, now)
      )
    )!
  )!;

  try {
  // =========================================================================
  // PART A — Automated Invoice Reminders (-3d, +1d, +7d, +14d)
  // =========================================================================
  const minDueDateIso = addDaysIso(todayIso, -180);
  const maxDueDateIso = addDaysIso(todayIso, 60);
  const reminderCandidates = await db
    .select({
      invoice: schema.invoices,
      org: schema.organization,
    })
    .from(schema.invoices)
    .innerJoin(
      schema.organization,
      eq(schema.invoices.organizationId, schema.organization.id)
    )
    .where(
      and(
        inArray(schema.invoices.status, ['Sent', 'Viewed', 'Overdue']),
        isNull(schema.invoices.voidedAt),
        gt(schema.invoices.balanceDueMu, 0),
        eq(schema.invoices.reminderEnabled, true),
        isNotNull(schema.invoices.dueDate),
        gte(schema.invoices.dueDate, minDueDateIso),
        lte(schema.invoices.dueDate, maxDueDateIso),
        or(
          isNull(schema.invoices.reminderSnoozedUntil),
          lt(schema.invoices.reminderSnoozedUntil, todayIso)
        ),
        eq(schema.organization.emailSendingPaused, false),
        paidEffectivePlanCondition,
        sql`coalesce(trim(${schema.invoices.clientSnapshot}->>'email'), '') <> ''`,
        sql`coalesce(${schema.invoices.issuerSnapshot}->>'documentType', 'invoice') NOT IN ('quote', 'estimate')`
      )
    )
    .orderBy(asc(schema.invoices.dueDate), asc(schema.invoices.id))
    .limit(MAX_AR_REMINDERS_PER_RUN);

  const profileNameCache = new Map<
    string,
    { name: string; replyTo?: string; defaultCurrencyCode: string }
  >();
  const getBusinessMeta = async (orgId: string, fallbackName: string) => {
    const cached = profileNameCache.get(orgId);
    if (cached) return cached;
    const [profile] = await db
      .select({
        name: schema.businessProfiles.name,
        email: schema.businessProfiles.email,
        emailVerified: schema.businessProfiles.emailVerified,
        defaultCurrency: schema.businessProfiles.defaultCurrency,
      })
      .from(schema.businessProfiles)
      .where(
        and(
          eq(schema.businessProfiles.organizationId, orgId),
          eq(schema.businessProfiles.isDefault, true)
        )
      )
      .limit(1);
    const meta = {
      name: profile?.name?.trim() || fallbackName || 'EgretBill',
      replyTo: profile?.emailVerified && profile.email ? profile.email.trim() : undefined,
      defaultCurrencyCode: (profile?.defaultCurrency || 'USD').trim().toUpperCase(),
    };
    profileNameCache.set(orgId, meta);
    return meta;
  };

  for (const row of reminderCandidates) {
    const inv = row.invoice;
    const org = row.org;
    if (!inv.dueDate) continue;

    const effectivePlan = getEffectivePlan(org, now);
    if (!getEntitlements(effectivePlan).email) continue;

    // Skip invoices snoozed while bank transfer / ACH is clearing
    if (isReminderSnoozed(inv.reminderSnoozedUntil, todayIso)) continue;

    // Double safety net: never nag if an AR Inbox thread is disputed, auto-paused, or actively snoozed
    const [pausedThread] = await db
      .select({
        id: schema.arInboxThreads.id,
        status: schema.arInboxThreads.status,
        autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
      })
      .from(schema.arInboxThreads)
      .where(
        and(
          eq(schema.arInboxThreads.organizationId, org.id),
          eq(schema.arInboxThreads.invoiceId, inv.id),
          sql`(${schema.arInboxThreads.autoRemindersPaused} = true OR ${schema.arInboxThreads.status} = 'disputed' OR (${schema.arInboxThreads.status} = 'snoozed' AND ${schema.arInboxThreads.snoozedUntil} >= ${todayIso}))`
        )
      )
      .limit(1);
    if (pausedThread) continue;

    const orgConfig = org.reminderConfigJson;
    const customOffsets =
      orgConfig && Array.isArray(orgConfig.offsets) && orgConfig.offsets.length > 0
        ? orgConfig.offsets
        : null;

    let bucket = resolveReminderBucket(inv.dueDate, todayIso, customOffsets);
    let dedupeKey = bucket ? `rem:${inv.id}:${bucket}:${inv.dueDate}` : '';

    if (
      !bucket &&
      inv.reminderSnoozedUntil &&
      isValidIsoDate(inv.reminderSnoozedUntil) &&
      inv.reminderSnoozedUntil < todayIso
    ) {
      const dueMs = parseIsoUtcMs(inv.dueDate);
      const todayMs = parseIsoUtcMs(todayIso);
      const activeOffsets: readonly number[] =
        customOffsets && customOffsets.length > 0
          ? customOffsets
          : DEFAULT_REMINDER_OFFSETS;
      if (dueMs !== null && todayMs !== null && activeOffsets.length > 0) {
        const diffDays = Math.round((todayMs - dueMs) / 86_400_000);
        const maxOffset = Math.max(...activeOffsets);
        const maxOffsetIso = addDaysIso(inv.dueDate, maxOffset);
        if (diffDays > 0 && diffDays > maxOffset && maxOffsetIso <= inv.reminderSnoozedUntil) {
          const maxBucket = formatReminderBucket(maxOffset);
          const maxBucketDedupeKey = `rem:${inv.id}:${maxBucket}:${inv.dueDate}`;
          const [alreadySentMax] = await db
            .select({ id: schema.notifications.id })
            .from(schema.notifications)
            .where(
              and(
                eq(schema.notifications.dedupeKey, maxBucketDedupeKey),
                inArray(schema.notifications.status, ['sent', 'queued'])
              )
            )
            .limit(1);
          if (!alreadySentMax) {
            bucket = formatReminderBucket(diffDays);
            dedupeKey = `rem_snooze:${inv.id}:${inv.reminderSnoozedUntil}:${inv.dueDate}`;
          }
        }
      }
    }
    if (!bucket) continue;

    const recipient = (inv.clientSnapshot?.email || '').trim().toLowerCase();
    if (!recipient || !recipient.includes('@')) continue;

    // Dual Approval safety check (Business plan only): never dispatch automated reminders for an unapproved high-value invoice
    const bizMeta = await getBusinessMeta(org.id, org.name);
    const dualPolicy = parseDualApprovalPolicy(org.metadata);
    const sourceQuoteGrandTotalMu =
      effectivePlan === 'business'
        ? await resolveSourceQuoteGrandTotalMu(db, org.id, inv)
        : null;
    if (
      effectivePlan === 'business' &&
      requiresDualApproval(
        dualPolicy,
        inv.grandTotalMu,
        inv.issuerSnapshot?.documentType,
        inv.currencyCode,
        bizMeta.defaultCurrencyCode,
        sourceQuoteGrandTotalMu
      )
    ) {
      const [lineRows, latestApprovals] = await Promise.all([
        db
          .select()
          .from(schema.invoiceLineItems)
          .where(
            and(
              eq(schema.invoiceLineItems.organizationId, org.id),
              eq(schema.invoiceLineItems.invoiceId, inv.id)
            )
          ),
        getLatestInvoiceApprovals(db, org.id, [inv.id]),
      ]);
      const dualCheck = checkDualApprovalForSend({
        policy: dualPolicy,
        invoice: inv,
        defaultCurrencyCode: bizMeta.defaultCurrencyCode,
        lineItems: lineRows,
        latestApproval: latestApprovals.get(inv.id),
        sourceQuoteGrandTotalMu,
      });
      if (!dualCheck.ok) {
        continue;
      }
    }

    emptyResult.reminders.evaluated += 1;

    const reservation = await db.transaction(async (tx) => {
      const scoped = withOrgScope(org.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (!lockedOrg || lockedOrg.emailSendingPaused) {
        return { kind: 'skip' as const };
      }
      if (!getEntitlements(getEffectivePlan(lockedOrg, now)).email) {
        return { kind: 'skip' as const };
      }

      const [insertedNotif] = await tx
        .insert(schema.notifications)
        .values({
          organizationId: org.id,
          invoiceId: inv.id,
          channel: 'email',
          eventType: `invoice.reminder_${bucket}`,
          recipient,
          status: 'queued',
          dedupeKey,
          attempts: 0,
          scheduledFor: now,
        })
        .onConflictDoNothing({ target: schema.notifications.dedupeKey })
        .returning();

      let activeNotif = insertedNotif;
      if (!activeNotif) {
        const [reclaimed] = await tx
          .update(schema.notifications)
          .set({
            status: 'queued',
            attempts: sql`${schema.notifications.attempts} + 1`,
            lastError: null,
            scheduledFor: now,
          })
          .where(
            and(
              eq(schema.notifications.dedupeKey, dedupeKey),
              eq(schema.notifications.status, 'failed'),
              lt(schema.notifications.attempts, 3)
            )
          )
          .returning();
        if (!reclaimed) {
          return { kind: 'skipped_duplicate' as const };
        }
        activeNotif = reclaimed;
      }

      const attemptCount = Math.max(1, activeNotif.attempts);
      const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
      const sentToday = await countEmailsSentToday(org.id, now, tx);
      if (sentToday >= dailyLimit) {
        await tx
          .update(schema.notifications)
          .set({
            status: 'suppressed',
            attempts: attemptCount,
            lastError: 'daily_email_limit_reached',
          })
          .where(eq(schema.notifications.id, activeNotif.id));
        return { kind: 'suppressed' as const };
      }

      let clientHubUrl: string | undefined;
      if (getEntitlements(getEffectivePlan(lockedOrg, now)).clientHub && inv.clientId) {
        const [cRow] = await tx
          .select({
            statementToken: schema.clients.statementToken,
            email: schema.clients.email,
          })
          .from(schema.clients)
          .where(
            and(
              eq(schema.clients.organizationId, org.id),
              eq(schema.clients.id, inv.clientId)
            )
          )
          .limit(1);
        if (
          cRow?.statementToken &&
          cRow.email &&
          cRow.email.trim().toLowerCase() === recipient.trim().toLowerCase()
        ) {
          clientHubUrl = `${baseUrl}/s/${encodeURIComponent(cRow.statementToken)}`;
        }
      }

      const [reservedDelivery] = await tx
        .insert(schema.invoiceDeliveries)
        .values({
          organizationId: org.id,
          invoiceId: inv.id,
          channel: 'email',
          recipient,
          providerMessageId: null,
          status: 'sent',
          note: `Automated AR reminder (${bucket})`,
          createdByUserId: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return {
        kind: 'reserved' as const,
        activeNotif,
        attemptCount,
        reservedDelivery,
        clientHubUrl,
        lockedOrg,
      };
    });

    if (reservation.kind === 'skip') {
      continue;
    }
    if (reservation.kind === 'skipped_duplicate') {
      emptyResult.reminders.skippedDuplicate += 1;
      continue;
    }
    if (reservation.kind === 'suppressed') {
      emptyResult.reminders.suppressed += 1;
      continue;
    }

    const { activeNotif, attemptCount, reservedDelivery, clientHubUrl, lockedOrg } = reservation;

    let sent: { id: string | null; delivered?: boolean };
    try {
      const currencyCode = inv.currencyCode.trim() || 'USD';
      const amountFormatted = formatCurrency(
        fromMinorUnits(inv.balanceDueMu, currencyCode),
        currencyCode,
        inv.currencySymbol || '$'
      );
      const hostedUrl = `${baseUrl}/i/${inv.publicToken}`;

      const arReplyTo = lockedOrg.inboundAddressSlug
        ? buildOrgInboundAddress('ar', lockedOrg.inboundAddressSlug)
        : bizMeta.replyTo;

      sent = await sendReminderEmail({
        to: recipient,
        replyTo: arReplyTo,
        businessName: inv.issuerSnapshot?.name?.trim() || bizMeta.name,
        clientName: inv.clientSnapshot?.name || '',
        invoiceNumber: inv.invoiceNumber,
        amountFormatted,
        dueDate: inv.dueDate,
        bucket,
        hostedUrl,
        publicToken: inv.publicToken,
        paymentLink: inv.paymentLink || undefined,
        subjectTemplate: orgConfig?.subjectTemplate,
        bodyTemplate: orgConfig?.bodyTemplate,
        clientHubUrl,
      });
      if (sent.delivered === false) {
        throw new Error('Reminder email provider did not deliver.');
      }
    } catch (err) {
      await db
        .delete(schema.invoiceDeliveries)
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, org.id),
            eq(schema.invoiceDeliveries.id, reservedDelivery.id)
          )
        )
        .catch(() => {});
      await db
        .update(schema.notifications)
        .set({
          status: 'failed',
          attempts: attemptCount,
          lastError: sanitizeErrorForLog(err),
        })
        .where(eq(schema.notifications.id, activeNotif.id))
        .catch(() => {});
      emptyResult.reminders.failed += 1;
      continue;
    }

    try {
      await db.transaction(async (tx) => {
        await tx
          .update(schema.notifications)
          .set({
            status: 'sent',
            sentAt: now,
            attempts: attemptCount,
            lastError: null,
          })
          .where(eq(schema.notifications.id, activeNotif.id));

        await tx
          .update(schema.invoiceDeliveries)
          .set({
            providerMessageId: sent.id,
            status: 'sent',
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoiceDeliveries.organizationId, org.id),
              eq(schema.invoiceDeliveries.id, reservedDelivery.id)
            )
          );

        await incrementUsageEmailsSent(tx, org.id, month, now);
      });

      emptyResult.reminders.sent += 1;
    } catch (finalizeErr) {
      console.error(
        '[ar-automation] reminder post-send finalize failed:',
        sanitizeErrorForLog(finalizeErr)
      );
      // Preserve reservedDelivery (do NOT refund or mark notification 'failed') so reminders cannot double-send.
      let notifOk = false;
      try {
        await db
          .update(schema.notifications)
          .set({
            status: 'sent',
            sentAt: now,
            attempts: attemptCount,
            lastError: null,
          })
          .where(eq(schema.notifications.id, activeNotif.id));
        notifOk = true;
      } catch (repairErr) {
        console.error(
          '[ar-automation] reminder best-effort notification repair failed:',
          sanitizeErrorForLog(repairErr)
        );
      }
      await db
        .update(schema.invoiceDeliveries)
        .set({
          providerMessageId: sent.id,
          status: 'sent',
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, org.id),
            eq(schema.invoiceDeliveries.id, reservedDelivery.id)
          )
        )
        .catch(() => {});
      await incrementUsageEmailsSent(db, org.id, month, now).catch(() => {});
      if (notifOk) {
        emptyResult.reminders.sent += 1;
      } else {
        emptyResult.reminders.failed += 1;
      }
    }
  }

  // =========================================================================
  // PART B — Recurring Invoices
  // =========================================================================
  const newlyFailedRecurringNotifIds = new Set<string>();
  const paidDueSchedules = await db
    .select({
      id: schema.recurringSchedules.id,
      organizationId: schema.recurringSchedules.organizationId,
    })
    .from(schema.recurringSchedules)
    .innerJoin(
      schema.organization,
      eq(schema.recurringSchedules.organizationId, schema.organization.id)
    )
    .where(
      and(
        eq(schema.recurringSchedules.active, true),
        lte(schema.recurringSchedules.nextRunDate, todayIso),
        paidEffectivePlanCondition
      )
    )
    .orderBy(
      asc(schema.recurringSchedules.nextRunDate),
      asc(schema.recurringSchedules.id)
    )
    .limit(MAX_AR_RECURRING_PER_RUN);

  const remainingRecurringSlots = MAX_AR_RECURRING_PER_RUN - paidDueSchedules.length;
  const freeDueSchedules =
    remainingRecurringSlots > 0
      ? await db
          .select({
            id: schema.recurringSchedules.id,
            organizationId: schema.recurringSchedules.organizationId,
          })
          .from(schema.recurringSchedules)
          .innerJoin(
            schema.organization,
            eq(schema.recurringSchedules.organizationId, schema.organization.id)
          )
          .where(
            and(
              eq(schema.recurringSchedules.active, true),
              lte(schema.recurringSchedules.nextRunDate, todayIso),
              not(paidEffectivePlanCondition),
              sql`NOT EXISTS (
                SELECT 1 FROM notifications n
                WHERE n.dedupe_key = ('rec_plan_required:' || ${schema.recurringSchedules.id}::text || ':' || ${schema.recurringSchedules.nextRunDate}::text)
              )`
            )
          )
          .orderBy(
            asc(schema.recurringSchedules.nextRunDate),
            asc(schema.recurringSchedules.id)
          )
          .limit(remainingRecurringSlots)
      : [];

  const dueSchedules = [...paidDueSchedules, ...freeDueSchedules];

  for (const candidate of dueSchedules) {
    emptyResult.recurring.evaluated += 1;

    try {
      type TxOutcome =
        | { kind: 'skipped' }
        | { kind: 'skipped_duplicate' }
        | {
            kind: 'failed';
            scheduleId: string;
            org: typeof schema.organization.$inferSelect;
            reason: string;
            alertDedupeKey: string;
          }
        | {
            kind: 'generated';
            scheduleId: string;
            shouldAutoSend: boolean;
            autoSendBlockedReason: string | null;
            notifId: string;
            clonedInvoice: typeof schema.invoices.$inferSelect;
            clonedLines: Array<typeof schema.invoiceLineItems.$inferSelect>;
            org: typeof schema.organization.$inferSelect;
            recipient: string;
          };

      const outcome: TxOutcome = await db.transaction(async (tx) => {
        const scoped = withOrgScope(candidate.organizationId, tx);
        // Lock org first to guarantee consistent lock order across concurrent runs in the same org.
        const org = await scoped.lockOrgForUpdate();
        if (!org) return { kind: 'skipped' };

        const [sched] = await tx
          .select()
          .from(schema.recurringSchedules)
          .where(
            and(
              eq(schema.recurringSchedules.id, candidate.id),
              eq(schema.recurringSchedules.organizationId, candidate.organizationId)
            )
          )
          .for('update')
          .limit(1);

        if (!sched || !sched.active || sched.nextRunDate > todayIso) {
          return { kind: 'skipped' };
        }

        // Enforce endDate / maxRuns lifecycle caps before generating a new invoice
        const hitEndDate = Boolean(sched.endDate && sched.nextRunDate > sched.endDate);
        const hitMaxRuns =
          sched.maxRuns !== null &&
          sched.maxRuns !== undefined &&
          sched.runCount >= sched.maxRuns;
        if (hitEndDate || hitMaxRuns) {
          await tx
            .update(schema.recurringSchedules)
            .set({ active: false, updatedAt: now })
            .where(eq(schema.recurringSchedules.id, sched.id));

          await writeAuditLog(
            {
              organizationId: org.id,
              actorUserId: null,
              actorType: 'system',
              actorRole: 'system',
              action: 'recurring.schedule_completed',
              entityType: 'recurring_schedule',
              entityId: sched.id,
              diff: {
                reason: hitMaxRuns ? 'max_runs_reached' : 'end_date_passed',
                runCount: sched.runCount,
                maxRuns: sched.maxRuns ?? null,
                endDate: sched.endDate ?? null,
              },
            },
            tx
          );
          return { kind: 'skipped' };
        }

        const dueRunDate = sched.nextRunDate;
        const effectivePlan = getEffectivePlan(org, now);
        if (effectivePlan !== 'pro' && effectivePlan !== 'business') {
          await tx
            .insert(schema.notifications)
            .values({
              organizationId: org.id,
              invoiceId: null,
              channel: sched.autoSend ? 'email' : 'in_app',
              eventType: 'recurring.invoice_generated',
              recipient: '',
              status: 'suppressed',
              dedupeKey: `rec_plan_required:${sched.id}:${dueRunDate}`,
              attempts: 1,
              lastError: 'plan_required',
              scheduledFor: now,
            })
            .onConflictDoNothing({ target: schema.notifications.dedupeKey });
          return { kind: 'skipped' };
        }

        const dedupeKey = `rec:${sched.id}:${dueRunDate}`;

        const [notif] = await tx
          .insert(schema.notifications)
          .values({
            organizationId: org.id,
            invoiceId: null,
            channel: sched.autoSend ? 'email' : 'in_app',
            eventType: 'recurring.invoice_generated',
            recipient: '',
            status: 'queued',
            dedupeKey,
            attempts: 0,
            scheduledFor: now,
          })
          .onConflictDoNothing({ target: schema.notifications.dedupeKey })
          .returning();

        if (!notif) {
          return { kind: 'skipped_duplicate' };
        }

        const source = await scoped.getInvoiceWithItems(sched.sourceInvoiceId);
        if (!source) {
          await tx
            .update(schema.recurringSchedules)
            .set({
              active: false,
              lastRunAt: now,
              lastRunStatus: 'failed',
              lastRunError: 'Source invoice not found.',
              updatedAt: now,
            })
            .where(eq(schema.recurringSchedules.id, sched.id));
          await tx
            .update(schema.notifications)
            .set({
              status: 'failed',
              attempts: 1,
              lastError: 'source_invoice_not_found',
            })
            .where(eq(schema.notifications.id, notif.id));
          return {
            kind: 'failed',
            scheduleId: sched.id,
            org,
            reason: 'Source invoice not found.',
            alertDedupeKey: `rec_alert:${sched.id}:${dueRunDate}:missing_source`,
          };
        }

        const sourceDocType = source.invoice.issuerSnapshot?.documentType ?? 'invoice';
        if (
          source.invoice.voidedAt ||
          source.invoice.status === 'Cancelled' ||
          sourceDocType === 'quote' ||
          sourceDocType === 'estimate'
        ) {
          await tx
            .update(schema.recurringSchedules)
            .set({ active: false, updatedAt: now })
            .where(eq(schema.recurringSchedules.id, sched.id));
          await tx
            .update(schema.notifications)
            .set({
              status: 'suppressed',
              attempts: 1,
              lastError: 'invalid_source_invoice',
            })
            .where(eq(schema.notifications.id, notif.id));
          return { kind: 'skipped' };
        }

        const nextInvoiceNumber = await scoped.computeNextInvoiceNumber();
        const freshPublicToken = randomBytes(20).toString('base64url');

        let clonedDueDate: string | null = null;
        if (source.invoice.dueDate) {
          const srcIssueMs = parseIsoUtcMs(source.invoice.issueDate);
          const srcDueMs = parseIsoUtcMs(source.invoice.dueDate);
          const offsetDays =
            srcIssueMs !== null && srcDueMs !== null
              ? Math.max(0, Math.round((srcDueMs - srcIssueMs) / 86_400_000))
              : 15;
          clonedDueDate = addDaysIso(dueRunDate, offsetDays);
        }

        // V07-04: Strip any applied/waived late fee line item & metadata from recurring clones
        const lateFeeLineId = source.invoice.issuerSnapshot?.lateFeeLineItemId;
        const filteredSourceLines = lateFeeLineId
          ? source.lineItems.filter((line) => line.id !== lateFeeLineId)
          : source.lineItems;

        let clonedIssuerSnapshot = source.invoice.issuerSnapshot;
        if (clonedIssuerSnapshot) {
          clonedIssuerSnapshot = { ...clonedIssuerSnapshot };
          delete clonedIssuerSnapshot.lateFeeAppliedAt;
          delete clonedIssuerSnapshot.lateFeeLineItemId;
          delete clonedIssuerSnapshot.lateFeeAmountMu;
          delete clonedIssuerSnapshot.lateFeeWaivedAt;
        }

        let clonedSubtotalMu = source.invoice.subtotalMu;
        let clonedDiscountTotalMu = source.invoice.discountTotalMu;
        let clonedTaxableSubtotalMu = source.invoice.taxableSubtotalMu;
        let clonedTaxTotalMu = source.invoice.taxTotalMu;
        let clonedGrandTotalMu = source.invoice.grandTotalMu;

        const removedLateFeeLine = filteredSourceLines.length !== source.lineItems.length;
        if (removedLateFeeLine && filteredSourceLines.length > 0) {
          const currencyCode = source.invoice.currencyCode.trim() || 'USD';
          const effectiveTaxRatePpm =
            typeof source.invoice.taxRatePpm === 'number' &&
            Number.isSafeInteger(source.invoice.taxRatePpm) &&
            source.invoice.taxRatePpm >= 0
              ? source.invoice.taxRatePpm
              : source.invoice.taxRateBps * 100;
          const effectiveTaxRate = resolveEffectiveTaxRatePercent(
            source.invoice.taxRateBps,
            source.invoice.taxRatePpm
          );
          const discountValueMajor =
            source.invoice.discountType === 'percent'
              ? bpsToPercent(source.invoice.discountValue)
              : fromMinorUnits(source.invoice.discountValue, currencyCode);
          const lineItemsForCalc: LineItem[] = filteredSourceLines.map((line) => ({
            id: line.id,
            description: line.description,
            quantity: milliToQuantity(line.quantityMilli),
            unitType: line.unitType,
            unitPrice: fromMinorUnits(line.unitPriceMu, currencyCode),
            discount: fromMinorUnits(line.discountMu, currencyCode),
            taxable: line.taxable,
          }));
          const totals = calculateInvoiceTotals(
            lineItemsForCalc,
            source.invoice.discountType,
            discountValueMajor,
            effectiveTaxRate,
            fromMinorUnits(source.invoice.shippingFeeMu, currencyCode),
            0,
            'Draft',
            currencyCode,
            {
              reverseCharge: clonedIssuerSnapshot?.reverseCharge,
              smallBusinessExempt: clonedIssuerSnapshot?.smallBusinessExempt,
              secondaryTaxRate: clonedIssuerSnapshot?.secondaryTaxRate,
              taxInclusive: source.invoice.taxMode === 'inclusive',
              withholdingTaxRate: bpsToPercent(source.invoice.withholdingRateBps ?? 0),
              ratePpm: effectiveTaxRatePpm,
            }
          );
          clonedSubtotalMu = toMinorUnits(totals.subtotal, currencyCode);
          clonedDiscountTotalMu = toMinorUnits(totals.discountTotal, currencyCode);
          clonedTaxableSubtotalMu = toMinorUnits(totals.taxableSubtotal, currencyCode);
          clonedTaxTotalMu = toMinorUnits(totals.taxTotal, currencyCode);
          clonedGrandTotalMu = toMinorUnits(totals.grandTotal, currencyCode);
        } else if (
          source.invoice.issuerSnapshot?.lateFeeAppliedAt &&
          !source.invoice.issuerSnapshot?.lateFeeWaivedAt &&
          (source.invoice.issuerSnapshot.lateFeeAmountMu ?? 0) > 0
        ) {
          const feeMu = Math.max(0, Math.round(source.invoice.issuerSnapshot.lateFeeAmountMu ?? 0));
          clonedSubtotalMu = Math.max(0, clonedSubtotalMu - feeMu);
          clonedGrandTotalMu = Math.max(0, clonedGrandTotalMu - feeMu);
        }

        const [clonedInvoice] = await tx
          .insert(schema.invoices)
          .values({
            organizationId: org.id,
            createdByUserId: sched.createdByUserId ?? source.invoice.createdByUserId,
            businessProfileId: source.invoice.businessProfileId,
            clientId: source.invoice.clientId,
            externalLocalId: null,
            invoiceNumber: nextInvoiceNumber,
            publicToken: freshPublicToken,
            // Always persist as Draft inside tx; transition to Sent only after email delivery succeeds.
            status: 'Draft',
            issueDate: dueRunDate,
            dueDate: clonedDueDate,
            paymentTerms: source.invoice.paymentTerms,
            currencyCode: source.invoice.currencyCode,
            currencySymbol: source.invoice.currencySymbol,
            templateStyle: source.invoice.templateStyle,
            invoiceLanguage: source.invoice.invoiceLanguage,
            clientSnapshot: source.invoice.clientSnapshot,
            issuerSnapshot: clonedIssuerSnapshot,
            projectTitle: source.invoice.projectTitle,
            poNumber: source.invoice.poNumber,
            discountType: source.invoice.discountType,
            discountValue: source.invoice.discountValue,
            taxRateBps: source.invoice.taxRateBps,
            taxRatePpm: source.invoice.taxRatePpm,
            shippingFeeMu: source.invoice.shippingFeeMu,
            subtotalMu: clonedSubtotalMu,
            discountTotalMu: clonedDiscountTotalMu,
            taxableSubtotalMu: clonedTaxableSubtotalMu,
            taxTotalMu: clonedTaxTotalMu,
            grandTotalMu: clonedGrandTotalMu,
            amountPaidMu: 0,
            balanceDueMu: computeNetPayableMu(
              clonedGrandTotalMu,
              source.invoice.withholdingRateBps
            ),
            notes: source.invoice.notes,
            paymentInstructions: source.invoice.paymentInstructions,
            terms: source.invoice.terms,
            paymentLink: source.invoice.paymentLink,
            depositRequiredMu: source.invoice.depositRequiredMu,
            estimateApprovedAt: null,
            estimateApprovedBy: null,
            convertedFromId: null,
            reminderEnabled: source.invoice.reminderEnabled,
            taxMode: source.invoice.taxMode,
            withholdingRateBps: source.invoice.withholdingRateBps,
            sentAt: null,
            cachedPdfStorageKey: null,
            pdfContentHash: null,
            lastViewedAt: null,
            voidedAt: null,
            voidReason: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        let clonedLines: Array<typeof schema.invoiceLineItems.$inferSelect> = [];
        if (filteredSourceLines.length > 0) {
          clonedLines = await tx
            .insert(schema.invoiceLineItems)
            .values(
              filteredSourceLines.map((line, idx) => ({
                invoiceId: clonedInvoice.id,
                organizationId: org.id,
                position: idx,
                description: line.description,
                quantityMilli: line.quantityMilli,
                unitType: line.unitType,
                unitPriceMu: line.unitPriceMu,
                discountMu: line.discountMu,
                taxable: line.taxable,
              }))
            )
            .returning();
        }

        const effectiveAnchorDay =
          sched.anchorDay ?? Number(dueRunDate.slice(8, 10));
        const nextRunDate = advanceRecurringDate(
          dueRunDate,
          sched.frequency,
          effectiveAnchorDay
        );
        const nextRunCount = sched.runCount + 1;
        const reachedMaxRuns =
          sched.maxRuns !== null &&
          sched.maxRuns !== undefined &&
          nextRunCount >= sched.maxRuns;
        const passedEndDate = Boolean(sched.endDate && nextRunDate > sched.endDate);
        const keepActive = !(reachedMaxRuns || passedEndDate);

        const defaultProfileForCurrency = await scoped.getDefaultProfile();
        const defaultCurrencyCode =
          defaultProfileForCurrency?.defaultCurrency?.trim().toUpperCase() || 'USD';
        const dualPolicy = parseDualApprovalPolicy(org.metadata);
        const needsDualApproval = Boolean(
          sched.autoSend &&
            effectivePlan === 'business' &&
            requiresDualApproval(
              dualPolicy,
              clonedInvoice.grandTotalMu,
              clonedInvoice.issuerSnapshot?.documentType ?? 'invoice',
              clonedInvoice.currencyCode,
              defaultCurrencyCode
            )
        );

        const recipient = (source.invoice.clientSnapshot?.email || '').trim().toLowerCase();
        const hasValidRecipient = Boolean(recipient && recipient.includes('@'));
        const canEmailByPlan = getEntitlements(effectivePlan).email;
        const autoSendBlockedReason =
          sched.autoSend && !needsDualApproval
            ? !hasValidRecipient
              ? 'Client email address is missing for auto-send.'
              : !canEmailByPlan
                ? 'Auto-send requires a Pro or Business plan with email delivery.'
                : org.emailSendingPaused
                  ? org.emailPauseReason || 'Workspace email sending is paused.'
                  : null
            : null;
        const autoSendBlockedErrorCode = !hasValidRecipient
          ? 'missing_client_email'
          : !canEmailByPlan
            ? 'plan_required'
            : 'email_sending_paused';

        await tx
          .update(schema.recurringSchedules)
          .set({
            anchorDay: sched.anchorDay ?? effectiveAnchorDay,
            nextRunDate,
            runCount: nextRunCount,
            active: keepActive,
            lastRunAt: now,
            lastRunStatus: autoSendBlockedReason ? 'failed' : 'ok',
            lastRunError: autoSendBlockedReason,
            updatedAt: now,
          })
          .where(eq(schema.recurringSchedules.id, sched.id));

        const shouldAutoSend = Boolean(
          sched.autoSend &&
            !needsDualApproval &&
            canEmailByPlan &&
            hasValidRecipient &&
            !org.emailSendingPaused
        );

        await tx
          .update(schema.notifications)
          .set({
            invoiceId: clonedInvoice.id,
            recipient,
            channel: shouldAutoSend ? 'email' : 'in_app',
            status: needsDualApproval || autoSendBlockedReason
              ? 'suppressed'
              : shouldAutoSend
                ? 'queued'
                : 'sent',
            lastError: needsDualApproval
              ? 'dual_approval_required'
              : autoSendBlockedReason
                ? autoSendBlockedErrorCode
                : null,
            sentAt: needsDualApproval || shouldAutoSend || autoSendBlockedReason ? null : now,
          })
          .where(eq(schema.notifications.id, notif.id));

        if (needsDualApproval) {
          await writeAuditLog(
            {
              organizationId: org.id,
              actorUserId: null,
              actorType: 'system',
              actorRole: 'system',
              action: 'recurring.auto_send_blocked_dual_approval',
              entityType: 'invoice',
              entityId: clonedInvoice.id,
              diff: {
                scheduleId: sched.id,
                invoiceNumber: clonedInvoice.invoiceNumber,
                grandTotalMu: clonedInvoice.grandTotalMu,
                thresholdMu: dualPolicy.thresholdMu,
              },
            },
            tx
          );
        }

        const sourceLastEditorUserId = await getLatestInvoiceEditorUserId(
          tx,
          org.id,
          sched.sourceInvoiceId
        );
        const effectiveLastEditorUserId =
          sourceLastEditorUserId ?? sched.createdByUserId ?? source.invoice.createdByUserId ?? null;

        await writeAuditLog(
          {
            organizationId: org.id,
            actorUserId: effectiveLastEditorUserId,
            actorType: 'system',
            actorRole: 'system',
            action: 'invoice.created',
            entityType: 'invoice',
            entityId: clonedInvoice.id,
            diff: {
              recurringScheduleId: sched.id,
              sourceInvoiceId: sched.sourceInvoiceId,
              invoiceNumber: clonedInvoice.invoiceNumber,
              ...(effectiveLastEditorUserId
                ? { attributedLastEditorUserId: effectiveLastEditorUserId }
                : {}),
            },
          },
          tx
        );

        await writeAuditLog(
          {
            organizationId: org.id,
            actorUserId: null,
            actorType: 'system',
            actorRole: 'system',
            action: 'recurring.invoice_generated',
            entityType: 'invoice',
            entityId: clonedInvoice.id,
            diff: {
              scheduleId: sched.id,
              sourceInvoiceId: sched.sourceInvoiceId,
              invoiceNumber: clonedInvoice.invoiceNumber,
              dueRunDate,
              nextRunDate,
              frequency: sched.frequency,
              autoSend: shouldAutoSend,
              ...(needsDualApproval ? { heldForDualApproval: true } : {}),
              ...(autoSendBlockedReason ? { autoSendBlockedReason } : {}),
            },
          },
          tx
        );

        return {
          kind: 'generated',
          scheduleId: sched.id,
          shouldAutoSend,
          autoSendBlockedReason,
          notifId: notif.id,
          clonedInvoice,
          clonedLines,
          org,
          recipient,
        };
      });

      if (outcome.kind === 'skipped_duplicate') {
        emptyResult.recurring.skippedDuplicate += 1;
        continue;
      }
      if (outcome.kind === 'failed') {
        emptyResult.recurring.failed += 1;
        await sendOwnerRecurringFailureAlert({
          db,
          org: outcome.org,
          scheduleId: outcome.scheduleId,
          dedupeKey: outcome.alertDedupeKey,
          reason: outcome.reason,
          now,
        });
        continue;
      }
      if (outcome.kind !== 'generated') {
        continue;
      }

      emptyResult.recurring.generated += 1;
      if (outcome.autoSendBlockedReason) {
        emptyResult.recurring.failed += 1;
      }

      const deliverRecurringNotice = async (params: {
        scheduleId: string;
        notifId: string;
        attemptCount: number;
        clonedInvoice: typeof schema.invoices.$inferSelect;
        clonedLines: Array<typeof schema.invoiceLineItems.$inferSelect>;
        org: typeof schema.organization.$inferSelect;
        recipient: string;
      }): Promise<void> => {
        const reservation = await db.transaction(async (tx) => {
          const scoped = withOrgScope(params.org.id, tx);
          const lockedOrg = await scoped.lockOrgForUpdate();
          const canEmailByPlan = lockedOrg
            ? getEntitlements(getEffectivePlan(lockedOrg, now)).email
            : false;
          if (!lockedOrg || lockedOrg.emailSendingPaused || !canEmailByPlan) {
            const blockCode = !lockedOrg
              ? 'org_not_found'
              : lockedOrg.emailSendingPaused
                ? 'email_sending_paused'
                : 'plan_required';
            const blockReason = !lockedOrg
              ? 'Workspace not found.'
              : lockedOrg.emailSendingPaused
                ? lockedOrg.emailPauseReason || 'Workspace email sending is paused.'
                : 'Auto-send requires a Pro or Business plan with email delivery.';
            await tx
              .update(schema.notifications)
              .set({
                status: 'failed',
                attempts: params.attemptCount,
                lastError: blockCode,
              })
              .where(eq(schema.notifications.id, params.notifId));
            await tx
              .update(schema.recurringSchedules)
              .set({
                lastRunStatus: 'failed',
                lastRunError: blockReason,
                updatedAt: now,
              })
              .where(eq(schema.recurringSchedules.id, params.scheduleId));
            return { kind: 'blocked' as const, limitErr: blockReason };
          }
          const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
          const sentToday = await countEmailsSentToday(params.org.id, now, tx);
          if (sentToday >= dailyLimit) {
            const limitErr = `Daily email sending limit reached (${dailyLimit}/day).`;
            await tx
              .update(schema.notifications)
              .set({
                status: 'failed',
                attempts: params.attemptCount,
                lastError: 'daily_email_limit_reached',
              })
              .where(eq(schema.notifications.id, params.notifId));
            await tx
              .update(schema.recurringSchedules)
              .set({
                lastRunStatus: 'failed',
                lastRunError: limitErr,
                updatedAt: now,
              })
              .where(eq(schema.recurringSchedules.id, params.scheduleId));
            return { kind: 'blocked' as const, limitErr };
          }

          const [reservedDelivery] = await tx
            .insert(schema.invoiceDeliveries)
            .values({
              organizationId: params.org.id,
              invoiceId: params.clonedInvoice.id,
              channel: 'email',
              recipient: params.recipient,
              providerMessageId: null,
              status: 'sent',
              note: 'Automated recurring invoice email',
              createdByUserId: null,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          return { kind: 'reserved' as const, reservedDelivery, lockedOrg };
        });

        if (reservation.kind === 'blocked') {
          newlyFailedRecurringNotifIds.add(params.notifId);
          emptyResult.recurring.failed += 1;
          return;
        }

        const { reservedDelivery, lockedOrg } = reservation;

        let sent: { id: string | null; delivered?: boolean };
        try {
          const bizMeta = await getBusinessMeta(lockedOrg.id, lockedOrg.name);
          const currencyCode = params.clonedInvoice.currencyCode.trim() || 'USD';
          const amountFormatted = formatCurrency(
            fromMinorUnits(params.clonedInvoice.balanceDueMu, currencyCode),
            currencyCode,
            params.clonedInvoice.currencySymbol || '$'
          );
          const hostedUrl = `${baseUrl}/i/${params.clonedInvoice.publicToken}`;

          // Render invoice PDF so automated recurring emails include the PDF attachment
          let pdfBuffer: Buffer | undefined;
          let pdfFilename: string | undefined;
          try {
            const [profileRow] = await db
              .select()
              .from(schema.businessProfiles)
              .where(
                and(
                  eq(schema.businessProfiles.organizationId, lockedOrg.id),
                  eq(schema.businessProfiles.isDefault, true)
                )
              )
              .limit(1);

            const effectivePlan = getEffectivePlan(lockedOrg, now);
            const entitlements = getEntitlements(effectivePlan);
            const profile = applyIssuerSnapshot(
              serializeProfile(profileRow ?? null),
              params.clonedInvoice.issuerSnapshot
            );
            if (entitlements.logoOnExport && profileRow?.logoStorageKey) {
              profile.logoBase64 = await loadOrgLogoDataUri(profileRow.logoStorageKey);
            }
            const serializedInv = serializeInvoice(
              params.clonedInvoice,
              params.clonedLines
            );
            const pdfInvoice =
              serializedInv.status === 'Draft'
                ? { ...serializedInv, status: 'Sent' as const }
                : serializedInv;
            pdfBuffer = await renderInvoicePdf(
              pdfInvoice,
              profile,
              policyFor(effectivePlan)
            );
            pdfFilename = safeFileName(params.clonedInvoice.invoiceNumber);
          } catch (pdfErr) {
            console.error(
              '[ar-automation] recurring PDF render failed (falling back to hosted link):',
              sanitizeErrorForLog(pdfErr)
            );
          }

          sent = await sendRecurringInvoiceNoticeEmail({
            to: params.recipient,
            replyTo: bizMeta.replyTo,
            businessName: params.clonedInvoice.issuerSnapshot?.name?.trim() || bizMeta.name,
            clientName: params.clonedInvoice.clientSnapshot?.name || '',
            invoiceNumber: params.clonedInvoice.invoiceNumber,
            amountFormatted,
            dueDate: params.clonedInvoice.dueDate,
            hostedUrl,
            paymentLink: params.clonedInvoice.paymentLink || undefined,
            pdfFilename,
            pdfBuffer,
          });
          if (sent.delivered === false) {
            throw new Error('Recurring invoice email provider did not deliver.');
          }
        } catch (err) {
          await db
            .delete(schema.invoiceDeliveries)
            .where(
              and(
                eq(schema.invoiceDeliveries.organizationId, lockedOrg.id),
                eq(schema.invoiceDeliveries.id, reservedDelivery.id)
              )
            )
            .catch(() => {});
          newlyFailedRecurringNotifIds.add(params.notifId);
          const cleanErr = sanitizeErrorForLog(err);
          await db
            .update(schema.notifications)
            .set({
              status: 'failed',
              attempts: params.attemptCount,
              lastError: cleanErr,
            })
            .where(eq(schema.notifications.id, params.notifId))
            .catch(() => {});
          await db
            .update(schema.recurringSchedules)
            .set({
              lastRunStatus: 'failed',
              lastRunError: cleanErr,
              updatedAt: now,
            })
            .where(eq(schema.recurringSchedules.id, params.scheduleId))
            .catch(() => {});
          emptyResult.recurring.failed += 1;
          return;
        }

        try {
          await db.transaction(async (tx) => {
            await tx
              .update(schema.invoices)
              .set({
                status: 'Sent',
                sentAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.invoices.id, params.clonedInvoice.id),
                  eq(schema.invoices.status, 'Draft'),
                  isNull(schema.invoices.sentAt)
                )
              );

            await tx
              .update(schema.notifications)
              .set({
                status: 'sent',
                sentAt: now,
                attempts: params.attemptCount,
                lastError: null,
              })
              .where(eq(schema.notifications.id, params.notifId));

            await tx
              .update(schema.recurringSchedules)
              .set({
                lastRunStatus: 'ok',
                lastRunError: null,
                updatedAt: now,
              })
              .where(eq(schema.recurringSchedules.id, params.scheduleId));

            await tx
              .update(schema.invoiceDeliveries)
              .set({
                providerMessageId: sent.id,
                status: 'sent',
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.invoiceDeliveries.organizationId, lockedOrg.id),
                  eq(schema.invoiceDeliveries.id, reservedDelivery.id)
                )
              );

            await incrementUsageEmailsSent(tx, lockedOrg.id, month, now);
          });

          emptyResult.recurring.sent += 1;
        } catch (finalizeErr) {
          console.error(
            '[ar-automation] recurring post-send finalize failed:',
            sanitizeErrorForLog(finalizeErr)
          );
          const repaired = await bestEffortFinalizeRecurringSend({
            db,
            orgId: lockedOrg.id,
            invoiceId: params.clonedInvoice.id,
            notifId: params.notifId,
            scheduleId: params.scheduleId,
            deliveryId: reservedDelivery.id,
            providerMessageId: sent.id,
            attemptCount: params.attemptCount,
            month,
            now,
          });
          if (repaired) {
            emptyResult.recurring.sent += 1;
          } else {
            emptyResult.recurring.failed += 1;
          }
        }
      };

      if (outcome.shouldAutoSend) {
        await deliverRecurringNotice({
          scheduleId: outcome.scheduleId,
          notifId: outcome.notifId,
          attemptCount: 1,
          clonedInvoice: outcome.clonedInvoice,
          clonedLines: outcome.clonedLines,
          org: outcome.org,
          recipient: outcome.recipient,
        });
      }
    } catch (err) {
      const cleanErr = sanitizeErrorForLog(err);
      console.error(
        '[ar-automation] recurring schedule processing failed:',
        candidate.id,
        cleanErr
      );
      await db
        .update(schema.recurringSchedules)
        .set({
          lastRunAt: now,
          lastRunStatus: 'failed',
          lastRunError: cleanErr,
          updatedAt: now,
        })
        .where(eq(schema.recurringSchedules.id, candidate.id))
        .catch(() => {});
      const [orgForAlert] = await db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, candidate.organizationId))
        .limit(1);
      if (orgForAlert) {
        await sendOwnerRecurringFailureAlert({
          db,
          org: orgForAlert,
          scheduleId: candidate.id,
          dedupeKey: `rec_alert:${candidate.id}:${todayIso}:gen_err`,
          reason: cleanErr,
          now,
        });
      }
      emptyResult.recurring.failed += 1;
    }
  }

  // Bounded retry for failed recurring invoice email notifications (up to 3 total attempts)
  const failedRecurringNotifs = await db
    .select({
      id: schema.notifications.id,
      organizationId: schema.notifications.organizationId,
      invoiceId: schema.notifications.invoiceId,
      recipient: schema.notifications.recipient,
      dedupeKey: schema.notifications.dedupeKey,
    })
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.eventType, 'recurring.invoice_generated'),
        eq(schema.notifications.channel, 'email'),
        eq(schema.notifications.status, 'failed'),
        lt(schema.notifications.attempts, 3),
        isNotNull(schema.notifications.invoiceId)
      )
    )
    .orderBy(asc(schema.notifications.scheduledFor), asc(schema.notifications.id))
    .limit(MAX_AR_RECURRING_PER_RUN);

  for (const candidate of failedRecurringNotifs) {
    if (!candidate.invoiceId || newlyFailedRecurringNotifIds.has(candidate.id)) continue;
    const [reclaimed] = await db
      .update(schema.notifications)
      .set({
        status: 'queued',
        attempts: sql`${schema.notifications.attempts} + 1`,
        lastError: null,
        scheduledFor: now,
      })
      .where(
        and(
          eq(schema.notifications.id, candidate.id),
          eq(schema.notifications.status, 'failed'),
          lt(schema.notifications.attempts, 3)
        )
      )
      .returning();
    if (!reclaimed) continue;

    const scheduleId = extractScheduleIdFromDedupeKey(candidate.dedupeKey);
    const [orgRow] = await db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, candidate.organizationId))
      .limit(1);
    const invWithItems = await withOrgScope(candidate.organizationId, db).getInvoiceWithItems(
      candidate.invoiceId
    );
    const recipient = reclaimed.recipient.trim().toLowerCase();

    if (
      !orgRow ||
      !invWithItems ||
      orgRow.emailSendingPaused ||
      !getEntitlements(getEffectivePlan(orgRow, now)).email ||
      !recipient ||
      !recipient.includes('@') ||
      invWithItems.invoice.voidedAt ||
      invWithItems.invoice.status === 'Cancelled'
    ) {
      await db
        .update(schema.notifications)
        .set({
          status: 'suppressed',
          lastError: 'retry_ineligible',
        })
        .where(eq(schema.notifications.id, reclaimed.id));
      continue;
    }

    if (invWithItems.invoice.status !== 'Draft' || Boolean(invWithItems.invoice.sentAt)) {
      await db
        .update(schema.notifications)
        .set({
          status: 'suppressed',
          lastError: 'already_sent_or_paid',
        })
        .where(eq(schema.notifications.id, reclaimed.id));
      continue;
    }

    // V14-02: Enforce Dual Approval check on retry before sending (Business plan only)
    if (getEffectivePlan(orgRow, now) === 'business') {
      const dualPolicy = parseDualApprovalPolicy(orgRow.metadata);
      const [retryProfile] = await db
        .select({ defaultCurrency: schema.businessProfiles.defaultCurrency })
        .from(schema.businessProfiles)
        .where(
          and(
            eq(schema.businessProfiles.organizationId, orgRow.id),
            eq(schema.businessProfiles.isDefault, true)
          )
        )
        .limit(1);
      const latestApprovals = await getLatestInvoiceApprovals(db, orgRow.id, [
        invWithItems.invoice.id,
      ]);
      const dualCheck = checkDualApprovalForSend({
        policy: dualPolicy,
        invoice: invWithItems.invoice,
        defaultCurrencyCode: retryProfile?.defaultCurrency?.trim().toUpperCase() || 'USD',
        lineItems: invWithItems.lineItems,
        latestApproval: latestApprovals.get(invWithItems.invoice.id),
      });
      if (!dualCheck.ok) {
        await db
          .update(schema.notifications)
          .set({
            status: 'suppressed',
            lastError: 'dual_approval_required',
          })
          .where(eq(schema.notifications.id, reclaimed.id));
        continue;
      }
    }

    const retryReservation = await db.transaction(async (tx) => {
      const scoped = withOrgScope(orgRow.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (
        !lockedOrg ||
        lockedOrg.emailSendingPaused ||
        !getEntitlements(getEffectivePlan(lockedOrg, now)).email
      ) {
        await tx
          .update(schema.notifications)
          .set({ status: 'suppressed', lastError: 'retry_ineligible' })
          .where(eq(schema.notifications.id, reclaimed.id));
        return { kind: 'skip' as const };
      }

      const freshInvWithItems = await scoped.getInvoiceWithItems(candidate.invoiceId!, {
        forUpdate: true,
      });
      if (
        !freshInvWithItems ||
        freshInvWithItems.invoice.voidedAt ||
        freshInvWithItems.invoice.status !== 'Draft' ||
        Boolean(freshInvWithItems.invoice.sentAt)
      ) {
        await tx
          .update(schema.notifications)
          .set({ status: 'suppressed', lastError: 'already_sent_or_paid' })
          .where(eq(schema.notifications.id, reclaimed.id));
        return { kind: 'skip' as const };
      }

      // V14-02: Re-run Dual Approval check INSIDE reservation tx on locked org + reloaded locked invoice/items
      if (getEffectivePlan(lockedOrg, now) === 'business') {
        const dualPolicy = parseDualApprovalPolicy(lockedOrg.metadata);
        const retryProfile = await scoped.getDefaultProfile();
        const latestApprovals = await getLatestInvoiceApprovals(tx, lockedOrg.id, [
          freshInvWithItems.invoice.id,
        ]);
        const sourceQuoteGrandTotalMu = await resolveSourceQuoteGrandTotalMu(
          tx,
          lockedOrg.id,
          freshInvWithItems.invoice
        );
        const dualCheck = checkDualApprovalForSend({
          policy: dualPolicy,
          invoice: freshInvWithItems.invoice,
          defaultCurrencyCode: retryProfile?.defaultCurrency?.trim().toUpperCase() || 'USD',
          lineItems: freshInvWithItems.lineItems,
          latestApproval: latestApprovals.get(freshInvWithItems.invoice.id),
          sourceQuoteGrandTotalMu,
        });
        if (!dualCheck.ok) {
          await tx
            .update(schema.notifications)
            .set({
              status: 'suppressed',
              lastError: 'dual_approval_required',
            })
            .where(eq(schema.notifications.id, reclaimed.id));
          return { kind: 'skip' as const };
        }
      }

      const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
      const sentToday = await countEmailsSentToday(lockedOrg.id, now, tx);
      if (sentToday >= dailyLimit) {
        const limitErr = `Daily email sending limit reached (${dailyLimit}/day).`;
        await tx
          .update(schema.notifications)
          .set({
            status: 'failed',
            attempts: reclaimed.attempts,
            lastError: 'daily_email_limit_reached',
          })
          .where(eq(schema.notifications.id, reclaimed.id));
        if (scheduleId) {
          await tx
            .update(schema.recurringSchedules)
            .set({
              lastRunStatus: 'failed',
              lastRunError: limitErr,
              updatedAt: now,
            })
            .where(eq(schema.recurringSchedules.id, scheduleId));
        }
        return { kind: 'limit_reached' as const, limitErr, lockedOrg };
      }

      const [reservedDelivery] = await tx
        .insert(schema.invoiceDeliveries)
        .values({
          organizationId: lockedOrg.id,
          invoiceId: freshInvWithItems.invoice.id,
          channel: 'email',
          recipient,
          providerMessageId: null,
          status: 'sent',
          note: 'Automated recurring invoice email (retry)',
          createdByUserId: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return { kind: 'reserved' as const, reservedDelivery, lockedOrg, freshInvWithItems };
    });

    if (retryReservation.kind === 'skip') {
      continue;
    }
    if (retryReservation.kind === 'limit_reached') {
      if (reclaimed.attempts >= 3) {
        await sendOwnerRecurringFailureAlert({
          db,
          org: retryReservation.lockedOrg,
          scheduleId: scheduleId ?? candidate.id,
          dedupeKey: `rec_alert:${scheduleId ?? candidate.id}:${reclaimed.id}`,
          reason: retryReservation.limitErr,
          invoiceNumber: invWithItems.invoice.invoiceNumber,
          now,
        });
      }
      emptyResult.recurring.failed += 1;
      continue;
    }

    const { reservedDelivery, lockedOrg, freshInvWithItems } = retryReservation;

    let sent: { id: string | null; delivered?: boolean };
    try {
      const bizMeta = await getBusinessMeta(lockedOrg.id, lockedOrg.name);
      const currencyCode = freshInvWithItems.invoice.currencyCode.trim() || 'USD';
      const amountFormatted = formatCurrency(
        fromMinorUnits(freshInvWithItems.invoice.balanceDueMu, currencyCode),
        currencyCode,
        freshInvWithItems.invoice.currencySymbol || '$'
      );
      const hostedUrl = `${baseUrl}/i/${freshInvWithItems.invoice.publicToken}`;

      let pdfBuffer: Buffer | undefined;
      let pdfFilename: string | undefined;
      try {
        const [profileRow] = await db
          .select()
          .from(schema.businessProfiles)
          .where(
            and(
              eq(schema.businessProfiles.organizationId, lockedOrg.id),
              eq(schema.businessProfiles.isDefault, true)
            )
          )
          .limit(1);
        const effectivePlan = getEffectivePlan(lockedOrg, now);
        const entitlements = getEntitlements(effectivePlan);
        const profile = applyIssuerSnapshot(
          serializeProfile(profileRow ?? null),
          freshInvWithItems.invoice.issuerSnapshot
        );
        if (entitlements.logoOnExport && profileRow?.logoStorageKey) {
          profile.logoBase64 = await loadOrgLogoDataUri(profileRow.logoStorageKey);
        }
        const serializedRetryInv = serializeInvoice(
          freshInvWithItems.invoice,
          freshInvWithItems.lineItems
        );
        const pdfRetryInvoice =
          serializedRetryInv.status === 'Draft'
            ? { ...serializedRetryInv, status: 'Sent' as const }
            : serializedRetryInv;
        pdfBuffer = await renderInvoicePdf(
          pdfRetryInvoice,
          profile,
          policyFor(effectivePlan)
        );
        pdfFilename = safeFileName(freshInvWithItems.invoice.invoiceNumber);
      } catch (pdfErr) {
        console.error(
          '[ar-automation] recurring retry PDF render failed:',
          sanitizeErrorForLog(pdfErr)
        );
      }

      sent = await sendRecurringInvoiceNoticeEmail({
        to: recipient,
        replyTo: bizMeta.replyTo,
        businessName: freshInvWithItems.invoice.issuerSnapshot?.name?.trim() || bizMeta.name,
        clientName: freshInvWithItems.invoice.clientSnapshot?.name || '',
        invoiceNumber: freshInvWithItems.invoice.invoiceNumber,
        amountFormatted,
        dueDate: freshInvWithItems.invoice.dueDate,
        hostedUrl,
        paymentLink: freshInvWithItems.invoice.paymentLink || undefined,
        pdfFilename,
        pdfBuffer,
      });
      if (sent.delivered === false) {
        throw new Error('Recurring retry email provider did not deliver.');
      }
    } catch (err) {
      await db
        .delete(schema.invoiceDeliveries)
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, lockedOrg.id),
            eq(schema.invoiceDeliveries.id, reservedDelivery.id)
          )
        )
        .catch(() => {});
      const cleanErr = sanitizeErrorForLog(err);
      await db
        .update(schema.notifications)
        .set({
          status: 'failed',
          attempts: reclaimed.attempts,
          lastError: cleanErr,
        })
        .where(eq(schema.notifications.id, reclaimed.id))
        .catch(() => {});
      if (scheduleId) {
        await db
          .update(schema.recurringSchedules)
          .set({
            lastRunStatus: 'failed',
            lastRunError: cleanErr,
            updatedAt: now,
          })
          .where(eq(schema.recurringSchedules.id, scheduleId))
          .catch(() => {});
      }
      if (reclaimed.attempts >= 3) {
        await sendOwnerRecurringFailureAlert({
          db,
          org: lockedOrg,
          scheduleId: scheduleId ?? candidate.id,
          dedupeKey: `rec_alert:${scheduleId ?? candidate.id}:${reclaimed.id}`,
          reason: cleanErr,
          invoiceNumber: freshInvWithItems.invoice.invoiceNumber,
          now,
        });
      }
      emptyResult.recurring.failed += 1;
      continue;
    }

    try {
      await db.transaction(async (tx) => {
        await tx
          .update(schema.invoices)
          .set({
            status: 'Sent',
            sentAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoices.id, freshInvWithItems.invoice.id),
              eq(schema.invoices.status, 'Draft'),
              isNull(schema.invoices.sentAt)
            )
          );

        await tx
          .update(schema.notifications)
          .set({
            status: 'sent',
            sentAt: now,
            attempts: reclaimed.attempts,
            lastError: null,
          })
          .where(eq(schema.notifications.id, reclaimed.id));

        if (scheduleId) {
          await tx
            .update(schema.recurringSchedules)
            .set({
              lastRunStatus: 'ok',
              lastRunError: null,
              updatedAt: now,
            })
            .where(eq(schema.recurringSchedules.id, scheduleId));
        }

        await tx
          .update(schema.invoiceDeliveries)
          .set({
            providerMessageId: sent.id,
            status: 'sent',
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoiceDeliveries.organizationId, lockedOrg.id),
              eq(schema.invoiceDeliveries.id, reservedDelivery.id)
            )
          );

        await incrementUsageEmailsSent(tx, lockedOrg.id, month, now);
      });

      emptyResult.recurring.sent += 1;
    } catch (finalizeErr) {
      console.error(
        '[ar-automation] recurring retry post-send finalize failed:',
        sanitizeErrorForLog(finalizeErr)
      );
      const repaired = await bestEffortFinalizeRecurringSend({
        db,
        orgId: lockedOrg.id,
        invoiceId: freshInvWithItems.invoice.id,
        notifId: reclaimed.id,
        scheduleId,
        deliveryId: reservedDelivery.id,
        providerMessageId: sent.id,
        attemptCount: reclaimed.attempts,
        month,
        now,
      });
      if (repaired) {
        emptyResult.recurring.sent += 1;
      } else {
        emptyResult.recurring.failed += 1;
      }
    }
  }

  // =========================================================================
  // PART C — Sweep Due Autopilot Jobs (Cancel-Before-Send fallback worker)
  // =========================================================================
  emptyResult.autopilotJobs = {
    claimed: 0,
    completed: 0,
    skipped: 0,
    requeued: 0,
    deadLetter: 0,
  };
  if (process.env.AUTOPILOT_GLOBAL_KILL !== 'true') {
    try {
      const dueJobs = await claimNextAutopilotJobs(db, 10, now);
      emptyResult.autopilotJobs.claimed = dueJobs.length;
      for (const job of dueJobs) {
        const res = await executeAutopilotJob(db, job, now);
        if (res.status === 'completed') emptyResult.autopilotJobs.completed += 1;
        else if (res.status === 'skipped') emptyResult.autopilotJobs.skipped += 1;
        else if (res.status === 'requeued') emptyResult.autopilotJobs.requeued += 1;
        else if (res.status === 'dead_letter') emptyResult.autopilotJobs.deadLetter += 1;
      }
    } catch (jobErr) {
      console.error(
        '[ar-automation] autopilot job sweep failed:',
        sanitizeErrorForLog(jobErr)
      );
    }
  }

  // =========================================================================
  // PART D — Weekly Cash Digest Email Dispatch (deduped per org & ISO week)
  // =========================================================================
  emptyResult.weeklyDigests = {
    evaluated: 0,
    sent: 0,
    skippedDuplicate: 0,
    failed: 0,
  };
  if (process.env.AUTOPILOT_GLOBAL_KILL !== 'true') {
    try {
      const todayDow = now.getUTCDay();
      const isoWeekKey = getIsoWeekKey(now);
      const digestPolicies = await db
        .select({
          policy: schema.autopilotPolicies,
          org: schema.organization,
        })
        .from(schema.autopilotPolicies)
        .innerJoin(
          schema.organization,
          eq(schema.autopilotPolicies.organizationId, schema.organization.id)
        )
        .where(
          and(
            eq(schema.autopilotPolicies.weeklyDigestEnabled, true),
            eq(schema.autopilotPolicies.weeklyDigestDay, todayDow),
            eq(schema.organization.emailSendingPaused, false),
            paidEffectivePlanCondition
          )
        )
        .limit(50);

      for (const row of digestPolicies) {
        const org = row.org;
        const effectivePlan = getEffectivePlan(org, now);
        const entitlements = getEntitlements(effectivePlan);
        if (!entitlements.email || !entitlements.autopilot) {
          continue;
        }
        emptyResult.weeklyDigests.evaluated += 1;

        const [ownerMember] = await db
          .select({ email: schema.user.email })
          .from(schema.member)
          .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
          .where(
            and(
              eq(schema.member.organizationId, org.id),
              eq(schema.member.role, 'owner')
            )
          )
          .limit(1);
        const recipient = ownerMember?.email?.trim().toLowerCase();
        if (!recipient || !recipient.includes('@')) continue;

        const dedupeKey = `weekly_digest:${org.id}:${isoWeekKey}`;
        const dayStart = utcStartOfDay(now);
        const digestReservation = await db.transaction(async (tx) => {
          const scoped = withOrgScope(org.id, tx);
          const lockedOrg = await scoped.lockOrgForUpdate();
          if (!lockedOrg || lockedOrg.emailSendingPaused) {
            return { kind: 'skip' as const };
          }
          const lockedEnt = getEntitlements(getEffectivePlan(lockedOrg, now));
          if (!lockedEnt.email || !lockedEnt.autopilot) {
            return { kind: 'skip' as const };
          }

          const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
          const sentInvoicesToday = await countEmailsSentToday(org.id, now, tx);
          const [digestCountRow] = await tx
            .select({ total: sql<number>`count(*)::int` })
            .from(schema.notifications)
            .where(
              and(
                eq(schema.notifications.organizationId, org.id),
                eq(schema.notifications.eventType, 'autopilot.weekly_digest'),
                eq(schema.notifications.channel, 'email'),
                inArray(schema.notifications.status, ['queued', 'sent']),
                gte(schema.notifications.scheduledFor, dayStart)
              )
            );
          const sentTodayTotal = sentInvoicesToday + Number(digestCountRow?.total ?? 0);
          if (sentTodayTotal >= dailyLimit) {
            return { kind: 'skip' as const };
          }

          const [notif] = await tx
            .insert(schema.notifications)
            .values({
              organizationId: org.id,
              invoiceId: null,
              channel: 'email',
              eventType: 'autopilot.weekly_digest',
              recipient,
              status: 'queued',
              dedupeKey,
              attempts: 1,
              scheduledFor: now,
            })
            .onConflictDoNothing({ target: schema.notifications.dedupeKey })
            .returning();

          if (!notif) {
            return { kind: 'skipped_duplicate' as const };
          }
          return { kind: 'reserved' as const, notif, lockedOrg };
        });

        if (digestReservation.kind === 'skip') {
          continue;
        }
        if (digestReservation.kind === 'skipped_duplicate') {
          emptyResult.weeklyDigests.skippedDuplicate += 1;
          continue;
        }

        const { notif, lockedOrg } = digestReservation;

        try {
          const digest = await buildWeeklyCashDigest(db, lockedOrg.id, now);
          const bizMeta = await getBusinessMeta(lockedOrg.id, lockedOrg.name);
          await sendWeeklyCashDigestEmail({
            to: recipient,
            businessName: bizMeta.name,
            digest,
            dashboardUrl: `${baseUrl}/autopilot`,
          });
        } catch (digestErr) {
          await db
            .update(schema.notifications)
            .set({ status: 'failed', lastError: sanitizeErrorForLog(digestErr) })
            .where(eq(schema.notifications.id, notif.id))
            .catch(() => {});
          emptyResult.weeklyDigests.failed += 1;
          continue;
        }

        try {
          await db.transaction(async (tx) => {
            await tx
              .update(schema.notifications)
              .set({ status: 'sent', sentAt: now, lastError: null })
              .where(eq(schema.notifications.id, notif.id));
            await incrementUsageEmailsSent(tx, lockedOrg.id, month, now);
          });
          emptyResult.weeklyDigests.sent += 1;
        } catch (finalizeErr) {
          console.error(
            '[ar-automation] weekly digest post-send finalize failed:',
            sanitizeErrorForLog(finalizeErr)
          );
          let notifOk = false;
          try {
            await db
              .update(schema.notifications)
              .set({ status: 'sent', sentAt: now, lastError: null })
              .where(eq(schema.notifications.id, notif.id));
            notifOk = true;
          } catch {}
          await incrementUsageEmailsSent(db, lockedOrg.id, month, now).catch(() => {});
          if (notifOk) {
            emptyResult.weeklyDigests.sent += 1;
          } else {
            emptyResult.weeklyDigests.failed += 1;
          }
        }
      }
    } catch (digestLoopErr) {
      console.error(
        '[ar-automation] weekly digest dispatch failed:',
        sanitizeErrorForLog(digestLoopErr)
      );
    }
  }

  // =========================================================================
  // PART E — Optional Automatic Late Fees (new invoices with snapshotted rule)
  // =========================================================================
  emptyResult.lateFees = {
    evaluated: 0,
    applied: 0,
    skippedDuplicate: 0,
    suppressed: 0,
    failed: 0,
  };
  try {
    const lateFeeCandidates = await db
      .select({
        invoice: schema.invoices,
        org: schema.organization,
      })
      .from(schema.invoices)
      .innerJoin(
        schema.organization,
        eq(schema.invoices.organizationId, schema.organization.id)
      )
      .where(
        and(
          isNull(schema.invoices.voidedAt),
          inArray(schema.invoices.status, ['Sent', 'Viewed', 'Overdue']),
          gt(schema.invoices.balanceDueMu, 0),
          isNotNull(schema.invoices.dueDate),
          lte(schema.invoices.dueDate, todayIso),
          sql`${schema.invoices.issuerSnapshot} -> 'lateFeeRule' ->> 'enabled' = 'true'`,
          sql`${schema.invoices.issuerSnapshot} ->> 'lateFeeAppliedAt' IS NULL`,
          sql`${schema.invoices.issuerSnapshot} ->> 'lateFeeWaivedAt' IS NULL`
        )
      )
      .orderBy(asc(schema.invoices.dueDate))
      .limit(100);

    for (const row of lateFeeCandidates) {
      const inv = row.invoice;
      const org = row.org;
      emptyResult.lateFees.evaluated += 1;

      if (!getEntitlements(getEffectivePlan(org, now)).autoLateFees) {
        emptyResult.lateFees.suppressed += 1;
        continue;
      }

      const rule = inv.issuerSnapshot?.lateFeeRule;
      if (!rule || rule.enabled !== true || !inv.dueDate) {
        emptyResult.lateFees.suppressed += 1;
        continue;
      }
      const eligibleIso = addDaysIso(inv.dueDate, Math.max(1, Math.min(90, rule.graceDays || 7)));
      if (eligibleIso > todayIso) {
        emptyResult.lateFees.suppressed += 1;
        continue;
      }
      if (isReminderSnoozed(inv.reminderSnoozedUntil, todayIso)) {
        emptyResult.lateFees.suppressed += 1;
        continue;
      }

      const claim = await claimWebhookEvent(
        {
          provider: 'ar_cron',
          providerEventId: `late_fee:${inv.id}`,
          eventType: 'invoice.late_fee',
          organizationId: org.id,
          now,
        },
        db
      );
      if (!claim.claimed) {
        emptyResult.lateFees.skippedDuplicate += 1;
        continue;
      }

      try {
        const applied = await applyLateFeeToInvoice(db, org.id, inv.id, now);
        if (applied.applied) {
          emptyResult.lateFees.applied += 1;
        } else {
          // Release claim on transient suppression (e.g. snooze/dispute) so later un-snooze can still evaluate cleanly.
          if (applied.reason !== 'already_applied' && applied.reason !== 'already_waived') {
            await db
              .delete(schema.webhookEvents)
              .where(eq(schema.webhookEvents.id, claim.event.id))
              .catch(() => {});
          }
          emptyResult.lateFees.suppressed += 1;
        }
      } catch (feeErr) {
        await db
          .delete(schema.webhookEvents)
          .where(eq(schema.webhookEvents.id, claim.event.id))
          .catch(() => {});
        console.error(
          '[ar-automation] late fee apply failed:',
          sanitizeErrorForLog(feeErr)
        );
        emptyResult.lateFees.failed += 1;
      }
    }
  } catch (lateFeeLoopErr) {
    console.error(
      '[ar-automation] late fee sweep failed:',
      sanitizeErrorForLog(lateFeeLoopErr)
    );
  }

  return emptyResult;
  } finally {
    await db
      .delete(schema.webhookEvents)
      .where(
        and(
          eq(schema.webhookEvents.id, lease.event.id),
          eq(schema.webhookEvents.status, 'received'),
          eq(schema.webhookEvents.receivedAt, lease.event.receivedAt)
        )
      )
      .catch((leaseErr) => {
        console.error(
          '[ar-automation] failed to release lease row:',
          sanitizeErrorForLog(leaseErr)
        );
      });
  }
}
