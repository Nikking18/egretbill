'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  Archive,
  ArrowRight,
  Calculator,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  Info,
  Loader2,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { hasPermission } from '../lib/roles';
import { useAuthBridge } from './AuthBridgeProvider';
import { formatCurrency, localToday } from '../lib/calculations';
import {
  serializeClientAnnualSummaryToCsv,
  serializeQuarterlyTaxToCsv,
  type CsvExportFormat,
} from '../lib/csvExport';
import { currencyMinorDigits } from '../lib/server/money';
import { CURRENCIES } from '../lib/types';
import {
  TAX_YEAR_REGIMES,
  getTaxYearBounds,
  listTaxYears,
  type TaxYearRegime,
} from '../lib/taxYear';

type FilingProfile = 'us' | 'ca';
type AccountingBasis = 'cash' | 'accrual';

interface TaxRateBreakdownItem {
  key: string;
  label: string;
  invoiceCount: number;
  taxable: number;
  tax: number;
}

interface TaxQuarterBreakdownItem {
  quarter: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  label: string;
  startDate: string;
  endDate: string;
  invoiceCount: number;
  billedNet: number;
  billedGross: number;
  taxCollected: number;
  cashCollected: number;
}

interface ClientAnnualTaxSummaryItem {
  clientKey: string;
  clientId: string | null;
  clientName: string;
  clientCompany: string;
  clientEmail: string;
  clientTaxId: string;
  invoiceCount: number;
  paidCount: number;
  billedNet: number;
  billedGross: number;
  taxCollected: number;
  cashCollected: number;
  meets1099Threshold: boolean;
}

export interface VendorOutboundSummaryItem {
  vendorKey: string;
  vendorName: string;
  paymentCount: number;
  totalPaidMu?: number;
  totalPaid: number;
  meets1099Threshold: boolean;
}

export interface ExportVolumeQuarterItem {
  quarter: 'Q1' | 'Q2' | 'Q3' | 'Q4';
  label: string;
  startDate: string;
  endDate: string;
  invoiceCount: number;
  attachmentBytes: number;
}

export interface ExportVolumeSuggestedPart {
  part: number;
  label: string;
  invoiceCount: number;
  attachmentCount: number;
  receiptCount: number;
  attachmentBytes: number;
  oversizedItemCount: number;
}

export interface ExportVolumeSummary {
  invoicePdfCount: number;
  attachmentBytes: number;
  exceedsLimits: boolean;
  quarters: ExportVolumeQuarterItem[];
  suggestedParts: ExportVolumeSuggestedPart[];
}

export interface TaxExpenseCurrencySummary {
  currencyCode: string;
  count: number;
  total: number;
  deductibleTotal?: number;
  contractorCount?: number;
  contractorTotal?: number;
  tax: number;
  receiptCount: number;
}

interface CurrencyTaxSummary {
  currencyCode: string;
  invoiceCount: number;
  paidCount: number;
  unpaidCount: number;
  grossSales: number;
  netSubtotal: number;
  taxableSales: number;
  exemptSales: number;
  reverseChargeSales: number;
  primaryTaxCollected: number;
  secondaryTaxCollected: number;
  withholdingTaxTotal: number;
  netPayableTotal: number;
  collectedCash: number;
  cashBasisCollected: number;
  cashBasisPaymentCount: number;
  creditsApplied: number;
  rateBreakdown: TaxRateBreakdownItem[];
  quarterlyBreakdown: TaxQuarterBreakdownItem[];
  clientSummaries: ClientAnnualTaxSummaryItem[];
  threshold1099Usd?: number;
  vendorOutbound1099Count?: number;
  vendorOutboundTotal?: number;
  vendorOutboundSummaries?: VendorOutboundSummaryItem[];
}

interface CraGstCliffSummary {
  thresholdCad: number;
  singleQuarterMaxCad: number;
  singleQuarterMaxLabel: string | null;
  singleQuarterPct: number;
  singleQuarterExceeded: boolean;
  rollingFourQuartersMaxCad: number;
  rollingFourQuartersWindowLabel: string | null;
  rollingFourQuartersPct: number;
  rollingFourQuartersExceeded: boolean;
  status: 'exceeded' | 'approaching' | 'below';
}

interface TaxReadinessCheck {
  id: string;
  status: 'pass' | 'warn' | 'info';
  title: string;
  detail: string;
  href?: string;
}

interface TaxSummaryResponse {
  period: {
    mode: string;
    taxYear: number | null;
    regime: TaxYearRegime | null;
    startDate: string | null;
    endDate: string | null;
    label: string;
  };
  byCurrency: Record<string, CurrencyTaxSummary>;
  expensesByCurrency?: Record<string, TaxExpenseCurrencySummary>;
  invoiceCount: number;
  businessProfileSummary?: {
    name: string;
    ownerName: string;
    taxId: string;
    address: string;
    email: string;
  };
  readinessChecks?: TaxReadinessCheck[];
  craGstCliff?: CraGstCliffSummary | null;
  exportVolume?: ExportVolumeSummary;
}

const US_QUARTER_DUE: Record<string, string> = {
  Q1: 'Apr 15 (Form 1040-ES)',
  Q2: 'Jun 15 (Form 1040-ES)',
  Q3: 'Sep 15 (Form 1040-ES)',
  Q4: 'Jan 15 next yr (Form 1040-ES)',
};

const CA_QUARTER_DUE: Record<string, string> = {
  Q1: 'Mar 15 (CRA Instalment)',
  Q2: 'Jun 15 (CRA Instalment)',
  Q3: 'Sep 15 (CRA Instalment)',
  Q4: 'Dec 15 (CRA Instalment)',
};

const CA_GST_SMALL_SUPPLIER_THRESHOLD = 30_000;

function getActiveTaxYearForRegime(regime: TaxYearRegime, now: Date = new Date()): number {
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  if (regime === 'uk') {
    return m > 4 || (m === 4 && d >= 6) ? y : y - 1;
  }
  if (regime === 'au') {
    return m >= 7 ? y : y - 1;
  }
  if (regime === 'nz') {
    return m >= 4 ? y : y - 1;
  }
  return y;
}

function toPeriodFilenameSlug(label: string | null | undefined, fallbackYear: number): string {
  const slug = (label || String(fallbackYear))
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return slug || String(fallbackYear);
}

export function resolveContractorDefaultDate(params: {
  today: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  taxYear: number;
  taxRegime: TaxYearRegime;
}): string {
  const bounds = getTaxYearBounds(params.taxYear, params.taxRegime);
  const periodStart = params.periodStart || bounds.startDate;
  const periodEnd = params.periodEnd || bounds.endDate;
  if (params.today >= periodStart && params.today <= periodEnd) {
    return params.today;
  }
  return periodStart;
}

export function isPlanRequired403Response(
  status: number,
  body: { error?: string; code?: string } | null | undefined
): boolean {
  return (
    status === 403 &&
    (body?.error === 'plan_required' || body?.code === 'plan_required')
  );
}

export function formatExportBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

export function TaxPrepHighVolumeExportSplit({
  exportVolume,
  csvFormat,
  filingProfile,
  zipHref,
}: {
  exportVolume: ExportVolumeSummary | undefined;
  csvFormat: CsvExportFormat;
  filingProfile: FilingProfile;
  zipHref: string;
}) {
  if (!exportVolume?.exceedsLimits) return null;
  return (
    <div
      aria-label="High-Volume Export Split"
      className="mt-4 pt-4 border-t border-[#E7EEE9] rounded-xl bg-[#F5F8F5] border p-4 space-y-3"
    >
      <div>
        <h3 className="text-xs font-bold text-[#0D1912]">
          High-Volume Export Split (Q1–Q4 &amp; Part 1 / Part 2)
        </h3>
        <p className="text-[11px] text-[#4A5D52] mt-0.5">
          This period has {exportVolume.invoicePdfCount} invoice PDFs and{' '}
          {formatExportBytes(exportVolume.attachmentBytes)} of attachments &amp; receipts
          (above the 100 PDF or 25 MB single-ZIP limit). Download by quarter or by part so nothing is skipped:
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#4A5D52]">
            Download by Quarter (Q1–Q4)
          </p>
          <div className="flex flex-wrap gap-2">
            {exportVolume.quarters.map((q) => (
              <a
                key={q.quarter}
                href={`/api/v1/exports/pack?from=${encodeURIComponent(q.startDate)}&to=${encodeURIComponent(q.endDate)}&csvFormat=${csvFormat}&profile=${filingProfile}`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[11px] font-semibold text-[#0D1912]"
              >
                <Archive className="w-3 h-3 text-[#1A6E35]" aria-hidden="true" />
                <span>{q.quarter}</span>
                <span className="font-mono text-[10px] text-[#4A5D52]">
                  ({q.invoiceCount} PDFs · {formatExportBytes(q.attachmentBytes)})
                </span>
              </a>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#4A5D52]">
            Download by Part
          </p>
          <div className="flex flex-wrap gap-2">
            {exportVolume.suggestedParts.map((p) => (
              <a
                key={p.part}
                href={`${zipHref}&part=${p.part}`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[11px] font-semibold text-[#0D1912]"
              >
                <Archive className="w-3 h-3 text-[#112A1F]" aria-hidden="true" />
                <span>{p.label}</span>
                <span className="font-mono text-[10px] text-[#4A5D52]">
                  ({p.invoiceCount} PDFs · {formatExportBytes(p.attachmentBytes)})
                </span>
              </a>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function TaxPrepDeductibleExpensesCard({
  currencyCode,
  expenseSummary,
  recognizedIncome,
  basis,
}: {
  currencyCode: string;
  expenseSummary: TaxExpenseCurrencySummary | undefined;
  recognizedIncome: number;
  basis: AccountingBasis;
}) {
  const loggedExpenses = expenseSummary?.total ?? 0;
  const deductibleExpenses = expenseSummary?.deductibleTotal ?? loggedExpenses;
  const estimatedNet = recognizedIncome - deductibleExpenses;
  const receiptCount = expenseSummary?.receiptCount ?? 0;
  return (
    <section
      aria-label="Deductible Expenses and Net Estimate"
      className="bg-white border border-[#D4DFD7] rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
    >
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 flex-1">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Deductible Expenses ({currencyCode})
          </p>
          <p className="text-lg font-bold font-mono tabular-nums text-[#0D1912] mt-0.5">
            {formatCurrency(deductibleExpenses, currencyCode, currencyCode)}
          </p>
          {deductibleExpenses !== loggedExpenses && (
            <p className="text-[11px] text-[#4A5D52]">
              Gross logged: {formatCurrency(loggedExpenses, currencyCode, currencyCode)}
            </p>
          )}
        </div>
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Estimated Net Income
          </p>
          <p className="text-lg font-bold font-mono tabular-nums text-[#1A6E35] mt-0.5">
            {formatCurrency(estimatedNet, currencyCode, currencyCode)}
          </p>
          <p className="text-[11px] text-[#4A5D52]">
            {basis === 'cash'
              ? 'Cash collected minus expenses'
              : 'Accrual income minus expenses'}
          </p>
        </div>
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Receipts Attached
          </p>
          <p className="text-lg font-bold font-mono tabular-nums text-[#0D1912] mt-0.5">
            {receiptCount}
          </p>
          <p className="text-[11px] text-[#4A5D52]">Bundled with expenses.csv in ZIP</p>
        </div>
      </div>
      <Link
        href="/expenses"
        className="inline-flex items-center justify-center gap-1.5 px-4 h-9 rounded-full bg-[#EFF5F0] hover:bg-[#DCE9DF] border border-[#D4DFD7] text-xs font-semibold text-[#112A1F] whitespace-nowrap shrink-0"
      >
        <span>Open Expenses →</span>
      </Link>
    </section>
  );
}

export function TaxPrepOutboundContractorsCard({
  currencyCode,
  threshold1099Label,
  vendors,
  onOpenQuickLog,
  canLogContractor = true,
}: {
  currencyCode: string;
  threshold1099Label: string;
  vendors: VendorOutboundSummaryItem[];
  onOpenQuickLog: () => void;
  canLogContractor?: boolean;
}) {
  if (vendors.length === 0) return null;
  const isUsd = currencyCode.trim().toUpperCase() === 'USD';
  return (
    <section
      aria-label="Outbound Contractor Payments"
      className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-[#E7EEE9] flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
            Outbound Contractor Payments ({currencyCode})
          </h2>
          <p className="text-xs text-[#4A5D52] mt-0.5">
            {isUsd
              ? `Subcontractors & vendors you paid ${threshold1099Label}+ qualify for a 1099-NEC filing.`
              : `Subcontractors & vendors logged in ${currencyCode}. (IRS 1099-NEC thresholds apply only to USD payouts.)`}
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          {canLogContractor && (
            <button
              type="button"
              onClick={onOpenQuickLog}
              className="inline-flex items-center gap-1 px-3.5 h-8 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Log Contractor Payment</span>
            </button>
          )}
          <Link
            href="/expenses"
            className="text-xs font-semibold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-2 whitespace-nowrap"
          >
            View all in Expenses →
          </Link>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            <tr>
              <th className="py-3 px-4 font-semibold">Contractor / Vendor</th>
              <th className="py-3 px-3 font-semibold text-right">Payments</th>
              <th className="py-3 px-3 font-semibold text-right">Total Paid</th>
              <th className="py-3 px-4 font-semibold text-right">
                {isUsd ? '1099-NEC Status' : 'Tracking'}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#EFF5F0]">
            {vendors.map((v) => (
              <tr key={v.vendorKey} className="hover:bg-[#F5F8F5]">
                <td className="py-3 px-4 font-bold text-[#0D1912]">
                  {v.vendorName}
                </td>
                <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0D1912]">
                  {v.paymentCount}
                </td>
                <td className="py-3 px-3 text-right font-mono font-bold tabular-nums text-[#0D1912] whitespace-nowrap">
                  {formatCurrency(v.totalPaid, currencyCode, currencyCode)}
                </td>
                <td className="py-3 px-4 text-right whitespace-nowrap">
                  {isUsd ? (
                    v.meets1099Threshold ? (
                      <span className="inline-flex px-2 py-0.5 rounded-full bg-[#EBF9E1] border border-[#B7E999] text-[#1A6E35] font-mono text-[10px] font-bold">
                        {threshold1099Label}+ 1099-NEC
                      </span>
                    ) : (
                      <span className="font-mono text-[10px] text-[#4A5D52]">
                        Under {threshold1099Label}
                      </span>
                    )
                  ) : (
                    <span className="font-mono text-[10px] text-[#4A5D52]">
                      Non-USD
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function TaxPrepContractorQuickLogModal({
  open,
  modalRef,
  contractorDate,
  contractorVendor,
  contractorAmount,
  contractorCurrency,
  contractorNotes,
  contractorSaving,
  contractorError,
  contractorPlanRequired,
  onClose,
  onSubmit,
  onChangeDate,
  onChangeVendor,
  onChangeAmount,
  onChangeCurrency,
  onChangeNotes,
}: {
  open: boolean;
  modalRef?: React.RefObject<HTMLDivElement | null>;
  contractorDate: string;
  contractorVendor: string;
  contractorAmount: string;
  contractorCurrency: string;
  contractorNotes: string;
  contractorSaving: boolean;
  contractorError: string | null;
  contractorPlanRequired: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  onChangeDate: (v: string) => void;
  onChangeVendor: (v: string) => void;
  onChangeAmount: (v: string) => void;
  onChangeCurrency: (v: string) => void;
  onChangeNotes: (v: string) => void;
}) {
  if (!open) return null;
  const digits = currencyMinorDigits(contractorCurrency);
  const step = digits === 0 ? '1' : digits === 3 ? '0.001' : '0.01';
  return (
    <div
      ref={modalRef}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#112A1F]/40 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="contractor-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md bg-white border border-[#DCE6DF] rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[90dvh]">
        <div className="px-5 py-4 bg-[#F5F8F5] border-b border-[#DCE6DF] flex items-center justify-between shrink-0">
          <h2 id="contractor-modal-title" className="text-sm font-bold text-[#112A1F]">
            Log Contractor Payment (1099-NEC)
          </h2>
          <button
            type="button"
            aria-label="Close contractor payment modal"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-500 hover:text-[#112A1F] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <form onSubmit={onSubmit} className="p-5 space-y-3.5 text-xs overflow-y-auto">
          <p className="text-[#4A5D52] leading-relaxed">
            Saved to Expenses under <strong className="text-[#0D1912]">Contractors &amp; Freelancers</strong> and immediately added to your 1099-NEC tracker.
          </p>

          {contractorError && (
            <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 space-y-2">
              <p>{contractorError}</p>
              {contractorPlanRequired && (
                <Link
                  href="/pricing?plan=pro"
                  className="inline-flex items-center justify-center px-4 h-8 rounded-full bg-[#112A1F] text-[#9FE870] text-xs font-bold hover:bg-[#1B3E2E]"
                >
                  Upgrade to Pro
                </Link>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="cp-date" className="block font-semibold text-[#0D1912]">
                Payment Date
              </label>
              <input
                id="cp-date"
                type="date"
                required
                value={contractorDate}
                onChange={(e) => onChangeDate(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="cp-vendor" className="block font-semibold text-[#0D1912]">
                Contractor / Vendor
              </label>
              <input
                id="cp-vendor"
                type="text"
                required
                maxLength={160}
                value={contractorVendor}
                onChange={(e) => onChangeVendor(e.target.value)}
                placeholder="Alex Rivera Design LLC"
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="cp-amount" className="block font-semibold text-[#0D1912]">
                Amount Paid
              </label>
              <input
                id="cp-amount"
                type="number"
                step={step}
                min={step}
                required
                value={contractorAmount}
                onChange={(e) => onChangeAmount(e.target.value)}
                placeholder="2500.00"
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="cp-currency" className="block font-semibold text-[#0D1912]">
                Currency
              </label>
              <select
                id="cp-currency"
                value={contractorCurrency}
                onChange={(e) => onChangeCurrency(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-2.5 py-2"
              >
                {CURRENCIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="cp-notes" className="block font-semibold text-[#0D1912]">
              Notes (optional)
            </label>
            <input
              id="cp-notes"
              type="text"
              maxLength={1000}
              value={contractorNotes}
              onChange={(e) => onChangeNotes(e.target.value)}
              placeholder="Project or invoice reference"
              className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
            />
          </div>

          <div className="flex items-center justify-between gap-2 pt-2">
            <Link
              href="/expenses"
              className="text-xs font-semibold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-2"
            >
              View all in Expenses →
            </Link>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 h-9 rounded-full border border-[#D4DFD7] text-[#0D1912] font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={contractorSaving}
                className="inline-flex items-center gap-1.5 px-5 h-9 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] font-bold cursor-pointer disabled:opacity-50"
              >
                {contractorSaving && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>Save Payment</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function triggerCsvDownload(csv: string, filename: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export function TaxPrepClient() {
  const { data: authData, isPending: authPending } = useAuthBridge();
  const now = new Date();
  const currentYear = now.getFullYear();
  const maxSelectableYear = Math.max(now.getFullYear(), now.getUTCFullYear());

  const [filingProfile, setFilingProfile] = useState<FilingProfile>('us');
  const [basis, setBasis] = useState<AccountingBasis>('cash');
  const [taxYear, setTaxYear] = useState<number>(currentYear);
  const [taxRegime, setTaxRegime] = useState<TaxYearRegime>('calendar');
  const [selectedCurrency, setSelectedCurrency] = useState<string>('');
  const [csvFormat, setCsvFormat] = useState<CsvExportFormat>('standard');
  const [setAsidePercent, setSetAsidePercent] = useState<number>(25);
  const [clientSearch, setClientSearch] = useState('');

  const [summary, setSummary] = useState<TaxSummaryResponse | null>(null);
  const [workspaceRole, setWorkspaceRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  // Quick-log Contractor Payment Modal (R2)
  const [contractorModalOpen, setContractorModalOpen] = useState(false);
  const [contractorDate, setContractorDate] = useState(() => localToday());
  const [contractorVendor, setContractorVendor] = useState('');
  const [contractorAmount, setContractorAmount] = useState('');
  const [contractorCurrency, setContractorCurrency] = useState('USD');
  const [contractorNotes, setContractorNotes] = useState('');
  const [contractorSaving, setContractorSaving] = useState(false);
  const [contractorError, setContractorError] = useState<string | null>(null);
  const [contractorPlanRequired, setContractorPlanRequired] = useState(false);
  const contractorModalRef = useRef<HTMLDivElement>(null);
  const closeContractorModal = useCallback(() => setContractorModalOpen(false), []);

  useDialogA11y(contractorModalOpen, closeContractorModal, contractorModalRef);

  useEffect(() => {
    if (!contractorModalOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [contractorModalOpen]);

  const loadSummary = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (authPending) return;
    let active = true;
    (async () => {
      if (!authData?.user) {
        if (!active) return;
        setRequiresAuth(true);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      setRequiresAuth(false);
      try {
        const [res, wsRes] = await Promise.all([
          fetch(
            `/api/v1/reports/tax-summary?taxYear=${taxYear}&regime=${encodeURIComponent(taxRegime)}`,
            { cache: 'no-store' }
          ),
          fetch('/api/v1/workspace', { cache: 'no-store' }).catch(() => null),
        ]);
        if (!active) return;
        if (res.status === 401) {
          setRequiresAuth(true);
          setLoading(false);
          return;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { message?: string };
          throw new Error(body.message || 'Could not load tax summary right now.');
        }
        const json = (await res.json()) as TaxSummaryResponse;
        const wsJson =
          wsRes && wsRes.ok
            ? ((await wsRes.json().catch(() => null)) as { role?: string } | null)
            : null;
        if (!active) return;
        setSummary(json);
        if (typeof wsJson?.role === 'string') {
          setWorkspaceRole(wsJson.role);
        }
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load tax summary.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [authData?.user, authPending, taxRegime, taxYear, refreshTick]);

  const currencyList = useMemo(() => {
    if (!summary?.byCurrency) return [];
    return Object.values(summary.byCurrency).sort((a, b) =>
      a.currencyCode.localeCompare(b.currencyCode)
    );
  }, [summary]);

  const activeCurrency = useMemo(() => {
    if (currencyList.length === 0) return null;
    if (selectedCurrency) {
      const match = currencyList.find((c) => c.currencyCode === selectedCurrency);
      if (match) return match;
    }
    const preferred = filingProfile === 'ca' ? 'CAD' : 'USD';
    return currencyList.find((c) => c.currencyCode === preferred) ?? currencyList[0];
  }, [currencyList, filingProfile, selectedCurrency]);

  const activeCode = activeCurrency?.currencyCode ?? (filingProfile === 'ca' ? 'CAD' : 'USD');
  const isUsdLedger = activeCode.trim().toUpperCase() === 'USD';
  const showUs1099Labels = filingProfile === 'us' && isUsdLedger;
  const canWriteDraft =
    workspaceRole !== null && hasPermission(workspaceRole, 'invoice:write_draft');

  const openContractorModal = useCallback(() => {
    const defaultDate = resolveContractorDefaultDate({
      today: localToday(),
      periodStart: summary?.period?.startDate,
      periodEnd: summary?.period?.endDate,
      taxYear,
      taxRegime,
    });
    setContractorDate(defaultDate);
    setContractorVendor('');
    setContractorAmount('');
    setContractorCurrency(activeCode || 'USD');
    setContractorNotes('');
    setContractorError(null);
    setContractorPlanRequired(false);
    setContractorModalOpen(true);
  }, [activeCode, summary?.period?.startDate, summary?.period?.endDate, taxRegime, taxYear]);

  const handleSaveContractorPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setContractorError(null);
    setContractorPlanRequired(false);
    const amountNum = Number(contractorAmount);
    if (!contractorVendor.trim()) {
      setContractorError('Enter the contractor or vendor name.');
      return;
    }
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setContractorError('Enter a payment amount greater than 0.');
      return;
    }
    setContractorSaving(true);
    try {
      const res = await fetch('/api/v1/expenses', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expenseDate: contractorDate,
          vendor: contractorVendor.trim(),
          category: 'Contractors & Freelancers',
          description: contractorNotes.trim(),
          currencyCode: contractorCurrency,
          amount: amountNum,
          tax: 0,
          isBillable: false,
          isContractorPayment: true,
          deductibility: 'yes',
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        message?: string;
      };
      if (isPlanRequired403Response(res.status, json)) {
        setContractorPlanRequired(true);
        setContractorError(
          json.message || 'Logging contractor payments requires a Pro or Business plan.'
        );
        return;
      }
      if (!res.ok) {
        throw new Error(json.message || 'Could not log contractor payment.');
      }
      setContractorModalOpen(false);
      loadSummary();
    } catch (err) {
      setContractorError(
        err instanceof Error ? err.message : 'Could not log contractor payment.'
      );
    } finally {
      setContractorSaving(false);
    }
  };

  const filteredClients = useMemo(() => {
    const list = activeCurrency?.clientSummaries ?? [];
    const q = clientSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.clientName.toLowerCase().includes(q) ||
        c.clientCompany.toLowerCase().includes(q) ||
        c.clientEmail.toLowerCase().includes(q) ||
        c.clientTaxId.toLowerCase().includes(q)
    );
  }, [activeCurrency, clientSearch]);

  const handleDownloadClientsCsv = () => {
    if (!activeCurrency || !summary) return;
    const csv = serializeClientAnnualSummaryToCsv(
      summary.period.label,
      activeCurrency.clientSummaries.map((c) => ({
        currencyCode: activeCode,
        clientName: c.clientName,
        clientCompany: c.clientCompany,
        clientEmail: c.clientEmail,
        clientTaxId: c.clientTaxId,
        invoiceCount: c.invoiceCount,
        paidCount: c.paidCount,
        billedNet: c.billedNet,
        billedGross: c.billedGross,
        taxCollected: c.taxCollected,
        cashCollected: c.cashCollected,
        meets1099Threshold: c.meets1099Threshold,
      }))
    );
    const periodSlug = toPeriodFilenameSlug(summary.period.label, taxYear);
    triggerCsvDownload(csv, `egretbill-clients-${activeCode.toLowerCase()}-${periodSlug}.csv`);
  };

  const handleDownloadQuarterlyCsv = () => {
    if (!activeCurrency || !summary) return;
    const csv = serializeQuarterlyTaxToCsv(
      summary.period.label,
      activeCurrency.quarterlyBreakdown.map((q) => ({
        currencyCode: activeCode,
        quarter: q.quarter,
        label: q.label,
        startDate: q.startDate,
        endDate: q.endDate,
        invoiceCount: q.invoiceCount,
        billedNet: q.billedNet,
        billedGross: q.billedGross,
        taxCollected: q.taxCollected,
        cashCollected: q.cashCollected,
      }))
    );
    const periodSlug = toPeriodFilenameSlug(summary.period.label, taxYear);
    triggerCsvDownload(csv, `egretbill-quarterly-${activeCode.toLowerCase()}-${periodSlug}.csv`);
  };

  if (authPending || (loading && !summary && !requiresAuth && authData?.user)) {
    return (
      <div className="flex items-center justify-center py-20 text-[#4A5D52] gap-2.5 text-sm font-medium">
        <Loader2 className="w-4 h-4 animate-spin text-[#112A1F]" aria-hidden="true" />
        <span>Preparing your annual tax summary...</span>
      </div>
    );
  }

  if (requiresAuth || (!authPending && !authData?.user)) {
    return (
      <div className="max-w-lg mx-auto bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center shadow-xs mt-6">
        <div className="w-12 h-12 rounded-2xl bg-[#112A1F] text-[#9FE870] flex items-center justify-center mx-auto mb-4">
          <Calculator className="w-6 h-6" aria-hidden="true" />
        </div>
        <h1 className="font-display text-2xl font-extrabold tracking-[-0.03em] text-[#0D1912] mb-2">
          Sign in to open Tax Prep Center
        </h1>
        <p className="text-sm text-[#4A5D52] mb-6 leading-relaxed">
          Organize your annual US (IRS Schedule C &amp; 1099-NEC) or Canadian (CRA T2125 &amp; GST/HST/QST) totals,
          download a CPA-ready summary PDF, and export QuickBooks or Xero CSV packs in one click.
        </p>
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <Link
            href="/login?next=/tax-prep"
            className="inline-flex items-center justify-center px-6 min-h-[44px] bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-sm font-bold rounded-full transition-colors"
          >
            Sign in
          </Link>
          <Link
            href="/sign-up?next=/tax-prep"
            className="inline-flex items-center justify-center px-5 min-h-[44px] bg-[#112A1F] hover:bg-[#1B3E2E] text-white text-sm font-semibold rounded-full transition-colors"
          >
            Create free account
          </Link>
        </div>
      </div>
    );
  }

  const grossTaxableIncome = activeCurrency
    ? basis === 'cash'
      ? activeCurrency.cashBasisCollected
      : activeCurrency.grossSales
    : 0;
  const totalTaxCollected = activeCurrency
    ? activeCurrency.primaryTaxCollected + activeCurrency.secondaryTaxCollected
    : 0;
  const safeSetAsidePct = Number.isFinite(setAsidePercent)
    ? Math.min(60, Math.max(0, setAsidePercent))
    : 25;
  const estimatedSetAside = (Math.max(0, grossTaxableIncome - (basis === 'accrual' ? totalTaxCollected : 0)) * safeSetAsidePct) / 100;
  const threshold1099 = activeCurrency?.threshold1099Usd ?? (taxYear <= 2025 ? 600 : 2000);
  const threshold1099Label = `$${threshold1099.toLocaleString('en-US')}`;
  const clients1099Count = (activeCurrency?.clientSummaries ?? []).filter(
    (c) => c.meets1099Threshold
  ).length;
  const vendor1099Count = activeCurrency?.vendorOutbound1099Count ?? 0;
  const craCliff = summary?.craGstCliff ?? null;
  const caSinglePct = Math.min(100, craCliff?.singleQuarterPct ?? 0);
  const caRollingPct = Math.min(100, craCliff?.rollingFourQuartersPct ?? 0);
  const caDisplayPct = Math.max(caSinglePct, caRollingPct);
  const dueDateMap = filingProfile === 'ca' ? CA_QUARTER_DUE : US_QUARTER_DUE;

  const zipHref = `/api/v1/exports/pack?taxYear=${taxYear}&regime=${encodeURIComponent(taxRegime)}&csvFormat=${csvFormat}&profile=${filingProfile}`;
  const pdfHref = `/api/v1/reports/tax-summary/pdf?taxYear=${taxYear}&regime=${encodeURIComponent(taxRegime)}&profile=${filingProfile}`;

  return (
    <div className="space-y-6">
      {/* Header & Filing Controls */}
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="inline-flex items-center gap-2 font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-[#1A6E35] bg-[#EBF9E1] border border-[#B7E999] px-2.5 py-1 rounded-full mb-2">
            <Receipt className="w-3.5 h-3.5" aria-hidden="true" />
            <span>North America Annual Tax Prep</span>
          </div>
          <h1 className="font-display text-3xl font-extrabold tracking-[-0.035em] text-[#0D1912] leading-tight">
            Tax Prep Center
          </h1>
          <p className="text-sm text-[#4A5D52] mt-1 max-w-xl">
            {filingProfile === 'ca'
              ? 'Stop spending a Sunday digging through old PDFs. Review Cash vs. Accrual totals, Q1–Q4 estimated tax buckets, annual client totals, and hand your CPA one clean ZIP pack.'
              : 'Stop spending a Sunday digging through old PDFs. Review Cash vs. Accrual totals, Q1–Q4 estimated tax buckets, client 1099-NEC totals, and hand your CPA one clean ZIP pack.'}
          </p>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
          <div className="inline-flex rounded-full bg-white border border-[#D4DFD7] p-1" role="group" aria-label="Tax filing country">
            <button
              type="button"
              onClick={() => setFilingProfile('us')}
              aria-pressed={filingProfile === 'us'}
              className={`px-3.5 h-8 rounded-full text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                filingProfile === 'us'
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              United States (IRS)
            </button>
            <button
              type="button"
              onClick={() => setFilingProfile('ca')}
              aria-pressed={filingProfile === 'ca'}
              className={`px-3.5 h-8 rounded-full text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                filingProfile === 'ca'
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              Canada (CRA)
            </button>
          </div>

          <select
            value={taxYear}
            onChange={(e) => setTaxYear(Number(e.target.value))}
            aria-label="Select tax year"
            className="h-9 py-1.5 leading-5 rounded-full border border-[#D4DFD7] bg-white px-3.5 text-xs font-mono font-bold text-[#0D1912]"
          >
            {listTaxYears(maxSelectableYear, 5).map((y) => (
              <option key={y} value={y}>
                Tax Year {y}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSummary()}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full bg-white border border-[#D4DFD7] hover:bg-[#EFF5F0] text-xs font-semibold text-[#0D1912] cursor-pointer disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {/* Secondary controls: Cash/Accrual, Currency, Regime */}
      <div className="bg-white border border-[#D4DFD7] rounded-2xl p-4 flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex rounded-full bg-[#F5F8F5] border border-[#D4DFD7] p-1" role="group" aria-label="Accounting basis">
            <button
              type="button"
              onClick={() => setBasis('cash')}
              aria-pressed={basis === 'cash'}
              className={`px-3.5 h-8 rounded-full text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                basis === 'cash'
                  ? 'bg-[#9FE870] text-[#0B1F16]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              Cash Basis (Recommended)
            </button>
            <button
              type="button"
              onClick={() => setBasis('accrual')}
              aria-pressed={basis === 'accrual'}
              className={`px-3.5 h-8 rounded-full text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                basis === 'accrual'
                  ? 'bg-[#9FE870] text-[#0B1F16]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              Accrual Basis
            </button>
          </div>

          {currencyList.length > 0 && (
            <div className="inline-flex items-center gap-1.5 rounded-full bg-[#F5F8F5] border border-[#D4DFD7] px-3 h-9 shrink-0">
              <span className="font-mono text-[10px] font-bold uppercase text-[#4A5D52]">Currency</span>
              <select
                value={activeCode}
                onChange={(e) => setSelectedCurrency(e.target.value)}
                aria-label="Select ledger currency"
                className="h-9 py-1.5 leading-5 bg-transparent font-mono text-xs font-bold text-[#0D1912] rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] cursor-pointer"
              >
                {currencyList.map((c) => (
                  <option key={c.currencyCode} value={c.currencyCode}>
                    {c.currencyCode}
                  </option>
                ))}
              </select>
            </div>
          )}

          <select
            value={taxRegime}
            onChange={(e) => {
              const next = e.target.value as TaxYearRegime;
              setTaxRegime(next);
              setTaxYear(getActiveTaxYearForRegime(next));
            }}
            aria-label="Tax year calendar regime"
            className="h-9 py-1.5 leading-5 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] px-3 text-xs font-medium text-[#0D1912] whitespace-nowrap shrink-0 max-w-full"
          >
            {TAX_YEAR_REGIMES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </div>

        <p className="text-xs text-[#4A5D52]">
          {basis === 'cash'
            ? 'Cash Basis counts money in the year it was actually paid (including prior-year invoices paid this year).'
            : 'Accrual Basis counts finalized invoices in the year they were issued, even if still unpaid.'}
        </p>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 p-3.5 rounded-xl bg-[#FDECE9] border border-[#F5B7B1] text-[#B91C1C] text-sm"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* 4 Executive KPI Cards */}
      <section aria-label="Annual tax headline metrics" className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white rounded-2xl p-5 border border-[#DCE6DF] text-[#0D1912]">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#4A5D52]">
            {filingProfile === 'ca' ? 'T2125 Part 3A Gross Income' : 'Schedule C Line 1 Income'}
          </p>
          <p className="text-3xl font-extrabold tracking-[-0.03em] tabular-nums mt-2 text-[#0D1912]">
            {formatCurrency(grossTaxableIncome, activeCode, activeCode)}
          </p>
          <p className="text-xs text-[#4A5D52] mt-1.5">
            {basis === 'cash'
              ? `${activeCurrency?.cashBasisPaymentCount ?? 0} cash payments received (${activeCode})`
              : `${activeCurrency?.invoiceCount ?? 0} issued invoices (${activeCode})`}
          </p>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#D4DFD7]">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#4A5D52]">
            {filingProfile === 'ca' ? 'GST / HST / QST Collected' : 'Sales Tax Collected'}
          </p>
          <p className="text-3xl font-extrabold tracking-[-0.03em] text-[#0D1912] tabular-nums mt-2">
            {formatCurrency(totalTaxCollected, activeCode, activeCode)}
          </p>
          <p className="text-xs text-[#4A5D52] mt-1.5">
            Taxable sales: {formatCurrency(activeCurrency?.taxableSales ?? 0, activeCode, activeCode)}
          </p>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#D4DFD7]">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="set-aside-pct"
              className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#4A5D52]"
            >
              Est. Tax Set-Aside (%)
            </label>
            <input
              id="set-aside-pct"
              type="number"
              min={0}
              max={60}
              step={1}
              value={setAsidePercent}
              onChange={(e) => setSetAsidePercent(Number(e.target.value))}
              className="w-16 h-7 rounded-lg border border-[#D4DFD7] bg-[#F5F8F5] px-2 text-right font-mono text-xs font-bold text-[#0D1912]"
            />
          </div>
          <p className="text-3xl font-extrabold tracking-[-0.03em] text-[#1A6E35] tabular-nums mt-2">
            {formatCurrency(estimatedSetAside, activeCode, activeCode)}
          </p>
          <p className="text-xs text-[#4A5D52] mt-1.5">
            Planning estimate only ({safeSetAsidePct}% rule of thumb).
          </p>
        </div>

        {filingProfile === 'us' ? (
          <div className="bg-white rounded-2xl p-5 border border-[#D4DFD7] flex flex-col justify-between gap-3">
            <div>
              <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#4A5D52]">
                {isUsdLedger
                  ? `1099-NEC (${threshold1099Label}+ Rule)`
                  : `Contractor Payouts (${activeCode})`}
              </p>
              <p className="text-3xl font-extrabold tracking-[-0.03em] text-[#0D1912] tabular-nums mt-2">
                {isUsdLedger ? (
                  <>
                    {vendor1099Count} <span className="text-sm font-semibold text-[#4A5D52]">vendors</span>
                  </>
                ) : (
                  <>
                    {(activeCurrency?.vendorOutboundSummaries ?? []).length}{' '}
                    <span className="text-sm font-semibold text-[#4A5D52]">vendors</span>
                  </>
                )}
              </p>
              <p className="text-xs text-[#4A5D52] mt-1.5">
                {isUsdLedger
                  ? `You issue 1099-NECs to US vendors/contractors you paid ${threshold1099Label}+. (${clients1099Count} client${clients1099Count === 1 ? '' : 's'} paid you ${threshold1099Label}+ — reconcile forms you receive.)`
                  : `IRS 1099-NEC thresholds apply only to USD payouts. Switch currency to USD to track 1099-NEC filings.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {canWriteDraft && (
                <button
                  type="button"
                  onClick={openContractorModal}
                  className="inline-flex items-center gap-1 px-3 h-8 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-[11px] font-bold cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Log Contractor Payment</span>
                </button>
              )}
              <Link
                href="/expenses"
                className="text-[11px] font-semibold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-2 whitespace-nowrap"
              >
                View all in Expenses →
              </Link>
            </div>
          </div>
        ) : (
          <div className="bg-white rounded-2xl p-5 border border-[#D4DFD7]">
            <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#4A5D52]">
              CRA $30,000 CAD GST/HST Cliff
            </p>
            <p className="text-3xl font-extrabold tracking-[-0.03em] text-[#0D1912] tabular-nums mt-2">
              {craCliff ? `${Math.max(craCliff.singleQuarterPct, craCliff.rollingFourQuartersPct)}%` : '0%'}
            </p>
            <div className="w-full h-2.5 rounded-full bg-[#EFF5F0] overflow-hidden mt-2 border border-[#D4DFD7]">
              <div
                className={`h-full rounded-full ${
                  craCliff?.status === 'exceeded'
                    ? 'bg-[#B91C1C]'
                    : craCliff?.status === 'approaching'
                      ? 'bg-[#D97706]'
                      : 'bg-[#1A6E35]'
                }`}
                style={{ width: `${caDisplayPct}%` }}
              />
            </div>
            <p className="text-[11px] text-[#4A5D52] mt-1.5">
              Single Q: {formatCurrency(craCliff?.singleQuarterMaxCad ?? 0, 'CAD', 'CAD')} · Rolling 4Q:{' '}
              {formatCurrency(craCliff?.rollingFourQuartersMaxCad ?? 0, 'CAD', 'CAD')} vs $30,000 CAD.
            </p>
          </div>
        )}
      </section>

      {filingProfile === 'ca' && craCliff && (
        <section
          aria-label="CRA GST/HST small-supplier cliff alerts"
          className={`rounded-2xl border p-4 grid grid-cols-1 md:grid-cols-2 gap-4 ${
            craCliff.status === 'exceeded'
              ? 'bg-[#FDECE9] border-[#F5B7B1]'
              : craCliff.status === 'approaching'
                ? 'bg-[#FEF4E4] border-[#F6D5A1]'
                : 'bg-white border-[#D4DFD7]'
          }`}
        >
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#0D1912]">
              Single-Quarter Peak ({craCliff.singleQuarterMaxLabel ?? 'No CAD quarter'})
            </p>
            <p className="text-lg font-extrabold font-mono tabular-nums text-[#0D1912] mt-1">
              {formatCurrency(craCliff.singleQuarterMaxCad, 'CAD', 'CAD')} / ${CA_GST_SMALL_SUPPLIER_THRESHOLD.toLocaleString('en-CA')} CAD
            </p>
            <div className="w-full h-2 rounded-full bg-white/80 overflow-hidden mt-1.5 border border-[#D4DFD7]">
              <div
                className={`h-full rounded-full ${
                  craCliff.singleQuarterExceeded ? 'bg-[#B91C1C]' : craCliff.singleQuarterPct >= 80 ? 'bg-[#D97706]' : 'bg-[#1A6E35]'
                }`}
                style={{ width: `${caSinglePct}%` }}
              />
            </div>
            <p className="text-[11px] text-[#4A5D52] mt-1">
              {craCliff.singleQuarterExceeded
                ? 'Exceeded! CRA requires GST/HST registration on the supply pushing you over $30,000 CAD.'
                : 'Exceeding $30,000 CAD in any single calendar quarter ends small-supplier status immediately.'}
            </p>
          </div>

          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#0D1912]">
              Rolling 4-Quarter Peak ({craCliff.rollingFourQuartersWindowLabel ?? '4-quarter window'})
            </p>
            <p className="text-lg font-extrabold font-mono tabular-nums text-[#0D1912] mt-1">
              {formatCurrency(craCliff.rollingFourQuartersMaxCad, 'CAD', 'CAD')} / ${CA_GST_SMALL_SUPPLIER_THRESHOLD.toLocaleString('en-CA')} CAD
            </p>
            <div className="w-full h-2 rounded-full bg-white/80 overflow-hidden mt-1.5 border border-[#D4DFD7]">
              <div
                className={`h-full rounded-full ${
                  craCliff.rollingFourQuartersExceeded ? 'bg-[#B91C1C]' : craCliff.rollingFourQuartersPct >= 80 ? 'bg-[#D97706]' : 'bg-[#1A6E35]'
                }`}
                style={{ width: `${caRollingPct}%` }}
              />
            </div>
            <p className="text-[11px] text-[#4A5D52] mt-1">
              {craCliff.rollingFourQuartersExceeded
                ? 'Exceeded! Register for GST/HST before the end of the month after the 4th consecutive quarter.'
                : 'Tracks 4 consecutive calendar quarters (including prior-year quarters for Q1–Q3).'}
            </p>
          </div>
        </section>
      )}

      {/* One-Click CPA & Accounting Export Bar */}
      <section aria-label="Tax exports" className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
              Hand Off to Your Accountant in One Click
            </h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              {filingProfile === 'ca'
                ? 'Full ZIP includes every invoice PDF, attachments, CPA Tax Summary PDF, Client Summary CSV, Q1–Q4 CSV, and your chosen ledger format.'
                : 'Full ZIP includes every invoice PDF, attachments, CPA Tax Summary PDF, Client 1099 CSV, Q1–Q4 CSV, and your chosen ledger format.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={csvFormat}
              onChange={(e) => setCsvFormat(e.target.value as CsvExportFormat)}
              aria-label="Accounting CSV format"
              className="h-9 py-1.5 leading-5 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] px-3.5 text-xs font-semibold text-[#0D1912]"
            >
              <option value="standard">Standard CPA CSV</option>
              <option value="qbo">QuickBooks Online CSV</option>
              <option value="xero">Xero CSV</option>
            </select>

            <a
              href={zipHref}
              className="inline-flex items-center gap-1.5 px-4 h-10 rounded-full bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold transition-colors whitespace-nowrap"
            >
              <Archive className="w-3.5 h-3.5" aria-hidden="true" />
              Download CPA ZIP Pack
            </a>

            <a
              href={pdfHref}
              className="inline-flex items-center gap-1.5 px-4 h-10 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold transition-colors whitespace-nowrap"
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              Tax Summary PDF
            </a>

            <button
              type="button"
              disabled={!activeCurrency}
              onClick={handleDownloadClientsCsv}
              className="inline-flex items-center gap-1.5 px-3.5 h-10 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] text-xs font-semibold cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
              Clients CSV
            </button>

            <button
              type="button"
              disabled={!activeCurrency}
              onClick={handleDownloadQuarterlyCsv}
              className="inline-flex items-center gap-1.5 px-3.5 h-10 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] text-xs font-semibold cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Quarterly CSV
            </button>
          </div>
        </div>

        <TaxPrepHighVolumeExportSplit
          exportVolume={summary?.exportVolume}
          csvFormat={csvFormat}
          filingProfile={filingProfile}
          zipHref={zipHref}
        />
      </section>

      {!activeCurrency ? (
        <div className="space-y-6">
          <section className="bg-white border border-[#D4DFD7] rounded-2xl p-10 text-center">
            <ShieldCheck className="w-8 h-8 text-[#8EA396] mx-auto mb-3" aria-hidden="true" />
            <h2 className="font-display text-lg font-bold text-[#0D1912]">
              No invoice activity recorded for {summary?.period?.label || taxYear} yet
            </h2>
            <p className="text-sm text-[#4A5D52] mt-1 max-w-md mx-auto mb-5">
              {filingProfile === 'ca'
                ? `Once you issue an invoice or record a payment dated in ${summary?.period?.label || taxYear}, your Q1–Q4 buckets, annual client totals, and CPA ZIP export populate here automatically.`
                : `Once you issue an invoice or record a payment dated in ${summary?.period?.label || taxYear}, your Q1–Q4 buckets, client 1099 totals, and CPA ZIP export populate here automatically.`}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              {taxYear >= maxSelectableYear && (
                <button
                  type="button"
                  onClick={() => setTaxYear(maxSelectableYear - 1)}
                  className="inline-flex items-center gap-1.5 px-5 min-h-[42px] rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold transition-colors cursor-pointer"
                >
                  View {maxSelectableYear - 1} Tax Year
                </button>
              )}
              <Link
                href="/builder"
                className="inline-flex items-center gap-1.5 px-5 min-h-[42px] rounded-full bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold transition-colors"
              >
                Create an Invoice
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
            </div>
          </section>

          {(() => {
            const expMap = summary?.expensesByCurrency ?? {};
            const expCurrency = expMap[activeCode]
              ? activeCode
              : Object.keys(expMap).sort()[0] ?? activeCode;
            const exp = expMap[expCurrency];
            if (!exp || (exp.count <= 0 && exp.total <= 0)) return null;
            return (
              <TaxPrepDeductibleExpensesCard
                currencyCode={expCurrency}
                expenseSummary={exp}
                recognizedIncome={0}
                basis={basis}
              />
            );
          })()}

          {(summary?.readinessChecks?.length ?? 0) > 0 && (
            <section className="bg-white border border-[#D4DFD7] rounded-2xl p-5 space-y-3">
              <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
                Filing Readiness Checklist
              </h2>
              <div className="space-y-2.5">
                {(summary?.readinessChecks ?? []).map((check) => (
                  <div
                    key={check.id}
                    className={`rounded-xl border p-3 text-xs flex items-start gap-2.5 ${
                      check.status === 'pass'
                        ? 'bg-[#EBF9E1]/50 border-[#B7E999]'
                        : check.status === 'warn'
                          ? 'bg-[#FEF4E4] border-[#F6D5A1]'
                          : 'bg-[#F5F8F5] border-[#D4DFD7]'
                    }`}
                  >
                    {check.status === 'pass' ? (
                      <CheckCircle2 className="w-4 h-4 text-[#1A6E35] shrink-0 mt-0.5" aria-hidden="true" />
                    ) : check.status === 'warn' ? (
                      <AlertCircle className="w-4 h-4 text-[#B45309] shrink-0 mt-0.5" aria-hidden="true" />
                    ) : (
                      <Info className="w-4 h-4 text-[#1D4ED8] shrink-0 mt-0.5" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-[#0D1912]">{check.title}</p>
                      <p className="text-[#4A5D52] mt-0.5 leading-relaxed">{check.detail}</p>
                      {check.href && (
                        <Link
                          href={check.href}
                          className="inline-flex items-center gap-1 mt-1.5 font-bold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-2"
                        >
                          Fix now
                          <ArrowRight className="w-3 h-3" aria-hidden="true" />
                        </Link>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="space-y-6">
          <TaxPrepDeductibleExpensesCard
            currencyCode={activeCode}
            expenseSummary={summary?.expensesByCurrency?.[activeCode]}
            recognizedIncome={
              basis === 'cash'
                ? activeCurrency.cashBasisCollected ?? 0
                : activeCurrency.grossSales ?? 0
            }
            basis={basis}
          />

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left: Quarterly + Client Annual Table */}
          <div className="lg:col-span-8 space-y-6">
            {/* Q1-Q4 Quarterly Breakdown */}
            <section className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#E7EEE9] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
                    Q1–Q4 Quarterly Breakdown ({activeCode})
                  </h2>
                  <p className="text-xs text-[#4A5D52] mt-0.5">
                    {filingProfile === 'ca'
                      ? 'Aligned with typical CRA quarterly instalment dates.'
                      : 'Aligned with IRS Form 1040-ES quarterly estimated tax deadlines.'}
                  </p>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                    <tr>
                      <th className="py-3 px-4 font-semibold">Quarter</th>
                      <th className="py-3 px-3 font-semibold">Est. Tax Due</th>
                      <th className="py-3 px-3 font-semibold text-right">Invoices</th>
                      <th className="py-3 px-3 font-semibold text-right">Billed Net</th>
                      <th className="py-3 px-3 font-semibold text-right">Tax</th>
                      <th className="py-3 px-4 font-semibold text-right">Cash Paid</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFF5F0]">
                    {activeCurrency.quarterlyBreakdown.map((q) => (
                      <tr key={q.quarter} className="hover:bg-[#F5F8F5]">
                        <td className="py-3 px-4 font-bold text-[#0D1912] whitespace-nowrap">
                          {q.label}
                        </td>
                        <td className="py-3 px-3 text-[#4A5D52] whitespace-nowrap">
                          {dueDateMap[q.quarter]}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0D1912]">
                          {q.invoiceCount}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0D1912] whitespace-nowrap">
                          {formatCurrency(q.billedNet, activeCode, activeCode)}
                        </td>
                        <td className="py-3 px-3 text-right font-mono tabular-nums text-[#1A6E35] whitespace-nowrap">
                          {formatCurrency(q.taxCollected, activeCode, activeCode)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold tabular-nums text-[#0D1912] whitespace-nowrap">
                          {formatCurrency(q.cashCollected, activeCode, activeCode)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <TaxPrepOutboundContractorsCard
              currencyCode={activeCode}
              threshold1099Label={threshold1099Label}
              vendors={activeCurrency.vendorOutboundSummaries ?? []}
              onOpenQuickLog={openContractorModal}
              canLogContractor={canWriteDraft}
            />

            {/* Client Annual Income & 1099-NEC Reconciliation */}
            <section className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#E7EEE9] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
                    Client Annual Summary ({activeCode})
                  </h2>
                  <p className="text-xs text-[#4A5D52] mt-0.5">
                    {showUs1099Labels
                      ? `Reconcile totals against 1099-NEC forms you receive from clients who paid you ${threshold1099Label}+ (remember: you issue 1099-NECs only to US vendors/contractors you paid ${threshold1099Label}+).`
                      : filingProfile === 'us'
                        ? `Complete client-by-client breakdown in ${activeCode}. (IRS 1099-NEC thresholds apply only to USD payments.)`
                        : 'Complete client-by-client breakdown for CRA T2125 records and audits.'}
                  </p>
                </div>
                <div className="relative w-full sm:w-56">
                  <Search className="w-3.5 h-3.5 text-[#8EA396] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  <input
                    type="search"
                    value={clientSearch}
                    onChange={(e) => setClientSearch(e.target.value)}
                    placeholder="Filter clients..."
                    aria-label="Filter clients"
                    className="w-full h-9 pl-8 pr-3 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] text-xs text-[#0D1912] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
                  />
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                    <tr>
                      <th className="py-3 px-4 font-semibold">Client</th>
                      <th className="py-3 px-3 font-semibold text-right">Inv</th>
                      <th className="py-3 px-3 font-semibold text-right">Billed Gross</th>
                      <th className="py-3 px-3 font-semibold text-right">Cash Paid</th>
                      <th className="py-3 px-4 font-semibold text-right">
                        {showUs1099Labels ? '1099-NEC' : 'Record'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EFF5F0]">
                    {filteredClients.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-6 text-center text-[#4A5D52]">
                          No matching clients found.
                        </td>
                      </tr>
                    ) : (
                      filteredClients.map((c) => (
                        <tr key={c.clientKey} className="hover:bg-[#F5F8F5]">
                          <td className="py-3 px-4">
                            <p className="font-bold text-[#0D1912]">{c.clientName}</p>
                            <p className="text-[11px] text-[#4A5D52]">
                              {[c.clientCompany, c.clientTaxId ? `Tax ID: ${c.clientTaxId}` : '']
                                .filter(Boolean)
                                .join(' · ') || c.clientEmail || '—'}
                            </p>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0D1912]">
                            {c.invoiceCount}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0D1912] whitespace-nowrap">
                            {formatCurrency(c.billedGross, activeCode, activeCode)}
                          </td>
                          <td className="py-3 px-3 text-right font-mono font-bold tabular-nums text-[#0D1912] whitespace-nowrap">
                            {formatCurrency(c.cashCollected, activeCode, activeCode)}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            {showUs1099Labels ? (
                              c.meets1099Threshold ? (
                                <span className="inline-flex px-2 py-0.5 rounded-full bg-[#EBF9E1] text-[#1A6E35] font-mono text-[10px] font-bold">
                                  {threshold1099Label}+ Rec&apos;d
                                </span>
                              ) : (
                                <span className="font-mono text-[10px] text-[#4A5D52]">Under {threshold1099Label}</span>
                              )
                            ) : (
                              <span className="inline-flex px-2 py-0.5 rounded-full bg-[#EFF5F0] text-[#4A5D52] font-mono text-[10px] font-semibold">
                                Ready
                              </span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* Right: Readiness Checklist + Tax Rate Breakdown */}
          <div className="lg:col-span-4 space-y-6">
            <section className="bg-white border border-[#D4DFD7] rounded-2xl p-5 space-y-3">
              <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
                Filing Readiness Checklist
              </h2>
              <div className="space-y-2.5">
                {(summary?.readinessChecks ?? []).map((check) => (
                  <div
                    key={check.id}
                    className={`rounded-xl border p-3 text-xs flex items-start gap-2.5 ${
                      check.status === 'pass'
                        ? 'bg-[#EBF9E1]/50 border-[#B7E999]'
                        : check.status === 'warn'
                          ? 'bg-[#FEF4E4] border-[#F6D5A1]'
                          : 'bg-[#F5F8F5] border-[#D4DFD7]'
                    }`}
                  >
                    {check.status === 'pass' ? (
                      <CheckCircle2 className="w-4 h-4 text-[#1A6E35] shrink-0 mt-0.5" aria-hidden="true" />
                    ) : check.status === 'warn' ? (
                      <AlertCircle className="w-4 h-4 text-[#B45309] shrink-0 mt-0.5" aria-hidden="true" />
                    ) : (
                      <Info className="w-4 h-4 text-[#1D4ED8] shrink-0 mt-0.5" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-[#0D1912]">{check.title}</p>
                      <p className="text-[#4A5D52] mt-0.5 leading-relaxed">{check.detail}</p>
                      {check.href && (
                        <Link
                          href={check.href}
                          className="inline-flex items-center gap-1 mt-1.5 font-bold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-2"
                        >
                          Fix now
                          <ArrowRight className="w-3 h-3" aria-hidden="true" />
                        </Link>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden">
              <div className="px-5 py-4 border-b border-[#E7EEE9]">
                <h2 className="font-display text-lg font-bold tracking-[-0.02em] text-[#0D1912]">
                  Tax Rates Collected
                </h2>
                <p className="text-xs text-[#4A5D52] mt-0.5">
                  Jurisdiction rates recorded on issued {activeCode} invoices.
                </p>
              </div>
              <div className="divide-y divide-[#EFF5F0]">
                {activeCurrency.rateBreakdown.length === 0 ? (
                  <p className="p-5 text-xs text-[#4A5D52] text-center">No rate breakdown yet.</p>
                ) : (
                  activeCurrency.rateBreakdown.map((r) => (
                    <div key={r.key} className="px-5 py-3 flex items-center justify-between gap-2 text-xs">
                      <div>
                        <p className="font-bold text-[#0D1912]">{r.label}</p>
                        <p className="text-[11px] text-[#4A5D52]">
                          {r.invoiceCount} {r.invoiceCount === 1 ? 'invoice' : 'invoices'} · Base{' '}
                          {formatCurrency(r.taxable, activeCode, activeCode)}
                        </p>
                      </div>
                      <span className="font-mono font-bold tabular-nums text-[#1A6E35] whitespace-nowrap">
                        {formatCurrency(r.tax, activeCode, activeCode)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </div>
        </div>
      )}

      {/* Clear Disclaimer */}
      <div className="rounded-xl border border-[#D4DFD7] bg-white px-4 py-3 text-xs text-[#4A5D52] flex items-start gap-2">
        <Info className="w-4 h-4 shrink-0 mt-0.5 text-[#112A1F]" aria-hidden="true" />
        <p>
          <strong className="text-[#0D1912]">Not tax or legal advice.</strong> EgretBill organizes your issued invoices,
          collected taxes, and payment dates to simplify annual filing. Always verify final numbers and filing obligations
          with a qualified CPA, enrolled agent, or licensed tax software before submitting to the IRS or CRA.
        </p>
      </div>

      <TaxPrepContractorQuickLogModal
        open={contractorModalOpen}
        modalRef={contractorModalRef}
        contractorDate={contractorDate}
        contractorVendor={contractorVendor}
        contractorAmount={contractorAmount}
        contractorCurrency={contractorCurrency}
        contractorNotes={contractorNotes}
        contractorSaving={contractorSaving}
        contractorError={contractorError}
        contractorPlanRequired={contractorPlanRequired}
        onClose={() => setContractorModalOpen(false)}
        onSubmit={(e) => void handleSaveContractorPayment(e)}
        onChangeDate={setContractorDate}
        onChangeVendor={setContractorVendor}
        onChangeAmount={setContractorAmount}
        onChangeCurrency={setContractorCurrency}
        onChangeNotes={setContractorNotes}
      />
    </div>
  );
}
