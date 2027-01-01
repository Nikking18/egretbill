'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Check,
  ExternalLink,
  Loader2,
  Lock,
  Paperclip,
  Plus,
  Receipt,
  Search,
  Trash2,
  Upload,
  Wallet,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { formatCurrency, localToday } from '../lib/calculations';
import { getEntitlements, type Plan } from '../lib/entitlements';
import { hasPermission } from '../lib/roles';
import { currencyMinorDigits } from '../lib/server/money';
import { CURRENCIES } from '../lib/types';
import { useAuthBridge } from './AuthBridgeProvider';

const CATEGORIES = [
  'Software & Subscriptions',
  'Travel & Meals',
  'Office & Equipment',
  'Contractors & Freelancers',
  'Marketing & Ads',
  'Professional Services',
  'Utilities & Internet',
  'Materials & Supplies',
  'Other',
] as const;

const DEFAULT_EXPENSE_CATEGORY = 'Software & Subscriptions';

export type DeductibilityOption = 'yes' | '50_meals' | 'no';

export interface ExpenseItem {
  id: string;
  expenseDate: string;
  vendor: string;
  category: string;
  description: string;
  currencyCode: string;
  amount: number;
  tax: number;
  isBillable: boolean;
  isContractorPayment?: boolean;
  deductibility?: DeductibilityOption;
  deductibleAmount?: number;
  clientId: string | null;
  clientName: string | null;
  rebilledInvoiceId: string | null;
  rebilledInvoiceNumber: string | null;
  hasReceipt: boolean;
  receiptFileName: string | null;
}

export interface ExpenseSummary {
  currencyCode: string;
  count: number;
  total: number;
  deductibleTotal?: number;
  contractorCount?: number;
  contractorTotal?: number;
  tax: number;
  billableUnbilledCount: number;
  billableUnbilled: number;
  receiptCount: number;
}

export interface ClientOption {
  id: string;
  name: string;
}

export function resolveContractorCategorySuggestion(
  nextIsContractor: boolean,
  isEditing: boolean,
  currentCategory: string
): string {
  if (
    nextIsContractor &&
    !isEditing &&
    (currentCategory === DEFAULT_EXPENSE_CATEGORY || currentCategory === 'Other')
  ) {
    return 'Contractors & Freelancers';
  }
  return currentCategory;
}

export function buildExpenseSavePayload(params: {
  isEditingRebilled: boolean;
  expenseDate: string;
  vendor: string;
  category: string;
  description: string;
  currencyCode: string;
  amount: number;
  tax: number;
  isBillable: boolean;
  isContractorPayment: boolean;
  deductibility: DeductibilityOption;
  clientId: string;
}) {
  if (params.isEditingRebilled) {
    return {
      expenseDate: params.expenseDate,
      vendor: params.vendor.trim(),
      category: params.category,
      description: params.description.trim(),
      isContractorPayment: params.isContractorPayment,
      deductibility: params.deductibility,
    };
  }
  return {
    expenseDate: params.expenseDate,
    vendor: params.vendor.trim(),
    category: params.category,
    description: params.description.trim(),
    currencyCode: params.currencyCode,
    amount: params.amount,
    tax: Number.isFinite(params.tax) ? params.tax : 0,
    isBillable: params.isBillable,
    isContractorPayment: params.isContractorPayment,
    deductibility: params.deductibility,
    clientId: params.isBillable && params.clientId ? params.clientId : null,
  };
}

export function ExpenseRowStatusBadges({
  expense,
}: {
  expense: Pick<
    ExpenseItem,
    'isContractorPayment' | 'deductibility'
  >;
}) {
  return (
    <>
      {expense.isContractorPayment && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-[#EBF9E1] border border-[#B7E999] text-[#1A6E35] text-[10px] font-bold">
          1099-NEC
        </span>
      )}
      {expense.deductibility === '50_meals' && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-semibold">
          50% Meals
        </span>
      )}
      {expense.deductibility === 'no' && (
        <span className="inline-flex px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 text-[10px] font-semibold">
          Non-deductible
        </span>
      )}
    </>
  );
}

export interface ExpenseModalProps {
  open: boolean;
  editing: ExpenseItem | null;
  modalDialogRef?: React.RefObject<HTMLDivElement | null>;
  modalError: string | null;
  formDate: string;
  formVendor: string;
  formAmount: string;
  formTax: string;
  formCurrency: string;
  formCategory: string;
  formDescription: string;
  formBillable: boolean;
  formIsContractorPayment: boolean;
  formDeductibility: DeductibilityOption;
  formClientId: string;
  formReceiptFile: File | null;
  clients: ClientOption[];
  saving: boolean;
  deletingReceipt?: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  onChangeDate: (v: string) => void;
  onChangeVendor: (v: string) => void;
  onChangeAmount: (v: string) => void;
  onChangeTax: (v: string) => void;
  onChangeCurrency: (v: string) => void;
  onChangeCategory: (v: string) => void;
  onChangeDescription: (v: string) => void;
  onChangeBillable: (v: boolean) => void;
  onToggleContractor: (v: boolean) => void;
  onChangeDeductibility: (v: DeductibilityOption) => void;
  onChangeClientId: (v: string) => void;
  onChangeReceiptFile: (f: File | null) => void;
  onDeleteReceipt?: () => void;
}

export function ExpenseModal({
  open,
  editing,
  modalDialogRef,
  modalError,
  formDate,
  formVendor,
  formAmount,
  formTax,
  formCurrency,
  formCategory,
  formDescription,
  formBillable,
  formIsContractorPayment,
  formDeductibility,
  formClientId,
  formReceiptFile,
  clients,
  saving,
  deletingReceipt = false,
  onClose,
  onSubmit,
  onChangeDate,
  onChangeVendor,
  onChangeAmount,
  onChangeTax,
  onChangeCurrency,
  onChangeCategory,
  onChangeDescription,
  onChangeBillable,
  onToggleContractor,
  onChangeDeductibility,
  onChangeClientId,
  onChangeReceiptFile,
  onDeleteReceipt,
}: ExpenseModalProps) {
  if (!open) return null;
  const isEditingRebilled = Boolean(editing?.rebilledInvoiceId);
  const formMinorDigits = currencyMinorDigits(formCurrency);
  const formAmountStep = formMinorDigits === 0 ? '1' : formMinorDigits === 3 ? '0.001' : '0.01';

  return (
    <div
      ref={modalDialogRef}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#112A1F]/40 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="expense-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-white border border-[#DCE6DF] rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[90dvh]">
        <div className="px-5 py-4 bg-[#F5F8F5] border-b border-[#DCE6DF] flex items-center justify-between shrink-0">
          <h2 id="expense-modal-title" className="text-sm font-bold text-[#112A1F]">
            {editing ? 'Edit Expense' : 'Add Expense'}
          </h2>
          <button
            type="button"
            aria-label="Close modal"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-500 hover:text-[#112A1F] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <form onSubmit={onSubmit} className="p-5 space-y-3.5 text-xs overflow-y-auto">
          {modalError && (
            <div role="alert" className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">
              {modalError}
            </div>
          )}
          {isEditingRebilled && (
            <div className="p-2.5 rounded-xl bg-[#EFF5F0] border border-[#D4DFD7] text-[#112A1F] text-[11px] leading-relaxed">
              Already rebilled to {editing?.rebilledInvoiceNumber || 'an invoice'}. Amount, tax, currency, and client billing fields are locked; you can still update Contractor (1099-NEC) and Tax-Deductible settings.
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="exp-date" className="block font-semibold text-[#0D1912]">Date</label>
              <input
                id="exp-date"
                type="date"
                required
                value={formDate}
                onChange={(e) => onChangeDate(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="exp-vendor" className="block font-semibold text-[#0D1912]">Vendor</label>
              <input
                id="exp-vendor"
                type="text"
                required
                maxLength={160}
                value={formVendor}
                onChange={(e) => onChangeVendor(e.target.value)}
                placeholder="Figma, AWS, Delta..."
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1">
              <label htmlFor="exp-amount" className="block font-semibold text-[#0D1912]">Amount</label>
              <input
                id="exp-amount"
                type="number"
                step={formAmountStep}
                min={formAmountStep}
                required
                disabled={isEditingRebilled}
                value={formAmount}
                onChange={(e) => onChangeAmount(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2 disabled:bg-slate-100 disabled:text-slate-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="exp-tax" className="block font-semibold text-[#0D1912]">Tax Paid</label>
              <input
                id="exp-tax"
                type="number"
                step={formAmountStep}
                min="0"
                disabled={isEditingRebilled}
                value={formTax}
                onChange={(e) => onChangeTax(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2 disabled:bg-slate-100 disabled:text-slate-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="exp-currency" className="block font-semibold text-[#0D1912]">Currency</label>
              <select
                id="exp-currency"
                disabled={isEditingRebilled}
                value={formCurrency}
                onChange={(e) => onChangeCurrency(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-2 py-2 disabled:bg-slate-100 disabled:text-slate-500"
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
            <label htmlFor="exp-category" className="block font-semibold text-[#0D1912]">Category</label>
            <select
              id="exp-category"
              value={formCategory}
              onChange={(e) => onChangeCategory(e.target.value)}
              className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2"
            >
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="exp-desc" className="block font-semibold text-[#0D1912]">Notes (optional)</label>
            <input
              id="exp-desc"
              type="text"
              maxLength={1000}
              value={formDescription}
              onChange={(e) => onChangeDescription(e.target.value)}
              placeholder="Project reference or tax note"
              className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2"
            />
          </div>

          <div className="p-3 rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] space-y-2">
            <label htmlFor="exp-contractor" className="flex items-center justify-between gap-3 cursor-pointer">
              <div>
                <span className="block font-semibold text-[#112A1F]">
                  Paid to a Contractor? (1099-NEC)
                </span>
                <span className="block text-[11px] text-[#4A5D52]">
                  Includes this payment in your Tax Prep 1099-NEC contractor tracker.
                </span>
              </div>
              <span className="relative inline-flex items-center shrink-0">
                <input
                  id="exp-contractor"
                  type="checkbox"
                  role="switch"
                  aria-checked={formIsContractorPayment}
                  checked={formIsContractorPayment}
                  onChange={(e) => onToggleContractor(e.target.checked)}
                  className="sr-only peer"
                />
                <span className="w-9 h-5 rounded-full bg-[#C7D6CB] peer-checked:bg-[#112A1F] peer-focus-visible:ring-2 peer-focus-visible:ring-[#112A1F] peer-focus-visible:ring-offset-2 transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-4 after:h-4 after:rounded-full after:bg-white after:transition-transform peer-checked:after:translate-x-4" />
              </span>
            </label>
          </div>

          <div className="p-3 rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] space-y-2">
            <span id="exp-deductible-label" className="block font-semibold text-[#112A1F]">
              Tax-Deductible?
            </span>
            <div
              role="group"
              aria-labelledby="exp-deductible-label"
              className="grid grid-cols-3 gap-1.5"
            >
              {(
                [
                  { value: 'yes', label: 'Yes' },
                  { value: '50_meals', label: '50% Meals' },
                  { value: 'no', label: 'No' },
                ] as const
              ).map((opt) => {
                const active = formDeductibility === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChangeDeductibility(opt.value)}
                    className={`h-8 rounded-lg border text-xs font-bold transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                        : 'bg-white border-[#D4DFD7] text-[#4A5D52] hover:text-[#0D1912]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-[#4A5D52]">
              {formDeductibility === 'yes'
                ? '100% counted toward deductible expenses in Tax Prep.'
                : formDeductibility === '50_meals'
                  ? '50% counted toward deductible expenses in Tax Prep.'
                  : '0% deducted in Tax Prep (logged for record-keeping only).'}
            </p>
          </div>

          <div className="p-3 rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] space-y-2.5">
            <label className={`flex items-center gap-2 font-semibold text-[#112A1F] ${isEditingRebilled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}>
              <input
                type="checkbox"
                disabled={isEditingRebilled}
                checked={formBillable}
                onChange={(e) => onChangeBillable(e.target.checked)}
                className="rounded border-[#D4DFD7]"
              />
              <span>Billable to a client?</span>
            </label>
            {formBillable && (
              <select
                aria-label="Assign client"
                disabled={isEditingRebilled}
                value={formClientId}
                onChange={(e) => onChangeClientId(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 disabled:bg-slate-100 disabled:text-slate-500"
              >
                <option value="">Choose a client...</option>
                {clients.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            )}
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2.5 p-3 rounded-xl border border-dashed border-[#B8CBBF] bg-white hover:bg-[#F5F8F5] focus-within:ring-2 focus-within:ring-[#112A1F] cursor-pointer">
              <Upload className="w-4 h-4 text-[#1A6E35] shrink-0" aria-hidden="true" />
              <span className="truncate text-[#0D1912]">
                {formReceiptFile
                  ? formReceiptFile.name
                  : editing?.hasReceipt
                    ? `Replace receipt (${editing.receiptFileName || 'attached'})`
                    : 'Attach receipt (PDF, PNG, JPG, WebP · max 5 MB)'}
              </span>
              <input
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/webp"
                className="sr-only"
                disabled={saving || deletingReceipt}
                onChange={(e) => onChangeReceiptFile(e.target.files?.[0] ?? null)}
              />
            </label>
            {editing?.hasReceipt && onDeleteReceipt && (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={saving || deletingReceipt}
                  onClick={onDeleteReceipt}
                  className="inline-flex items-center gap-1.5 px-3 h-7 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                >
                  {deletingReceipt ? (
                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <Trash2 className="w-3 h-3" aria-hidden="true" />
                  )}
                  <span>{deletingReceipt ? 'Removing receipt...' : 'Remove receipt'}</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={saving || deletingReceipt}
              onClick={onClose}
              className="px-4 h-9 rounded-full border border-[#D4DFD7] text-[#0D1912] font-semibold cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || deletingReceipt}
              className="inline-flex items-center gap-1.5 px-5 h-9 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] font-bold cursor-pointer disabled:opacity-50"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
              <span>{editing ? 'Save Changes' : 'Save Expense'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function symFor(code: string): string {
  return CURRENCIES.find((c) => c.code === code)?.symbol || '$';
}

export function ExpensesClient() {
  const { data: authData, isPending: authPending } = useAuthBridge();
  const [taxYear, setTaxYear] = useState<number>(() => new Date().getFullYear());
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [currencyFilter, setCurrencyFilter] = useState('all');
  const [billableOnly, setBillableOnly] = useState(false);
  const [contractorOnly, setContractorOnly] = useState(false);
  const [search, setSearch] = useState('');

  const [loading, setLoading] = useState(true);
  const [planLocked, setPlanLocked] = useState(false);
  const [entitledChecked, setEntitledChecked] = useState(false);
  const [workspaceRole, setWorkspaceRole] = useState<string | null>(null);
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [summaryByCurrency, setSummaryByCurrency] = useState<Record<string, ExpenseSummary>>({});
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [availableCurrencies, setAvailableCurrencies] = useState<string[]>([]);
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rebilling, setRebilling] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; invoiceId?: string } | null>(null);

  // Add/Edit Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ExpenseItem | null>(null);
  const [formDate, setFormDate] = useState(() => localToday());
  const [formVendor, setFormVendor] = useState('');
  const [formAmount, setFormAmount] = useState('');
  const [formTax, setFormTax] = useState('0');
  const [formCurrency, setFormCurrency] = useState('USD');
  const [formCategory, setFormCategory] = useState<string>(DEFAULT_EXPENSE_CATEGORY);
  const [formDescription, setFormDescription] = useState('');
  const [formBillable, setFormBillable] = useState(false);
  const [formIsContractorPayment, setFormIsContractorPayment] = useState(false);
  const [formDeductibility, setFormDeductibility] = useState<DeductibilityOption>('yes');
  const [formClientId, setFormClientId] = useState('');
  const [formReceiptFile, setFormReceiptFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [deletingReceipt, setDeletingReceipt] = useState(false);
  const modalDialogRef = useRef<HTMLDivElement>(null);
  const handledNewContractorRef = useRef(false);
  const closeModal = useCallback(() => setModalOpen(false), []);

  useDialogA11y(modalOpen, closeModal, modalDialogRef);

  useEffect(() => {
    if (!modalOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [modalOpen]);

  const loadData = useCallback(async () => {
    if (!authData?.user || planLocked) return;
    setLoading(true);
    setError(null);
    setPlanLocked(false);
    try {
      const qs = new URLSearchParams({ taxYear: String(taxYear), regime: 'calendar' });
      if (categoryFilter !== 'all') qs.set('category', categoryFilter);
      if (currencyFilter !== 'all') qs.set('currency', currencyFilter);
      if (billableOnly) qs.set('billableOnly', 'true');
      if (contractorOnly) qs.set('contractorOnly', 'true');
      if (search.trim()) qs.set('q', search.trim());

      const [expRes, cliRes] = await Promise.all([
        fetch(`/api/v1/expenses?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' }),
        fetch('/api/v1/clients', { cache: 'no-store', credentials: 'same-origin' }),
      ]);

      if (expRes.status === 403) {
        setPlanLocked(true);
        return;
      }
      if (!expRes.ok) {
        const j = (await expRes.json().catch(() => ({}))) as { message?: string };
        throw new Error(j.message || 'Could not load expenses.');
      }
      const expJson = (await expRes.json()) as {
        expenses?: ExpenseItem[];
        summaryByCurrency?: Record<string, ExpenseSummary>;
        defaultCurrency?: string;
        availableCurrencies?: string[];
      };
      const nextExpenses = expJson.expenses ?? [];
      setExpenses(nextExpenses);
      const selectableSet = new Set(
        nextExpenses
          .filter((item) => item.isBillable && !item.rebilledInvoiceId)
          .map((item) => item.id)
      );
      setSelectedIds((prev) => {
        const pruned = prev.filter((id) => selectableSet.has(id));
        return pruned.length === prev.length ? prev : pruned;
      });
      setSummaryByCurrency(expJson.summaryByCurrency ?? {});
      if (expJson.defaultCurrency) setDefaultCurrency(expJson.defaultCurrency);
      if (Array.isArray(expJson.availableCurrencies)) {
        setAvailableCurrencies(expJson.availableCurrencies);
      } else if (currencyFilter === 'all') {
        setAvailableCurrencies(Object.keys(expJson.summaryByCurrency ?? {}).sort());
      }
      if (cliRes.ok) {
        const cJson = (await cliRes.json()) as { clients?: ClientOption[] };
        setClients(cJson.clients ?? []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load expenses.');
    } finally {
      setLoading(false);
    }
  }, [authData?.user, planLocked, taxYear, categoryFilter, currencyFilter, billableOnly, contractorOnly, search]);

  useEffect(() => {
    if (authPending || !authData?.user) return;
    let active = true;
    let resolvedRole = workspaceRole;

    (async () => {
      try {
        if (!entitledChecked) {
          const wsRes = await fetch('/api/v1/workspace', {
            cache: 'no-store',
            credentials: 'same-origin',
          });
          if (!active) return;
          if (wsRes.ok) {
            const wsJson = (await wsRes.json()) as { effectivePlan?: Plan; role?: string };
            if (!active) return;
            if (typeof wsJson.role === 'string') {
              resolvedRole = wsJson.role;
              setWorkspaceRole(wsJson.role);
            }
            setEntitledChecked(true);
            if (wsJson.effectivePlan && !getEntitlements(wsJson.effectivePlan).expenses) {
              setPlanLocked(true);
              setLoading(false);
              return;
            }
          } else {
            setEntitledChecked(true);
          }
        }
        if (planLocked) {
          setLoading(false);
          return;
        }

        const qs = new URLSearchParams({ taxYear: String(taxYear), regime: 'calendar' });
        if (categoryFilter !== 'all') qs.set('category', categoryFilter);
        if (currencyFilter !== 'all') qs.set('currency', currencyFilter);
        if (billableOnly) qs.set('billableOnly', 'true');
        if (contractorOnly) qs.set('contractorOnly', 'true');
        if (search.trim()) qs.set('q', search.trim());

        const [expRes, cliRes] = await Promise.all([
          fetch(`/api/v1/expenses?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' }),
          fetch('/api/v1/clients', { cache: 'no-store', credentials: 'same-origin' }),
        ]);
        if (!active) return;
        if (expRes.status === 403) {
          setPlanLocked(true);
          return;
        }
        if (!expRes.ok) {
          const j = (await expRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(j.message || 'Could not load expenses.');
        }
        const expJson = (await expRes.json()) as {
          expenses?: ExpenseItem[];
          summaryByCurrency?: Record<string, ExpenseSummary>;
          defaultCurrency?: string;
          availableCurrencies?: string[];
        };
        if (!active) return;
        setPlanLocked(false);
        setError(null);
        const nextExpenses = expJson.expenses ?? [];
        setExpenses(nextExpenses);
        const selectableSet = new Set(
          nextExpenses
            .filter((item) => item.isBillable && !item.rebilledInvoiceId)
            .map((item) => item.id)
        );
        setSelectedIds((prev) => {
          const pruned = prev.filter((id) => selectableSet.has(id));
          return pruned.length === prev.length ? prev : pruned;
        });
        setSummaryByCurrency(expJson.summaryByCurrency ?? {});
        if (expJson.defaultCurrency) setDefaultCurrency(expJson.defaultCurrency);
        if (Array.isArray(expJson.availableCurrencies)) {
          setAvailableCurrencies(expJson.availableCurrencies);
        } else if (currencyFilter === 'all') {
          setAvailableCurrencies(Object.keys(expJson.summaryByCurrency ?? {}).sort());
        }
        if (cliRes.ok) {
          const cJson = (await cliRes.json()) as { clients?: ClientOption[] };
          if (active) setClients(cJson.clients ?? []);
        }
        const canWrite =
          resolvedRole !== null && hasPermission(resolvedRole, 'invoice:write_draft');
        if (active && canWrite && !handledNewContractorRef.current && typeof window !== 'undefined') {
          const params = new URLSearchParams(window.location.search);
          if (params.get('new') === 'contractor') {
            handledNewContractorRef.current = true;
            const resolvedCurrency =
              currencyFilter !== 'all'
                ? currencyFilter
                : expJson.defaultCurrency || 'USD';
            setEditing(null);
            setFormDate(localToday());
            setFormVendor('');
            setFormAmount('');
            setFormTax('0');
            setFormCurrency(resolvedCurrency);
            setFormCategory('Contractors & Freelancers');
            setFormDescription('');
            setFormBillable(false);
            setFormIsContractorPayment(true);
            setFormDeductibility('yes');
            setFormClientId('');
            setFormReceiptFile(null);
            setModalError(null);
            setModalOpen(true);
          }
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Could not load expenses.');
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [authPending, authData?.user, entitledChecked, planLocked, workspaceRole, taxYear, categoryFilter, currencyFilter, billableOnly, contractorOnly, search]);

  const summaryEntries = useMemo(
    () => Object.values(summaryByCurrency),
    [summaryByCurrency]
  );

  const primarySummary = useMemo(() => {
    if (summaryEntries.length === 0) {
      return {
        currencyCode: currencyFilter !== 'all' ? currencyFilter : defaultCurrency || 'USD',
        count: 0,
        total: 0,
        tax: 0,
        billableUnbilledCount: 0,
        billableUnbilled: 0,
        receiptCount: 0,
      };
    }
    if (currencyFilter !== 'all' && summaryByCurrency[currencyFilter]) {
      return summaryByCurrency[currencyFilter];
    }
    if (summaryByCurrency[defaultCurrency]) {
      return summaryByCurrency[defaultCurrency];
    }
    if (summaryByCurrency.USD) {
      return summaryByCurrency.USD;
    }
    return [...summaryEntries].sort(
      (a, b) => b.count - a.count || a.currencyCode.localeCompare(b.currencyCode)
    )[0];
  }, [summaryEntries, summaryByCurrency, currencyFilter, defaultCurrency]);

  const secondarySummaries = useMemo(
    () =>
      summaryEntries
        .filter((s) => s.currencyCode !== primarySummary.currencyCode)
        .sort((a, b) => b.count - a.count || a.currencyCode.localeCompare(b.currencyCode)),
    [summaryEntries, primarySummary.currencyCode]
  );

  const totalReceiptCount = useMemo(
    () => summaryEntries.reduce((acc, s) => acc + s.receiptCount, 0),
    [summaryEntries]
  );

  const openAddModal = useCallback(
    (opts?: { contractorPreset?: boolean }) => {
      const contractorPreset = Boolean(opts?.contractorPreset);
      setEditing(null);
      setFormDate(localToday());
      setFormVendor('');
      setFormAmount('');
      setFormTax('0');
      setFormCurrency(primarySummary.currencyCode || defaultCurrency || 'USD');
      setFormCategory(
        contractorPreset ? 'Contractors & Freelancers' : DEFAULT_EXPENSE_CATEGORY
      );
      setFormDescription('');
      setFormBillable(false);
      setFormIsContractorPayment(contractorPreset);
      setFormDeductibility('yes');
      setFormClientId('');
      setFormReceiptFile(null);
      setModalError(null);
      setModalOpen(true);
    },
    [primarySummary.currencyCode, defaultCurrency]
  );

  const openEditModal = (exp: ExpenseItem) => {
    setEditing(exp);
    setFormDate(exp.expenseDate);
    setFormVendor(exp.vendor);
    setFormAmount(String(exp.amount));
    setFormTax(String(exp.tax));
    setFormCurrency(exp.currencyCode);
    setFormCategory(exp.category);
    setFormDescription(exp.description);
    setFormBillable(exp.isBillable);
    setFormIsContractorPayment(Boolean(exp.isContractorPayment));
    setFormDeductibility(exp.deductibility ?? 'yes');
    setFormClientId(exp.clientId || '');
    setFormReceiptFile(null);
    setModalError(null);
    setModalOpen(true);
  };

  const handleToggleContractor = (next: boolean) => {
    setFormIsContractorPayment(next);
    setFormCategory((prev) =>
      resolveContractorCategorySuggestion(next, Boolean(editing), prev)
    );
  };

  const isEditingRebilled = Boolean(editing?.rebilledInvoiceId);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError(null);
    const amountNum = Number(formAmount);
    const taxNum = Number(formTax || '0');
    if (!isEditingRebilled) {
      if (!Number.isFinite(amountNum) || amountNum <= 0) {
        setModalError('Enter a valid expense amount greater than 0.');
        return;
      }
      if (Number.isFinite(taxNum) && taxNum > amountNum) {
        setModalError('Tax paid cannot exceed total expense amount.');
        return;
      }
    }
    setSaving(true);
    try {
      const payload = buildExpenseSavePayload({
        isEditingRebilled,
        expenseDate: formDate,
        vendor: formVendor,
        category: formCategory,
        description: formDescription,
        currencyCode: formCurrency,
        amount: amountNum,
        tax: taxNum,
        isBillable: formBillable,
        isContractorPayment: formIsContractorPayment,
        deductibility: formDeductibility,
        clientId: formClientId,
      });
      const isCreate = !editing;
      const url = editing ? `/api/v1/expenses/${encodeURIComponent(editing.id)}` : '/api/v1/expenses';
      const res = await fetch(url, {
        method: editing ? 'PATCH' : 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as { expense?: ExpenseItem; message?: string };
      if (!res.ok || !json.expense) {
        throw new Error(json.message || 'Could not save expense.');
      }

      if (isCreate) {
        setEditing(json.expense);
      }

      if (formReceiptFile) {
        const fd = new FormData();
        fd.append('file', formReceiptFile);
        const recRes = await fetch(`/api/v1/expenses/${encodeURIComponent(json.expense.id)}/receipt`, {
          method: 'POST',
          credentials: 'same-origin',
          body: fd,
        });
        if (!recRes.ok) {
          if (isCreate) await loadData();
          const rj = (await recRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(rj.message || 'Expense saved, but receipt upload failed.');
        }
      }

      setModalOpen(false);
      await loadData();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not save expense.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteReceipt = async () => {
    if (!editing?.id || !editing.hasReceipt || deletingReceipt || saving) return;
    setModalError(null);
    setDeletingReceipt(true);
    try {
      const res = await fetch(`/api/v1/expenses/${encodeURIComponent(editing.id)}/receipt`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(j.message || 'Could not remove receipt.');
      }
      setEditing((prev) =>
        prev && prev.id === editing.id
          ? { ...prev, hasReceipt: false, receiptFileName: null }
          : prev
      );
      setFormReceiptFile(null);
      await loadData();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not remove receipt.');
    } finally {
      setDeletingReceipt(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setError(null);
    try {
      const res = await fetch(`/api/v1/expenses/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(j.message || 'Could not delete expense.');
      }
      setConfirmDeleteId(null);
      setSelectedIds((prev) => prev.filter((x) => x !== id));
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete expense.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleRebill = async () => {
    if (selectedIds.length === 0) return;
    setRebilling(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/expenses/rebill', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expenseIds: selectedIds }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        invoiceId?: string;
        invoiceNumber?: string;
        message?: string;
      };
      if (!res.ok || !json.invoiceId) {
        throw new Error(json.message || 'Could not rebill selected expenses.');
      }
      setSelectedIds([]);
      setNotice({
        text: `Created Draft invoice ${json.invoiceNumber || ''} from selected expenses.`,
        invoiceId: json.invoiceId,
      });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not rebill selected expenses.');
    } finally {
      setRebilling(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  if (authPending) {
    return (
      <div className="py-20 text-center text-xs text-[#4C6255] flex items-center justify-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
        <span>Loading workspace...</span>
      </div>
    );
  }

  if (!authData?.user) {
    return (
      <div className="max-w-md mx-auto my-12 bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center space-y-4">
        <div className="w-11 h-11 mx-auto rounded-2xl bg-[#EFF5F0] border border-[#D4DFD7] flex items-center justify-center">
          <Wallet className="w-5 h-5 text-[#112A1F]" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-bold text-[#0D1912]">Sign in to track Expenses</h1>
        <p className="text-xs text-[#4C6255] leading-relaxed">
          Log deductible costs, attach PDF/image receipts, and bundle everything straight into your CPA ZIP Pack.
        </p>
        <Link
          href="/login?next=/expenses"
          className="inline-flex items-center justify-center px-5 h-10 rounded-full bg-[#112A1F] text-[#9FE870] text-xs font-bold hover:bg-[#1B3E2E]"
        >
          Sign in
        </Link>
      </div>
    );
  }

  if (planLocked) {
    return (
      <div className="max-w-lg mx-auto my-12 bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center space-y-4">
        <div className="w-11 h-11 mx-auto rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center">
          <Lock className="w-5 h-5 text-amber-800" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-bold text-[#0D1912]">Simple Expense &amp; Receipt Log</h1>
        <p className="text-xs text-[#4C6255] leading-relaxed">
          Available on Pro ($15/mo or $12/mo yearly) and Business plans. Log expenses, upload PDF/photo receipts, rebill clients in 1 click, and export everything automatically inside your Tax Prep CPA ZIP Pack.
        </p>
        <Link
          href="/pricing?plan=pro"
          className="inline-flex items-center justify-center px-5 h-10 rounded-full bg-[#112A1F] text-[#9FE870] text-xs font-bold hover:bg-[#1B3E2E]"
        >
          Upgrade to Pro
        </Link>
      </div>
    );
  }

  const maxYear = Math.max(new Date().getFullYear(), new Date().getUTCFullYear());
  const years = [maxYear, maxYear - 1, maxYear - 2];
  const canWriteDraft =
    workspaceRole !== null && hasPermission(workspaceRole, 'invoice:write_draft');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-[-0.02em] text-[#0D1912]">
            Expenses &amp; Receipts
          </h1>
          <p className="text-xs text-[#4C6255] mt-1">
            Track deductible costs and attach receipts — bundled automatically inside your Tax Prep CPA ZIP Pack.
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <select
            aria-label="Tax year"
            value={taxYear}
            onChange={(e) => setTaxYear(Number(e.target.value))}
            className="h-9 py-1.5 leading-5 rounded-lg border border-[#D4DFD7] bg-white px-3 text-xs font-semibold text-[#0D1912]"
          >
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          {canWriteDraft && (
            <button
              type="button"
              onClick={() => openAddModal()}
              className="inline-flex items-center gap-1.5 px-5 h-10 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              <span>Add Expense</span>
            </button>
          )}
        </div>
      </div>

      {/* 3 Volt Ledger KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Total Expenses ({primarySummary.currencyCode})
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0D1912] mt-1">
            {formatCurrency(primarySummary.total, primarySummary.currencyCode, symFor(primarySummary.currencyCode))}
          </p>
          <p className="text-[11px] text-[#4A5D52] mt-0.5">
            {primarySummary.count} {primarySummary.count === 1 ? 'expense' : 'expenses'} logged
            {primarySummary.deductibleTotal !== undefined &&
              primarySummary.deductibleTotal !== primarySummary.total && (
                <>
                  {' '}
                  · Deductible:{' '}
                  {formatCurrency(
                    primarySummary.deductibleTotal,
                    primarySummary.currencyCode,
                    symFor(primarySummary.currencyCode)
                  )}
                </>
              )}
          </p>
          {secondarySummaries.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {secondarySummaries.map((s) => (
                <button
                  key={s.currencyCode}
                  type="button"
                  onClick={() => setCurrencyFilter(s.currencyCode)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EFF5F0] hover:bg-[#DCE9DF] border border-[#D4DFD7] text-[10.5px] font-mono font-semibold text-[#0D1912] cursor-pointer"
                >
                  <span>+ {formatCurrency(s.total, s.currencyCode, symFor(s.currencyCode))}</span>
                  <span className="text-[#4A5D52]">({s.currencyCode})</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Rebillable Unbilled
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#1A6E35] mt-1">
            {formatCurrency(
              primarySummary.billableUnbilled,
              primarySummary.currencyCode,
              symFor(primarySummary.currencyCode)
            )}
          </p>
          <p className="text-[11px] text-[#4A5D52] mt-0.5">
            {primarySummary.billableUnbilledCount} ready to invoice
          </p>
          {secondarySummaries.some((s) => s.billableUnbilledCount > 0) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {secondarySummaries
                .filter((s) => s.billableUnbilledCount > 0)
                .map((s) => (
                  <button
                    key={s.currencyCode}
                    type="button"
                    onClick={() => setCurrencyFilter(s.currencyCode)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#E8F8DC] hover:bg-[#D5F2BF] border border-[#DCE6DF] text-[10.5px] font-mono font-semibold text-[#112A1F] cursor-pointer"
                  >
                    <span>
                      + {formatCurrency(s.billableUnbilled, s.currencyCode, symFor(s.currencyCode))}
                    </span>
                    <span>({s.currencyCode})</span>
                  </button>
                ))}
            </div>
          )}
        </div>
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Receipts Attached
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0D1912] mt-1">
            {totalReceiptCount}
          </p>
          <p className="text-[11px] text-[#4A5D52] mt-0.5">
            {summaryEntries.length > 1
              ? `Across ${summaryEntries.length} currencies · PDF, PNG, JPG & WebP`
              : 'PDF, PNG, JPG & WebP'}
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs">
          {error}
        </div>
      )}

      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center justify-between gap-3">
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <Check className="w-4 h-4 text-emerald-700" aria-hidden="true" />
            {notice.text}
          </span>
          {notice.invoiceId && (
            <Link
              href={`/builder?edit=${encodeURIComponent(notice.invoiceId)}`}
              className="font-bold underline text-[#112A1F] whitespace-nowrap"
            >
              Open Draft Invoice →
            </Link>
          )}
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-white border border-[#D4DFD7] rounded-2xl p-3.5 flex flex-wrap items-center gap-2.5 text-xs">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search vendor or notes..."
            aria-label="Search expenses by vendor or notes"
            className="w-full pl-8 pr-3 py-2 rounded-lg border border-[#D4DFD7] text-xs text-[#0D1912]"
          />
        </div>
        <select
          aria-label="Filter by category"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912]"
        >
          <option value="all">All Categories</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        {(availableCurrencies.length > 1 || currencyFilter !== 'all') && (
          <select
            aria-label="Filter by currency"
            value={currencyFilter}
            onChange={(e) => setCurrencyFilter(e.target.value)}
            className="rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912]"
          >
            <option value="all">All Currencies</option>
            {Array.from(
              new Set([
                ...availableCurrencies,
                ...(currencyFilter !== 'all' ? [currencyFilter] : []),
              ])
            )
              .sort()
              .map((cc) => (
                <option key={cc} value={cc}>
                  {cc}
                </option>
              ))}
          </select>
        )}
        <label className="inline-flex items-center gap-2 px-2 py-1 font-semibold text-[#0D1912] cursor-pointer">
          <input
            type="checkbox"
            checked={billableOnly}
            onChange={(e) => setBillableOnly(e.target.checked)}
            className="rounded border-[#D4DFD7]"
          />
          <span>Billable only</span>
        </label>
        <label className="inline-flex items-center gap-2 px-2 py-1 font-semibold text-[#0D1912] cursor-pointer">
          <input
            type="checkbox"
            checked={contractorOnly}
            onChange={(e) => setContractorOnly(e.target.checked)}
            className="rounded border-[#D4DFD7]"
          />
          <span>Contractors (1099-NEC)</span>
        </label>
      </div>

      {/* Contextual Rebill Bar */}
      {canWriteDraft && selectedIds.length > 0 && (
        <div className="bg-[#112A1F] text-white rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="font-semibold">
            {selectedIds.length} {selectedIds.length === 1 ? 'expense' : 'expenses'} selected
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="px-3 py-1.5 rounded-full text-white/80 hover:text-white cursor-pointer"
            >
              Clear
            </button>
            <button
              type="button"
              disabled={rebilling}
              onClick={() => void handleRebill()}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-[#9FE870] text-[#0B1F16] font-bold hover:bg-[#B1F087] cursor-pointer disabled:opacity-50"
            >
              {rebilling ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Receipt className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>Rebill Selected to Invoice</span>
            </button>
          </div>
        </div>
      )}

      {/* List */}
      <div className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden">
        {loading ? (
          <div className="p-10 text-center text-xs text-[#4C6255]">Loading expenses...</div>
        ) : expenses.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-bold text-[#0D1912]">No expenses logged for {taxYear}</p>
            <p className="text-xs text-[#4C6255]">
              Add your first receipt to track deductions and bundle into your CPA ZIP Pack.
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Cards */}
            <div className="sm:hidden divide-y divide-[#E7EEE9]">
              {expenses.map((exp) => (
                <div key={exp.id} className="p-4 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2">
                      {canWriteDraft && exp.isBillable && !exp.rebilledInvoiceId && (
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(exp.id)}
                          onChange={() => toggleSelect(exp.id)}
                          aria-label={`Select ${exp.vendor}`}
                          className="mt-0.5 rounded"
                        />
                      )}
                      <div>
                        <p className="font-bold text-[#0D1912]">{exp.vendor}</p>
                        <p className="text-[11px] text-[#4C6255]">{exp.expenseDate} · {exp.category}</p>
                      </div>
                    </div>
                    <p className="font-mono font-bold tabular-nums text-[#0D1912]">
                      {formatCurrency(exp.amount, exp.currencyCode, symFor(exp.currencyCode))}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ExpenseRowStatusBadges expense={exp} />
                    {exp.hasReceipt && (
                      <a
                        href={`/api/v1/expenses/${encodeURIComponent(exp.id)}/receipt`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[#1A6E35] font-semibold"
                      >
                        <Paperclip className="w-3 h-3" aria-hidden="true" />
                        <span>Receipt</span>
                      </a>
                    )}
                    {exp.rebilledInvoiceId && (
                      <Link
                        href={`/builder?edit=${encodeURIComponent(exp.rebilledInvoiceId)}`}
                        className="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-semibold"
                      >
                        Rebilled {exp.rebilledInvoiceNumber || ''}
                      </Link>
                    )}
                    {canWriteDraft && (
                      <>
                        <button
                          type="button"
                          onClick={() => openEditModal(exp)}
                          className="text-slate-700 font-semibold ml-auto cursor-pointer"
                        >
                          Edit
                        </button>
                        {!exp.rebilledInvoiceId && (
                          confirmDeleteId === exp.id ? (
                            <button
                              type="button"
                              disabled={deletingId === exp.id}
                              onClick={() => void handleDelete(exp.id)}
                              className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              {deletingId === exp.id ? 'Deleting...' : 'Confirm'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Delete ${exp.vendor}`}
                              onClick={() => setConfirmDeleteId(exp.id)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Table */}
            <div className="hidden sm:block overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                  <tr>
                    <th className="py-3 px-4 w-8" />
                    <th className="py-3 px-3">Date</th>
                    <th className="py-3 px-3">Vendor</th>
                    <th className="py-3 px-3">Category</th>
                    <th className="py-3 px-3">Client / Status</th>
                    <th className="py-3 px-3 text-right">Amount</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFF5F0]">
                  {expenses.map((exp) => (
                    <tr key={exp.id} className="hover:bg-[#F5F8F5]">
                      <td className="py-3 px-4">
                        {canWriteDraft && exp.isBillable && !exp.rebilledInvoiceId ? (
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(exp.id)}
                            onChange={() => toggleSelect(exp.id)}
                            aria-label={`Select ${exp.vendor}`}
                            className="rounded border-[#D4DFD7]"
                          />
                        ) : null}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-[#4C6255] whitespace-nowrap">
                        {exp.expenseDate}
                      </td>
                      <td className="py-3 px-3 font-semibold text-[#0D1912]">
                        <div>{exp.vendor}</div>
                        {exp.description && (
                          <div className="text-[11px] font-normal text-[#4C6255] truncate max-w-[220px]">
                            {exp.description}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3 text-[#4C6255] whitespace-nowrap">{exp.category}</td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {exp.rebilledInvoiceId ? (
                            <Link
                              href={`/builder?edit=${encodeURIComponent(exp.rebilledInvoiceId)}`}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-semibold"
                            >
                              <span>Rebilled {exp.rebilledInvoiceNumber || ''}</span>
                              <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
                            </Link>
                          ) : exp.isBillable ? (
                            <span className="inline-flex px-2 py-0.5 rounded-full bg-[#E8F8DC] border border-[#DCE6DF] text-[#112A1F] text-[10px] font-semibold">
                              Billable{exp.clientName ? ` · ${exp.clientName}` : ''}
                            </span>
                          ) : null}
                          <ExpenseRowStatusBadges expense={exp} />
                          {!exp.rebilledInvoiceId &&
                            !exp.isBillable &&
                            !exp.isContractorPayment &&
                            (!exp.deductibility || exp.deductibility === 'yes') && (
                              <span className="text-slate-400">—</span>
                            )}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right font-mono font-bold tabular-nums text-[#0D1912] whitespace-nowrap">
                        {formatCurrency(exp.amount, exp.currencyCode, symFor(exp.currencyCode))}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          {exp.hasReceipt && (
                            <a
                              href={`/api/v1/expenses/${encodeURIComponent(exp.id)}/receipt`}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={exp.receiptFileName || 'View receipt'}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#D4DFD7] bg-white text-[#1A6E35] hover:bg-[#F5F8F5] text-[11px] font-semibold"
                            >
                              <Paperclip className="w-3 h-3" aria-hidden="true" />
                              <span>Receipt</span>
                            </a>
                          )}
                          {canWriteDraft && (
                            <>
                              <button
                                type="button"
                                onClick={() => openEditModal(exp)}
                                className="px-2 py-1 rounded-lg text-slate-700 hover:bg-slate-100 text-[11px] font-semibold cursor-pointer"
                              >
                                Edit
                              </button>
                              {!exp.rebilledInvoiceId && (
                                confirmDeleteId === exp.id ? (
                                  <button
                                    type="button"
                                    disabled={deletingId === exp.id}
                                    onClick={() => void handleDelete(exp.id)}
                                    className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold cursor-pointer"
                                  >
                                    {deletingId === exp.id ? 'Deleting...' : 'Confirm'}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    aria-label={`Delete ${exp.vendor}`}
                                    onClick={() => setConfirmDeleteId(exp.id)}
                                    className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                  </button>
                                )
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <ExpenseModal
        open={modalOpen}
        editing={editing}
        modalDialogRef={modalDialogRef}
        modalError={modalError}
        formDate={formDate}
        formVendor={formVendor}
        formAmount={formAmount}
        formTax={formTax}
        formCurrency={formCurrency}
        formCategory={formCategory}
        formDescription={formDescription}
        formBillable={formBillable}
        formIsContractorPayment={formIsContractorPayment}
        formDeductibility={formDeductibility}
        formClientId={formClientId}
        formReceiptFile={formReceiptFile}
        clients={clients}
        saving={saving}
        deletingReceipt={deletingReceipt}
        onClose={() => setModalOpen(false)}
        onSubmit={(e) => void handleSave(e)}
        onChangeDate={setFormDate}
        onChangeVendor={setFormVendor}
        onChangeAmount={setFormAmount}
        onChangeTax={setFormTax}
        onChangeCurrency={setFormCurrency}
        onChangeCategory={setFormCategory}
        onChangeDescription={setFormDescription}
        onChangeBillable={setFormBillable}
        onToggleContractor={handleToggleContractor}
        onChangeDeductibility={setFormDeductibility}
        onChangeClientId={setFormClientId}
        onChangeReceiptFile={setFormReceiptFile}
        onDeleteReceipt={() => void handleDeleteReceipt()}
      />
    </div>
  );
}
