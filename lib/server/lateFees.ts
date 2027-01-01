import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { formatCurrency } from '../calculations';
import { CURRENCIES } from '../types';
import { writeAuditLog } from './audit';
import type { AppDb } from './db';
import * as schema from './db/schema';
import { ApiError } from './http';
import { currencyMinorDigits, fromMinorUnits } from './money';
import { computeNetPayableMu, scaleRoundedMu, sumInvoiceSettledAmounts } from './payments';

export interface LateFeePolicy {
  enabled: boolean;
  mode: 'flat' | 'percent';
  /** Minor units for 'flat' (e.g. 2500 = $25.00), or basis points 1..2500 for 'percent' (e.g. 200 = 2%). */
  value: number;
  graceDays: number;
  label: string;
  currencyCode?: string;
}

export const DEFAULT_LATE_FEE_POLICY: LateFeePolicy = {
  enabled: false,
  mode: 'percent',
  value: 200,
  graceDays: 7,
  label: 'Late fee',
};

export const MAX_LATE_FEE_BPS = 2500; // 25% hard cap
export const MAX_LATE_FEE_FLAT_MU = 100_000_00; // $100,000 safety ceiling

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const rounded = Math.round(val);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function normalizeCurrencyCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cleaned) ? cleaned : undefined;
}

export function parseLateFeePolicy(metadataText: string | null | undefined): LateFeePolicy {
  if (!metadataText || !metadataText.trim()) {
    return { ...DEFAULT_LATE_FEE_POLICY };
  }
  try {
    const parsed = JSON.parse(metadataText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_LATE_FEE_POLICY };
    }
    const raw = parsed.lateFee;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ...DEFAULT_LATE_FEE_POLICY };
    }
    const obj = raw as Record<string, unknown>;
    const enabled = obj.enabled === true;
    const mode: 'flat' | 'percent' = obj.mode === 'flat' ? 'flat' : 'percent';
    const value =
      mode === 'percent'
        ? clampInt(obj.value, 1, MAX_LATE_FEE_BPS, DEFAULT_LATE_FEE_POLICY.value)
        : clampInt(obj.value, 0, MAX_LATE_FEE_FLAT_MU, 2500);
    const graceDays = clampInt(obj.graceDays, 1, 90, DEFAULT_LATE_FEE_POLICY.graceDays);
    const label =
      typeof obj.label === 'string' && obj.label.trim()
        ? obj.label.trim().slice(0, 80)
        : DEFAULT_LATE_FEE_POLICY.label;
    const currencyCode = normalizeCurrencyCode(obj.currencyCode);

    return {
      enabled,
      mode,
      value,
      graceDays,
      label,
      ...(currencyCode ? { currencyCode } : {}),
    };
  } catch {
    return { ...DEFAULT_LATE_FEE_POLICY };
  }
}

export function mergeLateFeeMetadata(
  existingMetadataText: string | null | undefined,
  nextPolicy: LateFeePolicy
): string {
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
  const mode: 'flat' | 'percent' = nextPolicy.mode === 'flat' ? 'flat' : 'percent';
  const currencyCode = normalizeCurrencyCode(nextPolicy.currencyCode);
  base.lateFee = {
    enabled: Boolean(nextPolicy.enabled),
    mode,
    value:
      mode === 'percent'
        ? clampInt(nextPolicy.value, 1, MAX_LATE_FEE_BPS, DEFAULT_LATE_FEE_POLICY.value)
        : clampInt(nextPolicy.value, 0, MAX_LATE_FEE_FLAT_MU, 0),
    graceDays: clampInt(nextPolicy.graceDays, 1, 90, DEFAULT_LATE_FEE_POLICY.graceDays),
    label: (nextPolicy.label || DEFAULT_LATE_FEE_POLICY.label).trim().slice(0, 80) || 'Late fee',
    ...(currencyCode ? { currencyCode } : {}),
  };
  return JSON.stringify(base);
}

export function computeLateFeeAmountMu(
  rule: Pick<LateFeePolicy, 'mode' | 'value' | 'currencyCode'>,
  balanceDueMu: number,
  invoiceCurrencyCode: string
): number {
  const safeBalance = Math.max(0, Math.round(balanceDueMu || 0));
  if (safeBalance <= 0) return 0;

  const invCur = (invoiceCurrencyCode || 'USD').trim().toUpperCase();
  if (rule.mode === 'percent') {
    const clampedBps = clampInt(rule.value, 0, MAX_LATE_FEE_BPS, 0);
    if (clampedBps <= 0) return 0;
    return scaleRoundedMu(safeBalance, clampedBps, 10_000);
  }

  // Flat fee guards: skip zero-decimal currencies (e.g. JPY) and mismatched currency codes.
  if (currencyMinorDigits(invCur) === 0) return 0;
  const ruleCur = normalizeCurrencyCode(rule.currencyCode);
  if (ruleCur && ruleCur !== invCur) return 0;
  return Math.max(0, Math.round(rule.value || 0));
}

export function formatLateFeeTermsNotice(
  rule: Pick<LateFeePolicy, 'mode' | 'value' | 'graceDays' | 'label' | 'currencyCode'>,
  fallbackCurrencyCode = 'USD'
): string {
  const days = clampInt(rule.graceDays, 1, 90, 7);
  const label = (rule.label || 'Late fee').trim().slice(0, 80);
  if (rule.mode === 'percent') {
    const pct = clampInt(rule.value, 0, MAX_LATE_FEE_BPS, 0) / 100;
    const pctText = Number.isInteger(pct) ? String(pct) : pct.toFixed(2).replace(/\.?0+$/, '');
    return `${label}: ${pctText}% applies to unpaid balances ${days}+ days past due.`;
  }
  const cc = normalizeCurrencyCode(rule.currencyCode) || fallbackCurrencyCode.trim().toUpperCase() || 'USD';
  const sym = CURRENCIES.find((c) => c.code === cc)?.symbol || '$';
  const formatted = formatCurrency(fromMinorUnits(Math.max(0, Math.round(rule.value || 0)), cc), cc, sym);
  return `${label}: ${formatted} applies to unpaid balances ${days}+ days past due.`;
}

function addDaysToIso(isoDate: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  const dt = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const res = new Date(dt + days * 86_400_000);
  const y = res.getUTCFullYear();
  const mo = String(res.getUTCMonth() + 1).padStart(2, '0');
  const d = String(res.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export type LateFeeApplyResult =
  | { applied: true; feeMu: number; lineItemId: string }
  | { applied: false; reason: string };

export async function applyLateFeeToInvoice(
  db: AppDb,
  organizationId: string,
  invoiceId: string,
  now: Date = new Date()
): Promise<LateFeeApplyResult> {
  const todayIso = now.toISOString().slice(0, 10);

  return db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, invoiceId)
        )
      )
      .for('update')
      .limit(1);

    if (!inv) return { applied: false, reason: 'not_found' };
    if (inv.voidedAt || inv.status === 'Cancelled' || inv.status === 'Paid' || inv.status === 'Draft') {
      return { applied: false, reason: 'ineligible_status' };
    }
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    if (docType !== 'invoice') return { applied: false, reason: 'non_invoice_doc' };
    if (inv.balanceDueMu <= 0) return { applied: false, reason: 'zero_balance' };
    if (inv.reminderSnoozedUntil && inv.reminderSnoozedUntil >= todayIso) {
      return { applied: false, reason: 'snoozed' };
    }

    const snap = inv.issuerSnapshot;
    if (!snap) return { applied: false, reason: 'no_snapshot' };
    if (snap.lateFeeOptOut === true) return { applied: false, reason: 'opted_out' };
    if (snap.lateFeeAppliedAt) return { applied: false, reason: 'already_applied' };
    if (snap.lateFeeWaivedAt) return { applied: false, reason: 'already_waived' };

    const rule = snap.lateFeeRule;
    if (!rule || rule.enabled !== true) return { applied: false, reason: 'no_rule' };

    if (!inv.dueDate) return { applied: false, reason: 'no_due_date' };
    const eligibleIso = addDaysToIso(inv.dueDate, clampInt(rule.graceDays, 1, 90, 7));
    if (!eligibleIso || eligibleIso > todayIso) {
      return { applied: false, reason: 'within_grace_period' };
    }

    // Respect any open reply / dispute / active snooze on AR inbox threads for this invoice.
    const threads = await tx
      .select({
        status: schema.arInboxThreads.status,
        autoRemindersPaused: schema.arInboxThreads.autoRemindersPaused,
        snoozedUntil: schema.arInboxThreads.snoozedUntil,
      })
      .from(schema.arInboxThreads)
      .where(
        and(
          eq(schema.arInboxThreads.organizationId, organizationId),
          eq(schema.arInboxThreads.invoiceId, invoiceId),
          or(
            eq(schema.arInboxThreads.autoRemindersPaused, true),
            inArray(schema.arInboxThreads.status, ['disputed', 'snoozed'])
          )
        )
      );

    for (const th of threads) {
      if (th.autoRemindersPaused || th.status === 'disputed') {
        return { applied: false, reason: 'thread_paused' };
      }
      if (th.snoozedUntil && th.snoozedUntil >= todayIso) {
        return { applied: false, reason: 'thread_snoozed' };
      }
    }

    const invCur = inv.currencyCode.trim().toUpperCase() || 'USD';
    const feeMu = computeLateFeeAmountMu(rule, inv.balanceDueMu, invCur);
    if (feeMu <= 0) return { applied: false, reason: 'zero_fee' };
    if (
      inv.subtotalMu > Number.MAX_SAFE_INTEGER - feeMu ||
      inv.grandTotalMu > Number.MAX_SAFE_INTEGER - feeMu ||
      inv.balanceDueMu > Number.MAX_SAFE_INTEGER - feeMu
    ) {
      return { applied: false, reason: 'overflow_safe_integer' };
    }

    const [lastLine] = await tx
      .select({ position: schema.invoiceLineItems.position })
      .from(schema.invoiceLineItems)
      .where(
        and(
          eq(schema.invoiceLineItems.organizationId, organizationId),
          eq(schema.invoiceLineItems.invoiceId, invoiceId)
        )
      )
      .orderBy(desc(schema.invoiceLineItems.position))
      .limit(1);

    const nextPosition = (lastLine?.position ?? -1) + 1;
    const graceDays = clampInt(rule.graceDays, 1, 90, 7);
    const label = (rule.label || 'Late fee').trim().slice(0, 80);

    const [insertedLine] = await tx
      .insert(schema.invoiceLineItems)
      .values({
        organizationId,
        invoiceId,
        position: nextPosition,
        description: `${label} (${graceDays}+ days overdue)`,
        quantityMilli: 1000,
        unitType: 'item',
        unitPriceMu: feeMu,
        discountMu: 0,
        taxable: false,
      })
      .returning();

    const nextSubtotalMu = inv.subtotalMu + feeMu;
    const nextGrandTotalMu = inv.grandTotalMu + feeMu;
    const nextBalanceDueMu = inv.balanceDueMu + feeMu;

    await tx
      .update(schema.invoices)
      .set({
        subtotalMu: nextSubtotalMu,
        grandTotalMu: nextGrandTotalMu,
        balanceDueMu: nextBalanceDueMu,
        cachedPdfStorageKey: null,
        pdfContentHash: null,
        issuerSnapshot: {
          ...snap,
          lateFeeAppliedAt: now.toISOString(),
          lateFeeLineItemId: insertedLine.id,
          lateFeeAmountMu: feeMu,
        },
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, invoiceId)
        )
      );

    await writeAuditLog(
      {
        organizationId,
        actorUserId: null,
        actorType: 'system',
        actorRole: 'ar_cron',
        action: 'invoice.late_fee_applied',
        entityType: 'invoice',
        entityId: invoiceId,
        diff: {
          invoiceNumber: inv.invoiceNumber,
          feeMu,
          currencyCode: invCur,
          lineItemId: insertedLine.id,
          graceDays,
        },
      },
      tx
    );

    return { applied: true, feeMu, lineItemId: insertedLine.id };
  });
}

export type LateFeeWaiveResult =
  | { waived: true; waivedAmountMu: number; invoice: typeof schema.invoices.$inferSelect }
  | { waived: false; reason: string };

export async function waiveLateFeeOnInvoice(
  db: AppDb,
  organizationId: string,
  invoiceId: string,
  actorUserId: string,
  now: Date = new Date(),
  actorRole: string = 'member'
): Promise<LateFeeWaiveResult> {
  return db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, invoiceId)
        )
      )
      .for('update')
      .limit(1);

    if (!inv) return { waived: false, reason: 'not_found' };
    if (inv.voidedAt || inv.status === 'Cancelled') return { waived: false, reason: 'voided' };

    const snap = inv.issuerSnapshot;
    if (!snap?.lateFeeAppliedAt) return { waived: false, reason: 'not_applied' };
    if (snap.lateFeeWaivedAt) return { waived: false, reason: 'already_waived' };

    const feeMu = Math.max(0, Math.round(snap.lateFeeAmountMu ?? 0));

    const nextSubtotalMu = Math.max(0, inv.subtotalMu - feeMu);
    const nextGrandTotalMu = Math.max(0, inv.grandTotalMu - feeMu);
    const nextNetPayableMu = computeNetPayableMu(
      nextGrandTotalMu,
      inv.withholdingRateBps ?? 0,
      0
    );
    const settled = await sumInvoiceSettledAmounts(tx, organizationId, invoiceId);
    const settledMu = Math.max(inv.amountPaidMu, settled.totalSettledMu);
    if (settledMu > nextNetPayableMu) {
      throw new ApiError(
        409,
        'conflict',
        'Cannot waive late fee because recorded payments already exceed the post-waive balance. Record a refund or credit adjustment first.'
      );
    }

    if (snap.lateFeeLineItemId) {
      const deletedLines = await tx
        .delete(schema.invoiceLineItems)
        .where(
          and(
            eq(schema.invoiceLineItems.organizationId, organizationId),
            eq(schema.invoiceLineItems.invoiceId, invoiceId),
            eq(schema.invoiceLineItems.id, snap.lateFeeLineItemId)
          )
        )
        .returning({ id: schema.invoiceLineItems.id });

      if (deletedLines.length === 0) {
        const cleanedSnap = { ...snap };
        delete cleanedSnap.lateFeeAppliedAt;
        delete cleanedSnap.lateFeeLineItemId;
        delete cleanedSnap.lateFeeAmountMu;
        await tx
          .update(schema.invoices)
          .set({
            issuerSnapshot: cleanedSnap,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoices.organizationId, organizationId),
              eq(schema.invoices.id, invoiceId)
            )
          );
        return { waived: false, reason: 'not_applied' };
      }
    }

    const nextBalanceDueMu =
      settledMu > 0 || (inv.withholdingRateBps ?? 0) > 0
        ? Math.max(0, nextNetPayableMu - settledMu)
        : Math.max(0, inv.balanceDueMu - feeMu);
    const nextStatus =
      nextBalanceDueMu === 0 && settledMu > 0 ? 'Paid' : inv.status;

    const [updated] = await tx
      .update(schema.invoices)
      .set({
        subtotalMu: nextSubtotalMu,
        grandTotalMu: nextGrandTotalMu,
        balanceDueMu: nextBalanceDueMu,
        status: nextStatus,
        cachedPdfStorageKey: null,
        pdfContentHash: null,
        issuerSnapshot: {
          ...snap,
          lateFeeWaivedAt: now.toISOString(),
        },
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, invoiceId)
        )
      )
      .returning();

    await writeAuditLog(
      {
        organizationId,
        actorUserId,
        actorType: 'user',
        actorRole,
        action: 'invoice.late_fee_waived',
        entityType: 'invoice',
        entityId: invoiceId,
        diff: {
          invoiceNumber: inv.invoiceNumber,
          waivedAmountMu: feeMu,
          restoredGrandTotalMu: nextGrandTotalMu,
          restoredBalanceDueMu: nextBalanceDueMu,
        },
      },
      tx
    );

    return { waived: true, waivedAmountMu: feeMu, invoice: updated };
  });
}
