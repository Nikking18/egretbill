'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FilePlus2,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import {
  calculateLineItemTotal,
  formatCurrency,
  getSecondaryTaxLabel,
} from '../lib/calculations';
import { bpsToPercent, fromMinorUnits } from '../lib/server/money';
import { CURRENCIES, type Invoice, type LineItem } from '../lib/types';

export interface ChangeOrderModalProps {
  open: boolean;
  onClose: () => void;
  sourceDoc: Invoice;
  onApproved: (createdInvoice: Invoice) => void | Promise<void>;
}

interface ChangeOrderDraftResult {
  draft: {
    id: string;
    sourceInvoiceId?: string | null;
    subject?: string;
  };
  preview: {
    extractionMode?: 'llm' | 'deterministic_fallback';
    currencyCode: string;
    taxRatePercent: number;
    taxMode?: 'exclusive' | 'inclusive';
    secondaryTaxRate?: number;
    secondaryTaxLabel?: string;
    secondaryTaxTotalMu?: number;
    reverseCharge?: boolean;
    smallBusinessExempt?: boolean;
    withholdingRateBps?: number;
    withholdingTaxTotalMu?: number;
    netPayableMu?: number;
    lineItems: LineItem[];
    subtotalMu: number;
    taxTotalMu: number;
    grandTotalMu: number;
    statedTotalMu?: number | null;
    statedVsComputedMismatch?: boolean;
  };
}

const MIN_SCOPE_CHARS = 5;
const MAX_SCOPE_CHARS = 6000;

export function ChangeOrderModal({
  open,
  onClose,
  sourceDoc,
  onApproved,
}: ChangeOrderModalProps) {
  const [scopeText, setScopeText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [planRequired, setPlanRequired] = useState(false);
  const [result, setResult] = useState<ChangeOrderDraftResult | null>(null);
  const [supersededDraftId, setSupersededDraftId] = useState<string | null>(null);
  const [prevResetKey, setPrevResetKey] = useState(`${open}:${sourceDoc.id}`);
  const resetKey = `${open}:${sourceDoc.id}`;
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    if (open) {
      setScopeText('');
      setSubmitting(false);
      setApproving(false);
      setError(null);
      setPlanRequired(false);
      setResult(null);
      setSupersededDraftId(null);
    }
  }
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const handleSafeClose = useCallback(() => {
    if (!submitting && !approving) {
      onClose();
    }
  }, [submitting, approving, onClose]);

  useDialogA11y(open, handleSafeClose, dialogRef);

  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  if (!open) return null;

  const activeCurrencyCode = (
    result?.preview.currencyCode ||
    sourceDoc.currencyCode ||
    'USD'
  )
    .trim()
    .toUpperCase();
  const activeCurrencySymbol =
    CURRENCIES.find((c) => c.code === activeCurrencyCode)?.symbol ||
    (activeCurrencyCode === (sourceDoc.currencyCode || '').trim().toUpperCase() &&
    sourceDoc.currencySymbol
      ? sourceDoc.currencySymbol
      : activeCurrencyCode);

  const formatMu = (mu: number) =>
    formatCurrency(
      fromMinorUnits(mu, activeCurrencyCode),
      activeCurrencyCode,
      activeCurrencySymbol
    );

  const trimmedLen = scopeText.trim().length;
  const canSubmit = trimmedLen >= MIN_SCOPE_CHARS && trimmedLen <= MAX_SCOPE_CHARS;

  const handleSubmitScope = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = scopeText.trim();
    if (trimmed.length < MIN_SCOPE_CHARS) {
      setError('Please describe the extra work or scope change (at least 5 characters).');
      return;
    }
    if (trimmed.length > MAX_SCOPE_CHARS) {
      setError('Description must be 6,000 characters or fewer.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setPlanRequired(false);

    try {
      const res = await fetch(
        `/api/v1/invoices/${encodeURIComponent(sourceDoc.id)}/change-order`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            scopeText: trimmed,
            ...(supersededDraftId ? { supersedeDraftId: supersededDraftId } : {}),
          }),
        }
      );
      const body = (await res.json().catch(() => ({}))) as {
        draft?: ChangeOrderDraftResult['draft'];
        preview?: ChangeOrderDraftResult['preview'];
        error?: string;
        code?: string;
        message?: string;
      };

      if (!res.ok || !body.draft || !body.preview) {
        if (
          res.status === 403 &&
          (body.error === 'plan_required' || body.code === 'plan_required')
        ) {
          setPlanRequired(true);
          setError(
            body.message ||
              'Change orders are included on the Pro and Business plans.'
          );
          return;
        }
        throw new Error(body.message || 'Could not create Change Order draft.');
      }

      setResult({ draft: body.draft, preview: body.preview });
      setSupersededDraftId(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not create Change Order draft.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleApproveAsDraft = async () => {
    if (!result?.draft?.id || approving) return;
    setApproving(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/v1/autopilot/drafts/${encodeURIComponent(result.draft.id)}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ queueSendWithCancelWindow: false }),
        }
      );
      const body = (await res.json().catch(() => ({}))) as {
        invoice?: Invoice;
        message?: string;
      };
      if (!res.ok || !body.invoice) {
        throw new Error(body.message || 'Could not approve Change Order draft.');
      }
      await onApproved(body.invoice);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not approve Change Order draft.'
      );
    } finally {
      setApproving(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="change-order-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting && !approving) {
          onClose();
        }
      }}
    >
      <div className="bg-white border border-[#D4DFD7] rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-4 border-b border-[#E4ECE6] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#EFF5F0] border border-[#D4DFD7] text-[#112A1F] flex items-center justify-center shrink-0 mt-0.5">
              <FilePlus2 className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="change-order-title" className="text-base font-bold text-[#0D1912]">
                Add Change Order
              </h2>
              <p className="text-xs text-[#4A5D52] mt-0.5 truncate">
                #{sourceDoc.invoiceNumber} · {sourceDoc.clientName || 'Client'} ·{' '}
                {activeCurrencyCode}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting || approving}
            aria-label="Close change order modal"
            className="p-2 rounded-lg text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912] cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {planRequired ? (
            <div
              role="alert"
              className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <Sparkles className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="font-bold text-amber-950">Upgrade to Pro for Change Orders</p>
                  <p className="leading-relaxed text-amber-900">
                    {error ||
                      'Change Orders let you bill extra work separately without altering your original quote or prior progress draws. Upgrade to Pro to unlock Change Orders.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full border border-amber-300 bg-white hover:bg-amber-100/60 px-3.5 py-1.5 text-xs font-semibold text-amber-900 cursor-pointer"
                >
                  Cancel
                </button>
                <Link
                  href="/pricing?plan=pro"
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-1.5 text-xs font-bold"
                >
                  <span>Upgrade to Pro</span>
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          ) : (
            error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )
          )}

          {!result ? (
            <form onSubmit={(e) => void handleSubmitScope(e)} className="space-y-4">
              <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] px-3.5 py-2.5 text-xs text-[#4A5D52] leading-relaxed">
                Your original quote, invoice, and any prior progress draws stay untouched.
                Describe the added scope below and EgretBill will prepare a separate Change
                Order draft for you to review.
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="change-order-scope-input"
                  className="block text-xs font-semibold text-[#0D1912]"
                >
                  Extra work or scope change
                </label>
                <textarea
                  id="change-order-scope-input"
                  rows={5}
                  minLength={MIN_SCOPE_CHARS}
                  maxLength={MAX_SCOPE_CHARS}
                  value={scopeText}
                  onChange={(e) => setScopeText(e.target.value)}
                  placeholder="e.g. Add hallway lighting installation: 6 hours at $95/hr plus $180 fixture allowance"
                  className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3.5 py-2.5 text-xs text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#9FE870] focus:border-[#112A1F]"
                />
                <div className="flex items-center justify-between text-[11px] text-[#4A5D52]">
                  <span>Minimum 5 characters</span>
                  <span className="font-mono tabular-nums">
                    {scopeText.length.toLocaleString()} / {MAX_SCOPE_CHARS.toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={submitting}
                  className="rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#4A5D52] cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !canSubmit}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                >
                  {submitting && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  )}
                  <span>{submitting ? 'Drafting...' : 'Create Change Order Draft'}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" aria-hidden="true" />
                  <span>
                    Change Order draft ready. Review the line items below before approving.
                  </span>
                </div>
                {result.preview.extractionMode === 'deterministic_fallback' && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-white border border-emerald-300 text-[10px] font-semibold text-emerald-900">
                    Deterministic fallback parser
                  </span>
                )}
              </div>

              {result.preview.statedVsComputedMismatch && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
                  <span>
                    Math mismatch detected:{' '}
                    {typeof result.preview.statedTotalMu === 'number'
                      ? `your scope text stated ${formatMu(result.preview.statedTotalMu)}, while computed line items total ${formatMu(result.preview.grandTotalMu)}.`
                      : `the stated total in your scope text does not match the computed total (${formatMu(result.preview.grandTotalMu)}).`}{' '}
                    Review carefully or open in Autopilot before sending.
                  </span>
                </div>
              )}

              <div className="rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] overflow-hidden">
                <div className="px-3.5 py-2 bg-[#F5F8F5] border-b border-[#E4ECE6] flex items-center justify-between text-[11px] font-bold uppercase tracking-wide text-[#4A5D52]">
                  <span>Parsed Line Items</span>
                  <span>{result.preview.lineItems.length} item{result.preview.lineItems.length === 1 ? '' : 's'}</span>
                </div>
                {result.preview.lineItems.length === 0 ? (
                  <p className="px-3.5 py-3 text-xs text-[#4A5D52]">
                    No line items detected. Open in Autopilot to refine before sending.
                  </p>
                ) : (
                  <div className="divide-y divide-[#E4ECE6]">
                    {result.preview.lineItems.map((li, idx) => {
                      const lineAmount = calculateLineItemTotal(li, activeCurrencyCode);
                      return (
                        <div
                          key={li.id || `co-li-${idx}`}
                          className="px-3.5 py-2.5 flex items-start justify-between gap-3 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-[#0D1912] break-words">
                              {li.description}
                            </p>
                            <p className="text-[11px] text-[#4A5D52] font-mono tabular-nums mt-0.5">
                              {li.quantity} {li.unitType || 'item'} ×{' '}
                              {formatCurrency(
                                li.unitPrice || 0,
                                activeCurrencyCode,
                                activeCurrencySymbol
                              )}
                            </p>
                          </div>
                          <span className="font-mono font-semibold tabular-nums text-[#0D1912] shrink-0">
                            {formatCurrency(
                              lineAmount,
                              activeCurrencyCode,
                              activeCurrencySymbol
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="px-3.5 py-3 bg-[#F5F8F5] border-t border-[#E4ECE6] space-y-1 text-xs">
                  <div className="flex items-center justify-between text-[#4A5D52]">
                    <span>Subtotal</span>
                    <span className="font-mono tabular-nums">
                      {formatMu(result.preview.subtotalMu)}
                    </span>
                  </div>
                  {result.preview.reverseCharge ? (
                    <div className="flex items-center justify-between text-[#4A5D52]">
                      <span>Tax (Reverse charge — VAT payable by recipient)</span>
                      <span className="font-mono tabular-nums">{formatMu(0)}</span>
                    </div>
                  ) : result.preview.smallBusinessExempt ? (
                    <div className="flex items-center justify-between text-[#4A5D52]">
                      <span>Tax (Small business exempt)</span>
                      <span className="font-mono tabular-nums">{formatMu(0)}</span>
                    </div>
                  ) : (
                    <>
                      {result.preview.taxTotalMu > 0 && (
                        <div className="flex items-center justify-between text-[#4A5D52]">
                          <span>
                            Tax ({result.preview.taxRatePercent}%
                            {result.preview.taxMode === 'inclusive' ? ' incl.' : ''})
                          </span>
                          <span className="font-mono tabular-nums">
                            {formatMu(result.preview.taxTotalMu)}
                          </span>
                        </div>
                      )}
                      {(result.preview.secondaryTaxTotalMu ?? 0) > 0 && (
                        <div className="flex items-center justify-between text-[#4A5D52]">
                          <span>
                            {getSecondaryTaxLabel(result.preview.secondaryTaxLabel)} (
                            {result.preview.secondaryTaxRate ?? 0}%
                            {result.preview.taxMode === 'inclusive' ? ' incl.' : ''})
                          </span>
                          <span className="font-mono tabular-nums">
                            {formatMu(result.preview.secondaryTaxTotalMu ?? 0)}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                  <div className="flex items-center justify-between font-bold text-[#0D1912] pt-1 border-t border-[#D4DFD7]">
                    <span>Change Order Total</span>
                    <span className="font-mono tabular-nums text-sm">
                      {formatMu(result.preview.grandTotalMu)}
                    </span>
                  </div>
                  {(result.preview.withholdingTaxTotalMu ?? 0) > 0 &&
                    typeof result.preview.netPayableMu === 'number' && (
                      <>
                        <div className="flex items-center justify-between text-[#4A5D52]">
                          <span>
                            Withholding Tax (-
                            {bpsToPercent(result.preview.withholdingRateBps ?? 0)}%)
                          </span>
                          <span className="font-mono tabular-nums">
                            -{formatMu(result.preview.withholdingTaxTotalMu ?? 0)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between font-semibold text-[#0D1912]">
                          <span>Net Payable</span>
                          <span className="font-mono tabular-nums">
                            {formatMu(result.preview.netPayableMu)}
                          </span>
                        </div>
                      </>
                    )}
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  disabled={approving}
                  onClick={() => {
                    setSupersededDraftId(result.draft.id);
                    setResult(null);
                    setError(null);
                  }}
                  className="inline-flex items-center justify-center gap-1.5 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#4A5D52] cursor-pointer disabled:opacity-50 transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Edit Scope</span>
                </button>
                <div className="flex flex-col sm:flex-row sm:items-center justify-end gap-2">
                  <Link
                    href="/autopilot?tab=drafts"
                    className="inline-flex items-center justify-center gap-1.5 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#0D1912] transition-colors"
                  >
                    <span>Review in Autopilot</span>
                    <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                  </Link>
                  <button
                    type="button"
                    disabled={approving || result.preview.lineItems.length === 0}
                    onClick={() => void handleApproveAsDraft()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    {approving && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    <span>
                      {approving ? 'Creating Draft Invoice...' : 'Approve as Draft Invoice'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
