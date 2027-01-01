'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Percent,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { formatCurrency } from '../lib/calculations';
import { fromMinorUnits } from '../lib/server/money';
import type { ProgressDrawSummary } from '../lib/server/progressDraws';
import type { Invoice } from '../lib/types';

interface ProgressDrawModalProps {
  open: boolean;
  onClose: () => void;
  sourceQuote: Invoice;
  onCreated: (createdInvoice: Invoice) => void;
}

const QUICK_PERCENTS = [25, 30, 50] as const;

export function ProgressDrawModal({
  open,
  onClose,
  sourceQuote,
  onCreated,
}: ProgressDrawModalProps) {
  if (!open) return null;
  return (
    <ProgressDrawModalContent
      key={sourceQuote.id}
      onClose={onClose}
      sourceQuote={sourceQuote}
      onCreated={onCreated}
    />
  );
}

function ProgressDrawModalContent({
  onClose,
  sourceQuote,
  onCreated,
}: Omit<ProgressDrawModalProps, 'open'>) {
  const [summary, setSummary] = useState<ProgressDrawSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [percentInput, setPercentInput] = useState('30');
  const [label, setLabel] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogA11y(true, onClose, dialogRef);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  useEffect(() => {
    let active = true;
    fetch(`/api/v1/invoices/${encodeURIComponent(sourceQuote.id)}/progress-draw`, {
      cache: 'no-store',
      credentials: 'same-origin',
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as ProgressDrawSummary & {
          message?: string;
        };
        if (!active) return;
        if (!res.ok) {
          throw new Error(body.message || 'Could not load progress draw summary.');
        }
        setSummary(body);
        const remPct = body.remainingPercentBps / 100;
        if (remPct > 0 && remPct < 30) {
          setPercentInput(String(remPct));
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load quote draws.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [sourceQuote.id]);

  const currencyCode = summary?.currencyCode || sourceQuote.currencyCode || 'USD';
  const currencySymbol = summary?.currencySymbol || sourceQuote.currencySymbol || '$';
  const moneyMu = (mu: number) =>
    formatCurrency(fromMinorUnits(mu, currencyCode), currencyCode, currencySymbol);

  const billedPct = summary ? summary.billedPercentBps / 100 : 0;
  const remainingPct = summary ? summary.remainingPercentBps / 100 : 100;
  const parsedPct = Number(percentInput);
  const requestedBps = Math.round(parsedPct * 100);
  const validPct =
    Number.isFinite(parsedPct) &&
    parsedPct >= 0.01 &&
    requestedBps >= 1 &&
    parsedPct <= remainingPct &&
    (!summary || (remainingPct > 0 && summary.remainingTotalMu > 0));
  const estimatedDrawMu =
    summary && validPct
      ? requestedBps === summary.remainingPercentBps
        ? summary.remainingTotalMu
        : Math.round((summary.quoteTotalMu * requestedBps) / 10_000)
      : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validPct || !summary) {
      setError(`Enter a percentage between 0.01% and ${remainingPct.toFixed(2)}%.`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/v1/invoices/${encodeURIComponent(sourceQuote.id)}/progress-draw`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            percent: parsedPct,
            ...(label.trim() ? { label: label.trim() } : {}),
          }),
        }
      );
      const body = (await res.json().catch(() => ({}))) as {
        invoice?: Invoice;
        summary?: ProgressDrawSummary;
        message?: string;
      };
      if (!res.ok || !body.invoice) {
        throw new Error(body.message || 'Could not create progress draw invoice.');
      }
      if (body.summary) setSummary(body.summary);
      onCreated(body.invoice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Draw creation failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="progress-draw-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-[#D4DFD7] rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-4 border-b border-[#E4ECE6] flex items-center justify-between gap-3 shrink-0">
          <div>
            <h2 id="progress-draw-title" className="text-base font-bold text-[#0D1912]">
              Create Progress Draw
            </h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              {sourceQuote.invoiceNumber}
              {sourceQuote.projectTitle ? ` · ${sourceQuote.projectTitle}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close progress draw modal"
            className="p-2 rounded-lg text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-5 overflow-y-auto">
          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-[#4A5D52]">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              Loading draw history…
            </div>
          ) : summary ? (
            <>
              {/* Progress Bar */}
              <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-[#0D1912]">
                  <span>Billed {billedPct.toFixed(billedPct % 1 === 0 ? 0 : 2)}%</span>
                  <span className="font-mono tabular-nums text-[#1A6E35]">
                    Remaining {moneyMu(summary.remainingTotalMu)}
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-[#DCE5DF] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#112A1F] transition-all"
                    style={{ width: `${Math.min(100, billedPct)}%` }}
                  />
                </div>
                <p className="text-[11px] text-[#4A5D52]">
                  Quote total: <strong className="font-mono tabular-nums">{moneyMu(summary.quoteTotalMu)}</strong>
                  {' · '}
                  Billed to date: <strong className="font-mono tabular-nums">{moneyMu(summary.billedTotalMu)}</strong>
                </p>
              </div>

              {/* Prior Draws */}
              {summary.draws.length > 0 && (
                <div className="space-y-1.5">
                  <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
                    Prior Draws ({summary.draws.length})
                  </p>
                  <div className="divide-y divide-[#E4ECE6] rounded-xl border border-[#E4ECE6] bg-[#FBFDFB]">
                    {summary.draws.map((d) => (
                      <div
                        key={d.invoiceId}
                        className="px-3.5 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-mono font-bold text-[#0D1912]">
                            #{d.invoiceNumber}
                          </span>{' '}
                          <span className="text-[#4A5D52]">
                            Draw #{d.drawIndex} ({(d.percentBps / 100).toFixed(d.percentBps % 100 === 0 ? 0 : 2)}%)
                            {d.label ? ` · ${d.label}` : ''}
                          </span>
                        </div>
                        <span className="font-mono font-semibold tabular-nums text-[#0D1912] shrink-0">
                          {moneyMu(d.grandTotalMu)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {summary.fullyConverted ? (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-xs text-emerald-900">
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>This quote has already been fully converted to an invoice.</span>
                </div>
              ) : remainingPct <= 0 || summary.remainingTotalMu <= 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-xs text-emerald-900">
                  <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>100% of this quote has been billed across progress draws.</span>
                </div>
              ) : (
                <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-2">
                      {QUICK_PERCENTS.filter((p) => p < remainingPct).map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setPercentInput(String(p))}
                          className={`rounded-full border px-3 py-1.5 font-mono text-xs font-bold cursor-pointer transition-colors ${
                            Number(percentInput) === p
                              ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                              : 'bg-white border-[#D4DFD7] text-[#0D1912] hover:bg-[#EFF5F0]'
                          }`}
                        >
                          {p}%
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setPercentInput(String(remainingPct))}
                        className={`rounded-full border px-3 py-1.5 font-mono text-xs font-bold cursor-pointer transition-colors ${
                          Number(percentInput) === remainingPct
                            ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                            : 'bg-white border-[#D4DFD7] text-[#0D1912] hover:bg-[#EFF5F0]'
                        }`}
                      >
                        Remaining ({remainingPct.toFixed(remainingPct % 1 === 0 ? 0 : 2)}%)
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      <label className="block text-xs font-semibold text-[#0D1912]">
                        Draw Percentage (%)
                        <div className="relative mt-1">
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            max={remainingPct}
                            value={percentInput}
                            onChange={(e) => setPercentInput(e.target.value)}
                            className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-2 pr-8 text-xs font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                            required
                          />
                          <Percent
                            className="w-3.5 h-3.5 text-[#7A8F82] absolute right-2.5 top-2.5"
                            aria-hidden="true"
                          />
                        </div>
                      </label>

                      <label className="block text-xs font-semibold text-[#0D1912]">
                        Milestone Label (optional)
                        <input
                          type="text"
                          maxLength={120}
                          value={label}
                          onChange={(e) => setLabel(e.target.value)}
                          placeholder="e.g. Deposit, Framing, Final"
                          className="mt-1 w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                        />
                      </label>
                    </div>
                  </div>

                  {validPct && (
                    <div className="rounded-xl bg-[#EBF9E1] border border-[#B7E999] px-4 py-2.5 flex items-center justify-between text-xs text-[#0B1F16]">
                      <span className="font-semibold">
                        Estimated Draw #{summary.draws.length + 1} ({parsedPct}%)
                      </span>
                      <span className="font-mono font-extrabold tabular-nums">
                        {moneyMu(estimatedDrawMu)}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={onClose}
                      className="rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#4A5D52] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={submitting || !validPct}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                    >
                      {submitting && (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      )}
                      Create Draw Invoice
                    </button>
                  </div>
                </form>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
