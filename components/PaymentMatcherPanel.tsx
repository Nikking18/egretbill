'use client';

import { useEffect, useState } from 'react';
import { hasPermission } from '../lib/roles';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  Loader2,
  Mail,
  Undo2,
  Upload,
  XCircle,
} from 'lucide-react';
import { fromMinorUnits } from '../lib/server/money';
import type {
  MatchedDepositItem,
  OpenInvoiceCandidate,
} from '../lib/server/paymentMatcher';

interface MatchApiResponse {
  deposits: MatchedDepositItem[];
  openInvoices: OpenInvoiceCandidate[];
  summary: {
    totalDeposits: number;
    skippedDebitRows: number;
    detectedHeaders: string[];
    exactCount: number;
    splitOrPartialCount: number;
    unmatchedCount: number;
    alreadyAppliedCount: number;
  };
  message?: string;
}

interface ApplyApiResponse {
  batchId: string;
  agentActionId: string | null;
  appliedPaymentCount: number;
  replayedCount: number;
  receiptsSentCount: number;
  receiptsSkippedCount: number;
  invoicesUpdated: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    balanceDueMu: number;
  }>;
  message?: string;
}

function formatMu(mu: number, currencyCode = 'USD'): string {
  const safe = Math.round(Number(mu || 0));
  const val = Number.isSafeInteger(safe) ? fromMinorUnits(safe, currencyCode) : safe / 100;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currencyCode.toUpperCase(),
    }).format(val);
  } catch {
    return `${currencyCode} ${val.toFixed(2)}`;
  }
}

function methodLabel(method: string): string {
  switch (method) {
    case 'interac':
      return 'Interac e-Transfer';
    case 'zelle':
      return 'Zelle';
    case 'ach':
      return 'ACH';
    case 'sepa':
      return 'SEPA';
    case 'paypal':
      return 'PayPal';
    case 'check':
      return 'Check';
    case 'upi':
      return 'UPI';
    default:
      return 'Bank Transfer';
  }
}

function confidenceClass(confidence: number): string {
  if (confidence >= 90) return 'bg-emerald-50 border-emerald-200 text-emerald-800';
  if (confidence >= 70) return 'bg-amber-50 border-amber-200 text-amber-900';
  return 'bg-slate-100 border-slate-200 text-slate-700';
}

export function PaymentMatcherPanel({ onApplied }: { onApplied?: () => void }) {
  const [inputMode, setInputMode] = useState<'csv' | 'deposit_text'>('csv');
  const [content, setContent] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [sendReceipt, setSendReceipt] = useState(true);

  const [matching, setMatching] = useState(false);
  const [applyingKey, setApplyingKey] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [lastBatch, setLastBatch] = useState<{
    agentActionId: string | null;
    summary: string;
    undone: boolean;
    fingerprints: string[];
    previousOpenInvoices: OpenInvoiceCandidate[] | null;
  } | null>(null);

  const [matchResult, setMatchResult] = useState<MatchApiResponse | null>(null);
  const [appliedFps, setAppliedFps] = useState<Record<string, boolean>>({});
  const [ignoredFps, setIgnoredFps] = useState<Record<string, boolean>>({});
  const [manualSelection, setManualSelection] = useState<Record<string, string>>({});
  const [showAlreadyMatched, setShowAlreadyMatched] = useState(false);
  const [workspaceRole, setWorkspaceRole] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/v1/workspace', { cache: 'no-store', credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { role?: string } | null) => {
        if (active && typeof json?.role === 'string') {
          setWorkspaceRole(json.role);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const canManagePayments =
    workspaceRole !== null && hasPermission(workspaceRole, 'invoice:privileged_state');

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 250_000) {
      setError('CSV file is larger than 250 KB. Export a shorter date range and retry.');
      return;
    }
    try {
      const text = await file.text();
      setContent(text);
      setFileName(file.name);
      setError(null);
    } catch {
      setError('Could not read that CSV file.');
    }
  };

  const runMatch = async () => {
    if (content.trim().length < 5) {
      setError(
        inputMode === 'csv'
          ? 'Upload a bank CSV file or paste CSV rows first.'
          : 'Paste an Interac, Zelle, ACH, Wire, or PayPal deposit alert first.'
      );
      return;
    }
    setMatching(true);
    setError(null);
    setLastBatch(null);
    try {
      const res = await fetch('/api/v1/autopilot/reconcile/match', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: inputMode, content: content.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as MatchApiResponse;
      if (!res.ok) {
        throw new Error(body.message || 'Could not match deposits.');
      }
      setMatchResult(body);
      setAppliedFps({});
      setIgnoredFps({});
      setManualSelection({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Matching failed.');
    } finally {
      setMatching(false);
    }
  };

  const applyItems = async (
    key: string,
    items: Array<{
      depositFingerprint: string;
      paidAt: string;
      method: string;
      reference: string;
      notes: string;
      allocations: Array<{ invoiceId: string; amountMu: number }>;
    }>
  ) => {
    if (items.length === 0) return;
    setApplyingKey(key);
    setError(null);
    try {
      const res = await fetch('/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sendReceipt, items }),
      });
      const body = (await res.json().catch(() => ({}))) as ApplyApiResponse;
      if (!res.ok) {
        throw new Error(body.message || 'Could not record matched payments.');
      }
      const prevOpenInvoices = matchResult?.openInvoices ?? null;
      const updatedById = new Map((body.invoicesUpdated ?? []).map((u) => [u.id, u]));
      setMatchResult((prev) => {
        if (!prev) return prev;
        const nextOpenInvoices = prev.openInvoices
          .map((inv) => {
            const upd = updatedById.get(inv.id);
            if (!upd) return inv;
            return {
              ...inv,
              status: upd.status,
              balanceDueMu: upd.balanceDueMu,
            };
          })
          .filter(
            (inv) =>
              inv.balanceDueMu > 0 &&
              inv.status !== 'Paid' &&
              inv.status !== 'Cancelled'
          );
        return {
          ...prev,
          openInvoices: nextOpenInvoices,
        };
      });
      setManualSelection((prev) => {
        const next = { ...prev };
        for (const [fp, invId] of Object.entries(next)) {
          const upd = updatedById.get(invId);
          if (
            upd &&
            (upd.balanceDueMu <= 0 || upd.status === 'Paid' || upd.status === 'Cancelled')
          ) {
            delete next[fp];
          }
        }
        return next;
      });
      const fingerprints = items.map((item) => item.depositFingerprint);
      setAppliedFps((prev) => {
        const next = { ...prev };
        for (const fp of fingerprints) {
          next[fp] = true;
        }
        return next;
      });
      const receiptNote = sendReceipt
        ? ` · ${body.receiptsSentCount} receipt(s) emailed`
        : '';
      setLastBatch({
        agentActionId: body.agentActionId,
        summary: `Applied ${body.appliedPaymentCount} payment(s) across ${body.invoicesUpdated.length} invoice(s)${receiptNote}.`,
        undone: false,
        fingerprints,
        previousOpenInvoices: prevOpenInvoices,
      });
      onApplied?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Apply failed.');
    } finally {
      setApplyingKey(null);
    }
  };

  const handleUndoLastBatch = async () => {
    if (!lastBatch?.agentActionId) return;
    setUndoing(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/autopilot/actions/${lastBatch.agentActionId}/undo`, {
        method: 'POST',
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(body.message || 'Could not undo payment batch.');
      }
      const undoneFingerprints = lastBatch.fingerprints;
      const restoredOpenInvoices = lastBatch.previousOpenInvoices;
      setAppliedFps((prev) => {
        const next = { ...prev };
        for (const fp of undoneFingerprints) {
          delete next[fp];
        }
        return next;
      });
      if (restoredOpenInvoices) {
        setMatchResult((prev) =>
          prev
            ? {
                ...prev,
                openInvoices: restoredOpenInvoices,
              }
            : prev
        );
      }
      setLastBatch({
        agentActionId: null,
        summary: body.message || 'Payment batch reversed and invoices reopened.',
        undone: true,
        fingerprints: [],
        previousOpenInvoices: null,
      });
      onApplied?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Undo failed.');
    } finally {
      setUndoing(false);
    }
  };

  const activeDeposits = (matchResult?.deposits ?? []).filter(
    (d) => !appliedFps[d.deposit.fingerprint] && !ignoredFps[d.deposit.fingerprint]
  );
  const exactItems = activeDeposits.filter((d) => d.bucket === 'exact');
  const splitOrPartialItems = activeDeposits.filter((d) => d.bucket === 'split_or_partial');
  const unmatchedItems = activeDeposits.filter((d) => d.bucket === 'unmatched');
  const alreadyItems = (matchResult?.deposits ?? []).filter(
    (d) => d.bucket === 'already_applied' || appliedFps[d.deposit.fingerprint]
  );

  const openInvoicesByCurrency = (currencyCode: string): OpenInvoiceCandidate[] =>
    (matchResult?.openInvoices ?? []).filter(
      (inv) => inv.currencyCode.toUpperCase() === currencyCode.toUpperCase()
    );

  const confirmAllExact = () => {
    const payload = exactItems
      .filter((item) => item.allocations.length > 0)
      .map((item) => ({
        depositFingerprint: item.deposit.fingerprint,
        paidAt: item.deposit.dateIso,
        method: item.deposit.method,
        reference: item.deposit.reference,
        notes: item.deposit.description.slice(0, 300),
        allocations: item.allocations.map((a) => ({
          invoiceId: a.invoiceId,
          amountMu: a.amountMu,
        })),
      }));
    void applyItems('all_exact', payload);
  };

  const confirmSingle = (item: MatchedDepositItem) => {
    if (item.allocations.length === 0) return;
    void applyItems(item.deposit.fingerprint, [
      {
        depositFingerprint: item.deposit.fingerprint,
        paidAt: item.deposit.dateIso,
        method: item.deposit.method,
        reference: item.deposit.reference,
        notes: item.deposit.description.slice(0, 300),
        allocations: item.allocations.map((a) => ({
          invoiceId: a.invoiceId,
          amountMu: a.amountMu,
        })),
      },
    ]);
  };

  const confirmManual = (item: MatchedDepositItem) => {
    const selectedId = manualSelection[item.deposit.fingerprint];
    if (!selectedId) return;
    const inv = matchResult?.openInvoices.find((i) => i.id === selectedId);
    if (!inv) return;
    const amountMu = Math.min(item.deposit.amountMu, inv.balanceDueMu);
    void applyItems(item.deposit.fingerprint, [
      {
        depositFingerprint: item.deposit.fingerprint,
        paidAt: item.deposit.dateIso,
        method: item.deposit.method,
        reference: item.deposit.reference,
        notes: item.deposit.description.slice(0, 300),
        allocations: [{ invoiceId: inv.id, amountMu }],
      },
    ]);
  };

  return (
    <div className="space-y-6">
      {/* Input Card */}
      <div className="rounded-2xl bg-white border border-[#D4DFD7] p-6 space-y-4 shadow-[0_1px_2px_rgba(13,25,18,0.04)]">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-[#0D1912]">Smart Payment Matching</h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              Upload a bank CSV export or paste Interac, Zelle, ACH, Wire, or PayPal deposit alerts
              to match open invoices automatically.
            </p>
          </div>
          <div className="inline-flex rounded-full bg-[#F5F8F5] border border-[#D4DFD7] p-1 shrink-0">
            <button
              type="button"
              onClick={() => setInputMode('csv')}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold cursor-pointer transition-colors ${
                inputMode === 'csv'
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Upload Bank CSV</span>
            </button>
            <button
              type="button"
              onClick={() => setInputMode('deposit_text')}
              className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold cursor-pointer transition-colors ${
                inputMode === 'deposit_text'
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#4A5D52] hover:text-[#0D1912]'
              }`}
            >
              <Mail className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Paste Deposit Email</span>
            </button>
          </div>
        </div>

        {inputMode === 'csv' && (
          <label className="flex items-center justify-between gap-3 rounded-xl border border-dashed border-[#B7C7BC] bg-[#F8FBF8] hover:border-[#112A1F] px-4 py-3 cursor-pointer transition-colors">
            <div className="flex items-center gap-2.5 text-xs text-[#283B30]">
              <Upload className="w-4 h-4 text-[#112A1F] shrink-0" aria-hidden="true" />
              <span>
                {fileName ? (
                  <>
                    Loaded <strong>{fileName}</strong>
                  </>
                ) : (
                  'Choose a .csv bank export (up to 250 KB / 500 rows; debit rows ignored automatically)'
                )}
              </span>
            </div>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => void handleFileChange(e)}
              className="sr-only"
            />
            <span className="rounded-full bg-white border border-[#D4DFD7] px-3 py-1 text-[11px] font-semibold text-[#0D1912] shrink-0">
              Browse
            </span>
          </label>
        )}

        <textarea
          rows={5}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={
            inputMode === 'csv'
              ? 'Date,Description,Amount\n2026-12-28,"INTERAC E-TRANSFER Maple Corp INV-101",450.00'
              : 'You received $450.00 CAD via Interac e-Transfer\nFrom: Maple Corp\nMessage: Invoice INV-101'
          }
          className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3.5 py-2.5 text-xs font-mono text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
        />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={sendReceipt}
              aria-label="Email PDF payment receipts"
              onClick={() => setSendReceipt((prev) => !prev)}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9FE870] focus-visible:ring-offset-2 ${
                sendReceipt
                  ? 'bg-[#112A1F] border-[#112A1F]'
                  : 'bg-[#DCE5DF] border-[#C5D2C9]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-4 w-4 transform rounded-full transition-transform shadow-xs ${
                  sendReceipt ? 'translate-x-5.5 bg-[#9FE870]' : 'translate-x-1 bg-white'
                }`}
              />
            </button>
            <span className="text-xs font-semibold text-[#0D1912]">
              Email PDF payment receipts
            </span>
          </div>

          <button
            type="button"
            disabled={matching}
            onClick={() => void runMatch()}
            className="inline-flex items-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
          >
            {matching ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            Find Matching Invoices
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900"
        >
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {lastBatch && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-950"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700" aria-hidden="true" />
            <span>{lastBatch.summary}</span>
          </div>
          {canManagePayments && !lastBatch.undone && lastBatch.agentActionId && (
            <button
              type="button"
              disabled={undoing}
              onClick={() => void handleUndoLastBatch()}
              className="inline-flex items-center gap-1.5 rounded-full bg-white border border-emerald-300 hover:bg-emerald-100 px-3 py-1 text-xs font-bold text-emerald-950 cursor-pointer disabled:opacity-50"
            >
              {undoing ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : (
                <Undo2 className="w-3 h-3" aria-hidden="true" />
              )}
              Undo
            </button>
          )}
        </div>
      )}

      {workspaceRole !== null && !canManagePayments && (
        <div
          role="status"
          className="rounded-xl border border-[#D4DFD7] bg-white px-4 py-3 text-xs text-[#4A5D52]"
        >
          View-only access: only Workspace Owners, Admins, and Accountants can confirm or undo
          matched payments.
        </div>
      )}

      {matchResult && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#4A5D52]">
            <span>
              Found <strong className="text-[#0D1912]">{matchResult.summary.totalDeposits}</strong>{' '}
              inbound deposit(s)
              {matchResult.summary.skippedDebitRows > 0
                ? ` · Ignored ${matchResult.summary.skippedDebitRows} debit/negative row(s)`
                : ''}
            </span>
          </div>

          {/* Exact Matches */}
          {exactItems.length > 0 && (
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-[#0D1912]">
                  Exact Matches ({exactItems.length})
                </h3>
                {canManagePayments && (
                  <button
                    type="button"
                    disabled={applyingKey !== null}
                    onClick={confirmAllExact}
                    className="inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] px-4 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    {applyingKey === 'all_exact' && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    Confirm All Exact Matches ({exactItems.length})
                  </button>
                )}
              </div>
              {exactItems.map((item) => (
                <article
                  key={item.deposit.fingerprint}
                  className="rounded-2xl bg-white border border-[#D4DFD7] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-[#0D1912] tabular-nums">
                        {formatMu(item.deposit.amountMu, item.deposit.currencyCode)}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${confidenceClass(
                          item.confidence
                        )}`}
                      >
                        {item.confidence}% exact
                      </span>
                      <span className="rounded-full bg-[#EFF5F0] px-2 py-0.5 text-[10px] font-semibold text-[#112A1F]">
                        {methodLabel(item.deposit.method)}
                      </span>
                      <span className="font-mono text-[11px] text-[#7A8F82]">
                        {item.deposit.dateIso}
                      </span>
                    </div>
                    <p className="text-xs text-[#283B30] truncate">{item.deposit.description}</p>
                    <p className="text-[11px] text-emerald-800 font-medium">
                      {item.reason} →{' '}
                      <strong>
                        {item.allocations.map((a) => a.invoiceNumber).join(' + ')}
                      </strong>
                    </p>
                  </div>
                  {canManagePayments && (
                    <button
                      type="button"
                      disabled={applyingKey !== null}
                      onClick={() => confirmSingle(item)}
                      className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      Confirm
                    </button>
                  )}
                </article>
              ))}
            </section>
          )}

          {/* Split & Partial Matches */}
          {splitOrPartialItems.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-sm font-bold text-[#0D1912]">
                Split &amp; Partial Matches ({splitOrPartialItems.length})
              </h3>
              {splitOrPartialItems.map((item) => (
                <article
                  key={item.deposit.fingerprint}
                  className="rounded-2xl bg-white border border-amber-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm text-[#0D1912] tabular-nums">
                        {formatMu(item.deposit.amountMu, item.deposit.currencyCode)}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${confidenceClass(
                          item.confidence
                        )}`}
                      >
                        {item.matchKind.replaceAll('_', ' ')}
                      </span>
                      <span className="font-mono text-[11px] text-[#7A8F82]">
                        {item.deposit.dateIso}
                      </span>
                    </div>
                    <p className="text-xs text-[#283B30] truncate">{item.deposit.description}</p>
                    <p className="text-[11px] text-amber-900 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {item.reason}
                        {item.matchKind === 'partial' && item.allocations[0]
                          ? ` (${formatMu(item.allocations[0].remainingAfterMu, item.deposit.currencyCode)} left open)`
                          : ''}
                      </span>
                    </p>
                  </div>
                  {canManagePayments && (
                    <button
                      type="button"
                      disabled={applyingKey !== null}
                      onClick={() => confirmSingle(item)}
                      className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-white px-4 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      Confirm
                    </button>
                  )}
                </article>
              ))}
            </section>
          )}

          {/* Unmatched */}
          {unmatchedItems.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-sm font-bold text-[#0D1912]">
                Unmatched ({unmatchedItems.length})
              </h3>
              {unmatchedItems.map((item) => {
                const candidates = openInvoicesByCurrency(item.deposit.currencyCode);
                const selectedId = manualSelection[item.deposit.fingerprint] || '';
                return (
                  <article
                    key={item.deposit.fingerprint}
                    className="rounded-2xl bg-white border border-[#D4DFD7] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm text-[#0D1912] tabular-nums">
                          {formatMu(item.deposit.amountMu, item.deposit.currencyCode)}
                        </span>
                        <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[10px] font-bold uppercase text-slate-700">
                          Unmatched
                        </span>
                        <span className="font-mono text-[11px] text-[#7A8F82]">
                          {item.deposit.dateIso}
                        </span>
                      </div>
                      <p className="text-xs text-[#283B30] truncate">{item.deposit.description}</p>
                    </div>
                    {canManagePayments && (
                      <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto min-w-0 lg:shrink-0">
                        <select
                          value={selectedId}
                          aria-label={`Select invoice for ${item.deposit.description}`}
                          onChange={(e) =>
                            setManualSelection((prev) => ({
                              ...prev,
                              [item.deposit.fingerprint]: e.target.value,
                            }))
                          }
                          className="w-full sm:w-auto max-w-full min-w-0 rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-1.5 text-xs text-[#0D1912]"
                        >
                          <option value="">
                            {candidates.length > 0
                              ? `Pick open ${item.deposit.currencyCode} invoice…`
                              : `No open ${item.deposit.currencyCode} invoices`}
                          </option>
                          {candidates.map((inv) => (
                            <option key={inv.id} value={inv.id}>
                              {inv.invoiceNumber} — {inv.clientName || inv.clientCompany || 'Client'} (
                              {formatMu(inv.balanceDueMu, inv.currencyCode)})
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!selectedId || applyingKey !== null}
                          onClick={() => confirmManual(item)}
                          className="rounded-full bg-[#112A1F] text-[#9FE870] px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-40"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setIgnoredFps((prev) => ({
                              ...prev,
                              [item.deposit.fingerprint]: true,
                            }))
                          }
                          className="rounded-full border border-[#D4DFD7] hover:bg-slate-50 px-3 py-1.5 text-xs font-semibold text-[#4A5D52] cursor-pointer"
                        >
                          Ignore
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </section>
          )}

          {/* Already Matched (collapsible) */}
          {alreadyItems.length > 0 && (
            <section className="rounded-2xl bg-[#F8FBF8] border border-[#DCE5DF] overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAlreadyMatched((v) => !v)}
                className="w-full px-4 py-3 flex items-center justify-between text-xs font-semibold text-[#4A5D52] cursor-pointer"
              >
                <span>Already Matched ({alreadyItems.length})</span>
                {showAlreadyMatched ? (
                  <ChevronUp className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
              {showAlreadyMatched && (
                <div className="divide-y divide-[#E4ECE6] border-t border-[#DCE5DF]">
                  {alreadyItems.map((item) => (
                    <div
                      key={item.deposit.fingerprint}
                      className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs text-[#6B7F73]"
                    >
                      <span className="truncate">{item.deposit.description}</span>
                      <span className="font-mono tabular-nums shrink-0">
                        {formatMu(item.deposit.amountMu, item.deposit.currencyCode)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {matchResult.deposits.length === 0 && (
            <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-8 text-center text-xs text-[#4A5D52]">
              No inbound deposits found in that input. Make sure the header row includes Date and
              Amount (or Credit/Deposit).
            </div>
          )}
        </div>
      )}
    </div>
  );
}
