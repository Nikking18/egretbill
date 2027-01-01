import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { getEffectivePlan, getEntitlements, type Plan } from '../entitlements';
import { getTaxYearBounds, type TaxYearRegime } from '../taxYear';
import type { BusinessProfile } from '../types';
import { ensureDbReady, type DbOrTx } from './db';
import * as schema from './db/schema';
import { ApiError } from './http';
import { fromMinorUnits } from './money';

function safeAddMu(current: number, delta: number): number {
  const sum = BigInt(Math.round(current || 0)) + BigInt(Math.round(delta || 0));
  if (sum <= 0n) return 0;
  if (sum >= BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(sum);
}

function safeFromMinorUnits(minor: number, currencyCode: string): number {
  if (!Number.isFinite(minor)) return 0;
  if (minor >= Number.MAX_SAFE_INTEGER) {
    return fromMinorUnits(Number.MAX_SAFE_INTEGER, currencyCode);
  }
  if (minor <= Number.MIN_SAFE_INTEGER) {
    return fromMinorUnits(Number.MIN_SAFE_INTEGER, currencyCode);
  }
  const rounded = Math.round(minor);
  return fromMinorUnits(
    Number.isSafeInteger(rounded) ? rounded : Number.MAX_SAFE_INTEGER,
    currencyCode
  );
}
import {
  formatPaymentMethodLabel,
  serializeCreditNote,
  serializePayment,
} from './payments';
import { sanitizeSafeUrl } from './schemas';
import {
  resolveCurrencySymbol,
  serializeClient,
  serializeProfile,
} from './serializers';
import { loadOrgLogoDataUri } from './logo';

export interface TaxYearRangeFilter {
  taxYear: number;
  regime: TaxYearRegime;
  startIso: string;
  endIso: string;
}

export interface CurrencyStatementTotals {
  currencyCode: string;
  invoiceCount: number;
  invoicedMu: number;
  paymentsMu: number;
  creditsMu: number;
  paidMu: number;
  balanceDueMu: number;
  invoiced: number;
  payments: number;
  credits: number;
  paid: number;
  balanceDue: number;
}

export interface OpenCurrencyBalance {
  currencyCode: string;
  currencySymbol: string;
  invoiceCount: number;
  invoicedMu: number;
  paidMu: number;
  balanceDueMu: number;
  invoiced: number;
  paid: number;
  balanceDue: number;
}

export interface StatementInvoiceItem {
  id: string;
  invoiceNumber: string;
  publicToken: string;
  documentType: string;
  status: string;
  issueDate: string;
  dueDate: string | null;
  currencyCode: string;
  currencySymbol: string;
  grandTotalMu: number;
  amountPaidMu: number;
  balanceDueMu: number;
  grandTotal: number;
  amountPaid: number;
  balanceDue: number;
  paymentLink: string;
  sentAt: string | null;
  voidedAt: string | null;
  hasLateFee?: boolean;
  lateFeeAmount?: number;
}

export interface PublicPaidReceiptPayment {
  id: string;
  amount: number;
  currencyCode: string;
  method: string;
  methodLabel: string;
  reference: string;
  paidAt: string;
}

export interface StatementPaidItem {
  id: string;
  invoiceNumber: string;
  publicToken: string;
  documentType: string;
  status: string;
  issueDate: string;
  currencyCode: string;
  currencySymbol: string;
  grandTotalMu: number;
  amountPaidMu: number;
  grandTotal: number;
  amountPaid: number;
  paidAt: string | null;
  sentAt?: string | null;
  payments: PublicPaidReceiptPayment[];
}

export interface StatementEstimateItem {
  id: string;
  invoiceNumber: string;
  publicToken: string;
  documentType: 'quote' | 'estimate';
  status: string;
  issueDate: string;
  dueDate: string | null;
  currencyCode: string;
  currencySymbol: string;
  grandTotalMu: number;
  grandTotal: number;
  estimateApprovedAt: string | null;
  estimateApprovedBy: string | null;
  sentAt?: string | null;
}

export function resolveTaxYearRange(
  taxYearRaw: string | number | null | undefined,
  regimeRaw: string | null | undefined
): TaxYearRangeFilter | null {
  if (taxYearRaw === null || taxYearRaw === undefined || taxYearRaw === '') {
    return null;
  }
  const year = Number(taxYearRaw);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new ApiError(
      400,
      'validation_error',
      'taxYear must be a valid 4-digit year (2000–2100).'
    );
  }
  const regime = (regimeRaw || 'calendar').trim().toLowerCase();
  if (regime !== 'calendar' && regime !== 'uk' && regime !== 'au' && regime !== 'nz') {
    throw new ApiError(400, 'validation_error', 'regime must be calendar, uk, au, or nz.');
  }
  const bounds = getTaxYearBounds(year, regime);
  return {
    taxYear: year,
    regime,
    startIso: bounds.startDate,
    endIso: bounds.endDate,
  };
}

type StatementInvoiceRow = Pick<
  typeof schema.invoices.$inferSelect,
  | 'id'
  | 'invoiceNumber'
  | 'publicToken'
  | 'status'
  | 'issueDate'
  | 'dueDate'
  | 'currencyCode'
  | 'currencySymbol'
  | 'grandTotalMu'
  | 'amountPaidMu'
  | 'balanceDueMu'
  | 'paymentLink'
  | 'sentAt'
  | 'voidedAt'
  | 'issuerSnapshot'
  | 'estimateApprovedAt'
  | 'estimateApprovedBy'
>;

function isIssuedOpenInvoice(inv: StatementInvoiceRow): boolean {
  if (
    inv.voidedAt ||
    inv.status === 'Cancelled' ||
    inv.status === 'Paid' ||
    inv.status === 'Draft'
  ) {
    return false;
  }
  const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
  if (docType === 'quote' || docType === 'estimate') {
    return false;
  }
  if (inv.balanceDueMu <= 0) {
    return false;
  }
  // Publicly visible open & partial invoices must have been issued/sent (never unsent Drafts)
  return (
    inv.sentAt !== null ||
    inv.status === 'Sent' ||
    inv.status === 'Viewed' ||
    inv.status === 'Overdue'
  );
}

function isPublicPaidOrReceipt(inv: StatementInvoiceRow): boolean {
  if (inv.voidedAt || inv.status === 'Cancelled' || inv.status === 'Draft') {
    return false;
  }
  const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
  if (docType === 'quote' || docType === 'estimate') {
    return false;
  }
  if (inv.status === 'Paid') return true;
  if (docType === 'receipt' && (inv.sentAt !== null || inv.status === 'Sent' || inv.status === 'Viewed')) {
    return true;
  }
  return false;
}

function isPublicIssuedEstimate(inv: StatementInvoiceRow): boolean {
  if (inv.voidedAt || inv.status === 'Cancelled' || inv.status === 'Draft') {
    return false;
  }
  const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
  if (docType !== 'quote' && docType !== 'estimate') {
    return false;
  }
  // Strictly exclude unsent Draft quotes/estimates
  return (
    inv.sentAt !== null ||
    inv.status === 'Sent' ||
    inv.status === 'Viewed' ||
    inv.status === 'Paid' ||
    inv.estimateApprovedAt !== null
  );
}

export async function buildClientStatementData(
  db: DbOrTx,
  organizationId: string,
  clientId: string,
  opts?: {
    taxYear?: string | number | null;
    regime?: string | null;
  }
) {
  const [clientRow] = await db
    .select()
    .from(schema.clients)
    .where(
      and(
        eq(schema.clients.organizationId, organizationId),
        eq(schema.clients.id, clientId)
      )
    )
    .limit(1);

  if (!clientRow) return null;

  const range = resolveTaxYearRange(opts?.taxYear, opts?.regime);

  const allClientInvRows = await db
    .select({
      id: schema.invoices.id,
      invoiceNumber: schema.invoices.invoiceNumber,
      publicToken: schema.invoices.publicToken,
      status: schema.invoices.status,
      issueDate: schema.invoices.issueDate,
      dueDate: schema.invoices.dueDate,
      currencyCode: schema.invoices.currencyCode,
      currencySymbol: schema.invoices.currencySymbol,
      grandTotalMu: schema.invoices.grandTotalMu,
      amountPaidMu: schema.invoices.amountPaidMu,
      balanceDueMu: schema.invoices.balanceDueMu,
      paymentLink: schema.invoices.paymentLink,
      sentAt: schema.invoices.sentAt,
      voidedAt: schema.invoices.voidedAt,
      issuerSnapshot: schema.invoices.issuerSnapshot,
      estimateApprovedAt: schema.invoices.estimateApprovedAt,
      estimateApprovedBy: schema.invoices.estimateApprovedBy,
    })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, organizationId),
        eq(schema.invoices.clientId, clientId)
      )
    )
    .orderBy(asc(schema.invoices.issueDate), asc(schema.invoices.createdAt))
    .limit(5_000);

  const invRows = range
    ? allClientInvRows.filter(
        (i) => i.issueDate >= range.startIso && i.issueDate <= range.endIso
      )
    : allClientInvRows;

  const priorOpenInvRows = range
    ? allClientInvRows.filter(
        (i) => i.issueDate < range.startIso && isIssuedOpenInvoice(i)
      )
    : [];

  const allClientInvIds = allClientInvRows.map((i) => i.id);
  const invoiceIds = invRows.map((i) => i.id);
  const allPaymentRows =
    allClientInvIds.length > 0
      ? await db
          .select()
          .from(schema.payments)
          .where(
            and(
              eq(schema.payments.organizationId, organizationId),
              inArray(schema.payments.invoiceId, allClientInvIds)
            )
          )
          .orderBy(asc(schema.payments.paidAt))
          .limit(5_000)
      : [];

  const rangeStartDate = range ? new Date(`${range.startIso}T00:00:00.000Z`) : null;
  const rangeEndDate = range ? new Date(`${range.endIso}T23:59:59.999Z`) : null;
  const paymentRows =
    rangeStartDate && rangeEndDate
      ? allPaymentRows.filter(
          (p) => p.paidAt >= rangeStartDate && p.paidAt <= rangeEndDate
        )
      : allPaymentRows;

  const creditConditions =
    allClientInvIds.length > 0
      ? or(
          eq(schema.creditNotes.clientId, clientId),
          inArray(schema.creditNotes.invoiceId, allClientInvIds)
        )
      : eq(schema.creditNotes.clientId, clientId);

  const creditRows = await db
    .select()
    .from(schema.creditNotes)
    .where(
      and(
        eq(schema.creditNotes.organizationId, organizationId),
        creditConditions
      )
    )
    .orderBy(asc(schema.creditNotes.createdAt))
    .limit(5_000);

  const allBillableInvIds = new Set<string>();
  for (const inv of allClientInvRows) {
    if (inv.voidedAt || inv.status === 'Cancelled') continue;
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    if (docType === 'quote' || docType === 'estimate') continue;
    allBillableInvIds.add(inv.id);
  }

  const scopedCredits = range
    ? creditRows.filter((c) => {
        if (c.invoiceId && !allBillableInvIds.has(c.invoiceId)) return false;
        if (c.invoiceId && invoiceIds.includes(c.invoiceId)) return true;
        const iso = (c.appliedAt ?? c.createdAt).toISOString().slice(0, 10);
        return iso >= range.startIso && iso <= range.endIso;
      })
    : creditRows.filter(
        (c) => !c.invoiceId || allBillableInvIds.has(c.invoiceId)
      );

  const totalsMap = new Map<string, CurrencyStatementTotals>();
  const ensureCurrency = (codeRaw: string): CurrencyStatementTotals => {
    const code = codeRaw.trim().toUpperCase() || 'USD';
    let entry = totalsMap.get(code);
    if (!entry) {
      entry = {
        currencyCode: code,
        invoiceCount: 0,
        invoicedMu: 0,
        paymentsMu: 0,
        creditsMu: 0,
        paidMu: 0,
        balanceDueMu: 0,
        invoiced: 0,
        payments: 0,
        credits: 0,
        paid: 0,
        balanceDue: 0,
      };
      totalsMap.set(code, entry);
    }
    return entry;
  };

  const billableInvIds = new Set<string>();
  const openInvoices: StatementInvoiceItem[] = [];
  const paidInvoices: StatementPaidItem[] = [];
  const estimates: StatementEstimateItem[] = [];
  const openBalanceMap = new Map<string, OpenCurrencyBalance>();

  const publicPaymentsByInv = new Map<string, PublicPaidReceiptPayment[]>();
  for (const p of allPaymentRows) {
    if (!p.invoiceId || p.direction !== 'inbound' || p.status !== 'succeeded') continue;
    const netMu = Math.max(0, p.amountMu - p.refundedMu);
    if (netMu <= 0) continue;
    const cc = p.currencyCode.trim().toUpperCase() || 'USD';
    const arr = publicPaymentsByInv.get(p.invoiceId) ?? [];
    arr.push({
      id: p.id,
      amount: fromMinorUnits(netMu, cc),
      currencyCode: cc,
      method: p.method,
      methodLabel: formatPaymentMethodLabel(p.method),
      reference: p.reference || '',
      paidAt: p.paidAt.toISOString(),
    });
    publicPaymentsByInv.set(p.invoiceId, arr);
  }

  const appendOpenInvoice = (inv: StatementInvoiceRow) => {
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    const cc = inv.currencyCode.trim().toUpperCase() || 'USD';
    const sym = resolveCurrencySymbol(cc, inv.currencySymbol);
    const safeLink =
      sanitizeSafeUrl(inv.paymentLink, ['https:', 'http:', 'upi:'], {
        rejectPrivateHosts: true,
      }) || '';
    const hasLateFee = Boolean(
      inv.issuerSnapshot?.lateFeeAppliedAt && !inv.issuerSnapshot?.lateFeeWaivedAt
    );
    const lateFeeAmount =
      hasLateFee &&
      typeof inv.issuerSnapshot?.lateFeeAmountMu === 'number' &&
      inv.issuerSnapshot.lateFeeAmountMu > 0
        ? fromMinorUnits(inv.issuerSnapshot.lateFeeAmountMu, cc)
        : undefined;
    openInvoices.push({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      publicToken: inv.publicToken,
      documentType: docType,
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      currencyCode: cc,
      currencySymbol: sym,
      grandTotalMu: inv.grandTotalMu,
      amountPaidMu: inv.amountPaidMu,
      balanceDueMu: inv.balanceDueMu,
      grandTotal: fromMinorUnits(inv.grandTotalMu, cc),
      amountPaid: fromMinorUnits(inv.amountPaidMu, cc),
      balanceDue: fromMinorUnits(inv.balanceDueMu, cc),
      paymentLink: safeLink,
      sentAt: inv.sentAt ? inv.sentAt.toISOString() : null,
      voidedAt: null,
      ...(hasLateFee ? { hasLateFee: true } : {}),
      ...(lateFeeAmount !== undefined ? { lateFeeAmount } : {}),
    });

    let openBucket = openBalanceMap.get(cc);
    if (!openBucket) {
      openBucket = {
        currencyCode: cc,
        currencySymbol: sym,
        invoiceCount: 0,
        invoicedMu: 0,
        paidMu: 0,
        balanceDueMu: 0,
        invoiced: 0,
        paid: 0,
        balanceDue: 0,
      };
      openBalanceMap.set(cc, openBucket);
    }
    openBucket.invoiceCount += 1;
    openBucket.invoicedMu = safeAddMu(openBucket.invoicedMu, inv.grandTotalMu);
    openBucket.paidMu = safeAddMu(openBucket.paidMu, inv.amountPaidMu);
    openBucket.balanceDueMu = safeAddMu(openBucket.balanceDueMu, inv.balanceDueMu);
  };

  for (const priorOpen of priorOpenInvRows) {
    appendOpenInvoice(priorOpen);
  }

  for (const inv of invRows) {
    if (inv.voidedAt || inv.status === 'Cancelled') continue;
    const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
    const cc = inv.currencyCode.trim().toUpperCase() || 'USD';
    const sym = resolveCurrencySymbol(cc, inv.currencySymbol);

    if (docType === 'quote' || docType === 'estimate') {
      if (isPublicIssuedEstimate(inv)) {
        estimates.push({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          publicToken: inv.publicToken,
          documentType: docType,
          status: inv.status,
          issueDate: inv.issueDate,
          dueDate: inv.dueDate,
          currencyCode: cc,
          currencySymbol: sym,
          grandTotalMu: inv.grandTotalMu,
          grandTotal: fromMinorUnits(inv.grandTotalMu, cc),
          estimateApprovedAt: inv.estimateApprovedAt
            ? inv.estimateApprovedAt.toISOString()
            : null,
          estimateApprovedBy: inv.estimateApprovedBy ?? null,
          sentAt: inv.sentAt ? inv.sentAt.toISOString() : null,
        });
      }
      continue;
    }

    billableInvIds.add(inv.id);
    const t = ensureCurrency(cc);
    t.invoiceCount += 1;
    t.invoicedMu = safeAddMu(t.invoicedMu, inv.grandTotalMu);
    t.paidMu = safeAddMu(t.paidMu, inv.amountPaidMu);
    t.balanceDueMu = safeAddMu(t.balanceDueMu, inv.balanceDueMu);

    if (isPublicPaidOrReceipt(inv)) {
      const invPayments = publicPaymentsByInv.get(inv.id) ?? [];
      const latestPaidAt =
        invPayments.length > 0
          ? invPayments[invPayments.length - 1].paidAt
          : inv.sentAt
            ? inv.sentAt.toISOString()
            : inv.issueDate;
      paidInvoices.push({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        publicToken: inv.publicToken,
        documentType: docType,
        status: inv.status,
        issueDate: inv.issueDate,
        currencyCode: cc,
        currencySymbol: sym,
        grandTotalMu: inv.grandTotalMu,
        amountPaidMu: inv.amountPaidMu,
        grandTotal: fromMinorUnits(inv.grandTotalMu, cc),
        amountPaid: fromMinorUnits(inv.amountPaidMu, cc),
        paidAt: latestPaidAt,
        sentAt: inv.sentAt ? inv.sentAt.toISOString() : null,
        payments: invPayments,
      });
    }

    if (isIssuedOpenInvoice(inv)) {
      appendOpenInvoice(inv);
    }
  }

  for (const p of paymentRows) {
    if (p.direction !== 'inbound' || p.status !== 'succeeded') continue;
    if (p.invoiceId && !allBillableInvIds.has(p.invoiceId)) continue;
    const t = ensureCurrency(p.currencyCode);
    t.paymentsMu = safeAddMu(t.paymentsMu, Math.max(0, p.amountMu - p.refundedMu));
  }

  for (const cn of scopedCredits) {
    if (cn.status !== 'applied') continue;
    if (cn.invoiceId && !allBillableInvIds.has(cn.invoiceId)) {
      continue;
    }
    const t = ensureCurrency(cn.currencyCode);
    t.creditsMu = safeAddMu(t.creditsMu, cn.amountMu);
  }

  const totalsByCurrency: Record<string, CurrencyStatementTotals> = {};
  for (const [code, t] of totalsMap) {
    totalsByCurrency[code] = {
      ...t,
      invoiced: safeFromMinorUnits(t.invoicedMu, code),
      payments: safeFromMinorUnits(t.paymentsMu, code),
      credits: safeFromMinorUnits(t.creditsMu, code),
      paid: safeFromMinorUnits(t.paidMu, code),
      balanceDue: safeFromMinorUnits(t.balanceDueMu, code),
    };
  }

  const openBalanceByCurrency: Record<string, OpenCurrencyBalance> = {};
  for (const [code, b] of openBalanceMap) {
    openBalanceByCurrency[code] = {
      ...b,
      invoiced: safeFromMinorUnits(b.invoicedMu, code),
      paid: safeFromMinorUnits(b.paidMu, code),
      balanceDue: safeFromMinorUnits(b.balanceDueMu, code),
    };
  }

  const invoices = invRows.map((inv) => {
    const cc = inv.currencyCode.trim() || 'USD';
    return {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber,
      documentType: inv.issuerSnapshot?.documentType ?? 'invoice',
      status: inv.status,
      issueDate: inv.issueDate,
      dueDate: inv.dueDate,
      currencyCode: cc,
      grandTotalMu: inv.grandTotalMu,
      amountPaidMu: inv.amountPaidMu,
      balanceDueMu: inv.balanceDueMu,
      grandTotal: fromMinorUnits(inv.grandTotalMu, cc),
      amountPaid: fromMinorUnits(inv.amountPaidMu, cc),
      balanceDue: fromMinorUnits(inv.balanceDueMu, cc),
      voidedAt: inv.voidedAt ? inv.voidedAt.toISOString() : null,
    };
  });

  return {
    clientRow,
    client: serializeClient(clientRow),
    filter: range,
    invoices,
    openInvoices,
    paidInvoices,
    estimates,
    openBalanceByCurrency,
    payments: paymentRows.map(serializePayment),
    credits: scopedCredits.map(serializeCreditNote),
    totalsByCurrency,
  };
}

export interface PublicStatementClient {
  id: string;
  name: string;
  company: string;
  email: string;
  phone: string;
  taxId: string;
  address: string;
}

export interface PublicStatementBundle {
  token: string;
  client: PublicStatementClient;
  profile: BusinessProfile;
  organizationId: string;
  organizationName: string;
  effectivePlan: Plan;
  watermark: boolean;
  allowLogoOnExport: boolean;
  logoBase64: string;
  openInvoices: StatementInvoiceItem[];
  paidInvoices: StatementPaidItem[];
  availablePaidYears: number[];
  totalPaidCount: number;
  estimates: StatementEstimateItem[];
  openBalanceByCurrency: Record<string, OpenCurrencyBalance>;
  stripeConnectChargesEnabled: boolean;
  /** Internal server-only identifier for checkout session creation; do not pass to client components. */
  stripeConnectAccountId: string | null;
  onlinePayEnabled: boolean;
  statementPaymentLink: string;
  statementPaymentInstructions: string;
}

export async function loadPublicStatementByToken(
  token: string,
  opts?: { paidYear?: number }
): Promise<PublicStatementBundle | null> {
  if (!token || token.length < 16 || token.length > 120) return null;
  const db = await ensureDbReady();

  const [row] = await db
    .select({
      client: schema.clients,
      org: schema.organization,
    })
    .from(schema.clients)
    .innerJoin(
      schema.organization,
      eq(schema.clients.organizationId, schema.organization.id)
    )
    .where(eq(schema.clients.statementToken, token))
    .limit(1);

  if (!row) return null;

  const [profileRow, statementData] = await Promise.all([
    db
      .select()
      .from(schema.businessProfiles)
      .where(
        and(
          eq(schema.businessProfiles.organizationId, row.org.id),
          eq(schema.businessProfiles.isDefault, true)
        )
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    buildClientStatementData(db, row.org.id, row.client.id),
  ]);

  if (!statementData) return null;

  const effectivePlan = getEffectivePlan(row.org);
  const entitlements = getEntitlements(effectivePlan);
  const profile = serializeProfile(profileRow);

  const logoBase64 = entitlements.logoOnExport
    ? await loadOrgLogoDataUri(profileRow?.logoStorageKey)
    : '';

  const statementPaymentLink = entitlements.clientHub
    ? sanitizeSafeUrl(profileRow?.defaultPaymentLink, ['https:', 'http:', 'upi:'], {
        rejectPrivateHosts: true,
      }) || ''
    : '';
  const rawPaymentInstructions = entitlements.clientHub
    ? (profileRow?.defaultPaymentInstructions || '')
        .replace(/\r\n/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
        .trim()
        .slice(0, 3000)
    : '';

  profile.logoUrl = null;
  profile.logoBase64 = logoBase64;
  profile.defaultNotes = '';
  profile.defaultTerms = '';
  profile.defaultPaymentLink = '';
  delete profile.defaultPaymentInstructions;
  profile.emailVerified = undefined;

  const isFreePlan = effectivePlan === 'free';
  const keepForFreeDowngrade = (item: { sentAt?: string | null; status: string }) =>
    item.status !== 'Draft' && item.sentAt != null;

  const openInvoices = isFreePlan
    ? statementData.openInvoices.filter(keepForFreeDowngrade)
    : statementData.openInvoices;
  const allPaidInvoices = isFreePlan
    ? statementData.paidInvoices.filter(keepForFreeDowngrade)
    : statementData.paidInvoices;
  const estimates = isFreePlan
    ? statementData.estimates.filter(keepForFreeDowngrade)
    : statementData.estimates;

  if (
    isFreePlan &&
    openInvoices.length === 0 &&
    allPaidInvoices.length === 0 &&
    estimates.length === 0
  ) {
    return null;
  }

  const yearSet = new Set<number>();
  for (const item of allPaidInvoices) {
    const rawDate = item.paidAt || item.issueDate;
    const match = /^(\d{4})/.exec(rawDate || '');
    if (match) {
      const y = Number(match[1]);
      if (y >= 2000 && y <= 2100) yearSet.add(y);
    }
  }
  const availablePaidYears = Array.from(yearSet).sort((a, b) => b - a);
  const totalPaidCount = allPaidInvoices.length;
  const paidYearFilter =
    typeof opts?.paidYear === 'number' &&
    Number.isInteger(opts.paidYear) &&
    opts.paidYear >= 2000 &&
    opts.paidYear <= 2100
      ? opts.paidYear
      : undefined;
  const paidInvoices = paidYearFilter
    ? allPaidInvoices.filter((item) => {
        const rawDate = item.paidAt || item.issueDate;
        return typeof rawDate === 'string' && rawDate.startsWith(`${paidYearFilter}-`);
      })
    : allPaidInvoices;

  const openBalanceByCurrency: Record<string, OpenCurrencyBalance> = {};
  if (isFreePlan) {
    for (const inv of openInvoices) {
      const code = inv.currencyCode;
      let bucket = openBalanceByCurrency[code];
      if (!bucket) {
        bucket = {
          currencyCode: code,
          currencySymbol: inv.currencySymbol,
          invoiceCount: 0,
          invoicedMu: 0,
          paidMu: 0,
          balanceDueMu: 0,
          invoiced: 0,
          paid: 0,
          balanceDue: 0,
        };
        openBalanceByCurrency[code] = bucket;
      }
      bucket.invoiceCount += 1;
      bucket.invoicedMu = safeAddMu(bucket.invoicedMu, inv.grandTotalMu);
      bucket.paidMu = safeAddMu(bucket.paidMu, inv.amountPaidMu);
      bucket.balanceDueMu = safeAddMu(bucket.balanceDueMu, inv.balanceDueMu);
    }
    for (const [code, bucket] of Object.entries(openBalanceByCurrency)) {
      bucket.invoiced = safeFromMinorUnits(bucket.invoicedMu, code);
      bucket.paid = safeFromMinorUnits(bucket.paidMu, code);
      bucket.balanceDue = safeFromMinorUnits(bucket.balanceDueMu, code);
    }
  } else {
    Object.assign(openBalanceByCurrency, statementData.openBalanceByCurrency);
  }

  const stripeConnectChargesEnabled = Boolean(row.org.stripeConnectChargesEnabled);
  const stripeConnectAccountId = row.org.stripeConnectAccountId?.trim() || null;
  const onlinePayEnabled = false;

  return {
    token,
    client: {
      id: row.client.id,
      name: row.client.name,
      company: row.client.company,
      email: row.client.email,
      phone: row.client.phone,
      taxId: row.client.taxId,
      address: row.client.address,
    },
    profile,
    organizationId: row.org.id,
    organizationName: row.org.name,
    effectivePlan,
    watermark: entitlements.watermark,
    allowLogoOnExport: entitlements.logoOnExport,
    logoBase64,
    openInvoices,
    paidInvoices,
    availablePaidYears,
    totalPaidCount,
    estimates,
    openBalanceByCurrency,
    stripeConnectChargesEnabled,
    stripeConnectAccountId,
    onlinePayEnabled,
    statementPaymentLink,
    statementPaymentInstructions: rawPaymentInstructions,
  };
}
