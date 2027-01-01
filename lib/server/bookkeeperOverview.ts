import { and, asc, eq, gt, gte, inArray, isNull, lte, notInArray, notLike } from 'drizzle-orm';
import { getEffectivePlan } from '../entitlements';
import type { DbOrTx } from './db';
import * as schema from './db/schema';
import { toMinorUnits } from './money';
import { isMemberSeatActive } from './session';
import {
  computeCraGstCliff,
  getIrs1099NecThresholdUsd,
  type TaxSummaryPeriod,
} from './taxSummary';

export type CraGstCliffStatus = 'exceeded' | 'approaching' | 'below' | 'not_applicable';

export interface BookkeeperWorkspaceItem {
  id: string;
  name: string;
  role: string;
  plan: string;
  isActive: boolean;
  openCount: number;
  overdueCount: number;
  openTotalByCurrency: Record<string, number>;
  overdueTotalByCurrency: Record<string, number>;
  pendingDraftsCount: number;
  openRepliesCount: number;
  openDisputesCount: number;
  hasTaxId: boolean;
  hasCurrentYearRevenue: boolean;
  usd1099VendorCount: number;
  craGstStatus: CraGstCliffStatus;
  craSingleQuarterMaxCad: number | null;
  craRollingFourQuartersMaxCad: number | null;
  needsAttention: boolean;
  urgencyScore: number;
}

export interface BookkeeperOverviewResult {
  workspaces: BookkeeperWorkspaceItem[];
  summary: {
    totalWorkspaces: number;
    needsAttentionCount: number;
    totalOverdueCount: number;
    totalPendingDrafts: number;
    totalOpenReplies: number;
    totalOpenDisputes: number;
    taxAlertsCount: number;
    summaryYear?: number;
    overdueByCurrency: Record<string, number>;
    openByCurrency: Record<string, number>;
  };
  generatedAt: string;
}

function addCurrencyMu(target: Record<string, number>, currencyCode: string, deltaMu: number) {
  if (deltaMu <= 0) return;
  const code = currencyCode.trim().toUpperCase() || 'USD';
  target[code] = (target[code] ?? 0) + deltaMu;
}

export async function buildBookkeeperOverview(
  db: DbOrTx,
  params: {
    userId: string;
    activeOrganizationId: string;
    now?: Date;
  }
): Promise<BookkeeperOverviewResult> {
  const now = params.now ?? new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const year = now.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
  const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
  const yearStartIso = `${year}-01-01`;
  const yearEndIso = `${year}-12-31`;
  const craLookbackStartIso = `${year - 1}-04-01`;

  const rawMemberOrgs = await db
    .select({
      memberId: schema.member.id,
      id: schema.organization.id,
      name: schema.organization.name,
      plan: schema.organization.plan,
      subscriptionStatus: schema.organization.subscriptionStatus,
      trialEndsAt: schema.organization.trialEndsAt,
      gracePeriodEndsAt: schema.organization.gracePeriodEndsAt,
      seatsPurchased: schema.organization.seatsPurchased,
      role: schema.member.role,
    })
    .from(schema.member)
    .innerJoin(schema.organization, eq(schema.member.organizationId, schema.organization.id))
    .where(eq(schema.member.userId, params.userId))
    .orderBy(asc(schema.organization.name));

  const activeSeatFlags = await Promise.all(
    rawMemberOrgs.map((org) =>
      isMemberSeatActive(db, org, org.memberId, org.role, now)
    )
  );
  const memberOrgs = rawMemberOrgs.filter((_, idx) => activeSeatFlags[idx]);

  if (memberOrgs.length === 0) {
    return {
      workspaces: [],
      summary: {
        totalWorkspaces: 0,
        needsAttentionCount: 0,
        totalOverdueCount: 0,
        totalPendingDrafts: 0,
        totalOpenReplies: 0,
        totalOpenDisputes: 0,
        taxAlertsCount: 0,
        summaryYear: year,
        overdueByCurrency: {},
        openByCurrency: {},
      },
      generatedAt: now.toISOString(),
    };
  }

  const orgIds = memberOrgs.map((o) => o.id);

  // Batched queries across all member organizations (zero N+1!)
  const [
    openInvoices,
    pendingDrafts,
    openThreads,
    defaultProfiles,
    yearPayments,
    yearContractorExpenses,
    activityInvoices,
  ] =
    await Promise.all([
      db
        .select({
          organizationId: schema.invoices.organizationId,
          status: schema.invoices.status,
          dueDate: schema.invoices.dueDate,
          currencyCode: schema.invoices.currencyCode,
          balanceDueMu: schema.invoices.balanceDueMu,
          issuerSnapshot: schema.invoices.issuerSnapshot,
        })
        .from(schema.invoices)
        .where(
          and(
            inArray(schema.invoices.organizationId, orgIds),
            isNull(schema.invoices.voidedAt),
            notInArray(schema.invoices.status, ['Draft', 'Cancelled', 'Paid']),
            gt(schema.invoices.balanceDueMu, 0)
          )
        ),
      db
        .select({
          organizationId: schema.inboundDrafts.organizationId,
        })
        .from(schema.inboundDrafts)
        .where(
          and(
            inArray(schema.inboundDrafts.organizationId, orgIds),
            eq(schema.inboundDrafts.reviewStatus, 'pending')
          )
        ),
      db
        .select({
          organizationId: schema.arInboxThreads.organizationId,
          status: schema.arInboxThreads.status,
        })
        .from(schema.arInboxThreads)
        .where(
          and(
            inArray(schema.arInboxThreads.organizationId, orgIds),
            inArray(schema.arInboxThreads.status, ['open', 'disputed'])
          )
        ),
      db
        .select({
          organizationId: schema.businessProfiles.organizationId,
          taxId: schema.businessProfiles.taxId,
        })
        .from(schema.businessProfiles)
        .where(
          and(
            inArray(schema.businessProfiles.organizationId, orgIds),
            eq(schema.businessProfiles.isDefault, true)
          )
        ),
      db
        .select({
          id: schema.payments.id,
          organizationId: schema.payments.organizationId,
          direction: schema.payments.direction,
          currencyCode: schema.payments.currencyCode,
          amountMu: schema.payments.amountMu,
          refundedMu: schema.payments.refundedMu,
          reference: schema.payments.reference,
          notes: schema.payments.notes,
        })
        .from(schema.payments)
        .where(
          and(
            inArray(schema.payments.organizationId, orgIds),
            eq(schema.payments.status, 'succeeded'),
            gte(schema.payments.paidAt, yearStart),
            lte(schema.payments.paidAt, yearEnd),
            notLike(schema.payments.idempotencyKey, 'deposit_carryover:%')
          )
        ),
      db
        .select({
          organizationId: schema.expenses.organizationId,
          vendor: schema.expenses.vendor,
          amountMu: schema.expenses.amountMu,
        })
        .from(schema.expenses)
        .where(
          and(
            inArray(schema.expenses.organizationId, orgIds),
            eq(schema.expenses.isContractorPayment, true),
            eq(schema.expenses.currencyCode, 'USD'),
            gte(schema.expenses.expenseDate, yearStartIso),
            lte(schema.expenses.expenseDate, yearEndIso)
          )
        ),
      db
        .select({
          organizationId: schema.invoices.organizationId,
          issueDate: schema.invoices.issueDate,
          currencyCode: schema.invoices.currencyCode,
          issuerSnapshot: schema.invoices.issuerSnapshot,
        })
        .from(schema.invoices)
        .where(
          and(
            inArray(schema.invoices.organizationId, orgIds),
            isNull(schema.invoices.voidedAt),
            notInArray(schema.invoices.status, ['Draft', 'Cancelled']),
            gte(schema.invoices.issueDate, craLookbackStartIso),
            lte(schema.invoices.issueDate, yearEndIso),
            gt(schema.invoices.grandTotalMu, 0)
          )
        ),
    ]);

  interface OrgAgg {
    openCount: number;
    overdueCount: number;
    openTotalByCurrency: Record<string, number>;
    overdueTotalByCurrency: Record<string, number>;
    pendingDraftsCount: number;
    openRepliesCount: number;
    openDisputesCount: number;
    hasTaxId: boolean;
    hasCadActivity: boolean;
    hasCurrentYearRevenue: boolean;
    outboundUsdByVendor: Map<string, number>;
  }

  const aggMap = new Map<string, OrgAgg>();
  for (const org of memberOrgs) {
    aggMap.set(org.id, {
      openCount: 0,
      overdueCount: 0,
      openTotalByCurrency: {},
      overdueTotalByCurrency: {},
      pendingDraftsCount: 0,
      openRepliesCount: 0,
      openDisputesCount: 0,
      hasTaxId: false,
      hasCadActivity: false,
      hasCurrentYearRevenue: false,
      outboundUsdByVendor: new Map(),
    });
  }

  for (const inv of openInvoices) {
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    if (docType === 'quote' || docType === 'estimate' || docType === 'receipt') {
      continue;
    }
    const agg = aggMap.get(inv.organizationId);
    if (!agg) continue;
    const cc = inv.currencyCode.trim().toUpperCase() || 'USD';
    agg.openCount += 1;
    addCurrencyMu(agg.openTotalByCurrency, cc, inv.balanceDueMu);
    if (cc === 'CAD') agg.hasCadActivity = true;
    const isOverdue = inv.status === 'Overdue' || Boolean(inv.dueDate && inv.dueDate < todayIso);
    if (isOverdue) {
      agg.overdueCount += 1;
      addCurrencyMu(agg.overdueTotalByCurrency, cc, inv.balanceDueMu);
    }
  }

  for (const d of pendingDrafts) {
    const agg = aggMap.get(d.organizationId);
    if (agg) agg.pendingDraftsCount += 1;
  }

  for (const t of openThreads) {
    const agg = aggMap.get(t.organizationId);
    if (!agg) continue;
    if (t.status === 'disputed') agg.openDisputesCount += 1;
    else agg.openRepliesCount += 1;
  }

  for (const p of defaultProfiles) {
    const agg = aggMap.get(p.organizationId);
    if (agg && p.taxId?.trim()) agg.hasTaxId = true;
  }

  for (const pay of yearPayments) {
    const agg = aggMap.get(pay.organizationId);
    if (!agg) continue;
    const netMu = Math.max(0, pay.amountMu - pay.refundedMu);
    if (netMu <= 0) continue;
    const cc = pay.currencyCode.trim().toUpperCase() || 'USD';
    if (pay.direction === 'inbound') {
      agg.hasCurrentYearRevenue = true;
      if (cc === 'CAD') agg.hasCadActivity = true;
    } else if (pay.direction === 'outbound' && cc === 'USD') {
      const vendorKey = (pay.reference || pay.notes || pay.id).trim().toLowerCase();
      agg.outboundUsdByVendor.set(vendorKey, (agg.outboundUsdByVendor.get(vendorKey) ?? 0) + netMu);
    }
  }

  for (const exp of yearContractorExpenses) {
    if (exp.amountMu <= 0) continue;
    const agg = aggMap.get(exp.organizationId);
    if (!agg) continue;
    const vendorKey = (exp.vendor || 'unnamed contractor').trim().toLowerCase();
    agg.outboundUsdByVendor.set(
      vendorKey,
      (agg.outboundUsdByVendor.get(vendorKey) ?? 0) + exp.amountMu
    );
  }

  for (const inv of activityInvoices) {
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    if (docType === 'quote' || docType === 'estimate' || docType === 'receipt') {
      continue;
    }
    const agg = aggMap.get(inv.organizationId);
    if (!agg) continue;
    const cc = inv.currencyCode.trim().toUpperCase() || 'USD';
    if (cc === 'CAD') {
      agg.hasCadActivity = true;
    }
    if (inv.issueDate >= yearStartIso) {
      agg.hasCurrentYearRevenue = true;
    }
  }

  const currentYearPeriod: TaxSummaryPeriod = {
    mode: 'tax_year',
    taxYear: year,
    regime: 'calendar',
    startDate: `${year}-01-01`,
    endDate: `${year}-12-31`,
    label: String(year),
  };
  const threshold1099Mu = toMinorUnits(getIrs1099NecThresholdUsd(year), 'USD');

  const workspaces: BookkeeperWorkspaceItem[] = [];
  const summaryOverdueByCurrency: Record<string, number> = {};
  const summaryOpenByCurrency: Record<string, number> = {};
  let needsAttentionCount = 0;
  let totalOverdueCount = 0;
  let totalPendingDrafts = 0;
  let totalOpenReplies = 0;
  let totalOpenDisputes = 0;
  let taxAlertsCount = 0;

  for (const org of memberOrgs) {
    const agg = aggMap.get(org.id)!;
    let craGstStatus: CraGstCliffStatus = 'not_applicable';
    let craSingleQuarterMaxCad: number | null = null;
    let craRollingFourQuartersMaxCad: number | null = null;

    if (agg.hasCadActivity) {
      const cliff = await computeCraGstCliff(db, org.id, currentYearPeriod, false);
      if (cliff) {
        craGstStatus = cliff.status;
        craSingleQuarterMaxCad = cliff.singleQuarterMaxCad;
        craRollingFourQuartersMaxCad = cliff.rollingFourQuartersMaxCad;
      }
    }

    let usd1099VendorCount = 0;
    for (const totalVendorMu of agg.outboundUsdByVendor.values()) {
      if (totalVendorMu >= threshold1099Mu) usd1099VendorCount += 1;
    }

    const hasTaxAlert =
      craGstStatus === 'exceeded' ||
      craGstStatus === 'approaching' ||
      (!agg.hasTaxId && agg.hasCurrentYearRevenue);

    const needsAttention =
      agg.overdueCount > 0 ||
      agg.openDisputesCount > 0 ||
      agg.pendingDraftsCount > 0 ||
      agg.openRepliesCount > 0 ||
      hasTaxAlert;

    const urgencyScore =
      (agg.openDisputesCount > 0 ? 100 : 0) +
      (craGstStatus === 'exceeded' ? 80 : 0) +
      agg.overdueCount * 20 +
      (craGstStatus === 'approaching' ? 30 : 0) +
      agg.pendingDraftsCount * 10 +
      agg.openRepliesCount * 10 +
      (!agg.hasTaxId && agg.hasCurrentYearRevenue ? 5 : 0);

    if (needsAttention) needsAttentionCount += 1;
    totalOverdueCount += agg.overdueCount;
    totalPendingDrafts += agg.pendingDraftsCount;
    totalOpenReplies += agg.openRepliesCount;
    totalOpenDisputes += agg.openDisputesCount;
    if (hasTaxAlert) taxAlertsCount += 1;

    for (const [cc, mu] of Object.entries(agg.overdueTotalByCurrency)) {
      addCurrencyMu(summaryOverdueByCurrency, cc, mu);
    }
    for (const [cc, mu] of Object.entries(agg.openTotalByCurrency)) {
      addCurrencyMu(summaryOpenByCurrency, cc, mu);
    }

    workspaces.push({
      id: org.id,
      name: org.name,
      role: org.role,
      plan: getEffectivePlan(org, now),
      isActive: org.id === params.activeOrganizationId,
      openCount: agg.openCount,
      overdueCount: agg.overdueCount,
      openTotalByCurrency: agg.openTotalByCurrency,
      overdueTotalByCurrency: agg.overdueTotalByCurrency,
      pendingDraftsCount: agg.pendingDraftsCount,
      openRepliesCount: agg.openRepliesCount,
      openDisputesCount: agg.openDisputesCount,
      hasTaxId: agg.hasTaxId,
      hasCurrentYearRevenue: agg.hasCurrentYearRevenue,
      usd1099VendorCount,
      craGstStatus,
      craSingleQuarterMaxCad,
      craRollingFourQuartersMaxCad,
      needsAttention,
      urgencyScore,
    });
  }

  workspaces.sort((a, b) => b.urgencyScore - a.urgencyScore || a.name.localeCompare(b.name));

  return {
    workspaces,
    summary: {
      totalWorkspaces: workspaces.length,
      needsAttentionCount,
      totalOverdueCount,
      totalPendingDrafts,
      totalOpenReplies,
      totalOpenDisputes,
      taxAlertsCount,
      summaryYear: year,
      overdueByCurrency: summaryOverdueByCurrency,
      openByCurrency: summaryOpenByCurrency,
    },
    generatedAt: now.toISOString(),
  };
}
