'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  FileText,
  Loader2,
  MessageSquareWarning,
} from 'lucide-react';

type ActiveAction = 'none' | 'snooze' | 'w9' | 'dispute';

export interface PublicClientActionsCardProps {
  token: string;
  initialAction?: string | null;
  actionSig?: string | null;
  actionSigStatus?: 'valid' | 'expired' | 'invalid' | null;
  defaultPayDate: string;
  minPayDate: string;
  maxPayDate: string;
}

export function PublicClientActionsCard({
  token,
  initialAction,
  actionSig,
  actionSigStatus,
  defaultPayDate,
  minPayDate,
  maxPayDate,
}: PublicClientActionsCardProps) {
  const normalizedInit: ActiveAction =
    initialAction === 'snooze' || initialAction === 'w9' || initialAction === 'dispute'
      ? initialAction
      : 'none';

  const [active, setActive] = useState<ActiveAction>(normalizedInit);
  const [payDate, setPayDate] = useState<string>(defaultPayDate);
  const [note, setNote] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [statementUrl, setStatementUrl] = useState<string | null>(null);

  const submitAction = async (
    payload: Record<string, unknown>
  ): Promise<void> => {
    setBusy(true);
    setError(null);
    setResultMessage(null);
    try {
      const res = await fetch(`/api/i/${encodeURIComponent(token)}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          ...(actionSig && initialAction === (payload.action === 'request_w9' ? 'w9' : payload.action)
            ? { sig: actionSig }
            : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        message?: string;
        statementUrl?: string | null;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.message || 'Unable to submit right now. Please try again.');
      }
      setResultMessage(json.message || 'Updated successfully.');
      if (json.statementUrl) setStatementUrl(json.statementUrl);
      setNote('');
      setReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      id="client-actions"
      aria-label="Quick client invoice actions"
      className="no-print bg-white border border-slate-200 rounded-xl p-4 sm:p-5 shadow-2xs space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-bold text-slate-900">Need more time or have a question?</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setActive(active === 'snooze' ? 'none' : 'snooze');
              setError(null);
              setResultMessage(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
              active === 'snooze'
                ? 'bg-[#112A1F] text-[#9FE870] border-[#112A1F]'
                : 'bg-slate-50 hover:bg-slate-100 text-slate-800 border-slate-300'
            }`}
          >
            <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Pick a Pay Date</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActive(active === 'w9' ? 'none' : 'w9');
              setError(null);
              setResultMessage(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
              active === 'w9'
                ? 'bg-[#112A1F] text-[#9FE870] border-[#112A1F]'
                : 'bg-slate-50 hover:bg-slate-100 text-slate-800 border-slate-300'
            }`}
          >
            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Request W-9 / Statement</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActive(active === 'dispute' ? 'none' : 'dispute');
              setError(null);
              setResultMessage(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors cursor-pointer ${
              active === 'dispute'
                ? 'bg-rose-700 text-white border-rose-700'
                : 'bg-rose-50 hover:bg-rose-100 text-rose-900 border-rose-200'
            }`}
          >
            <MessageSquareWarning className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Question / Dispute</span>
          </button>
        </div>
      </div>

      {!resultMessage && (actionSigStatus === 'expired' || actionSigStatus === 'invalid') && (
        <div
          role="status"
          className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-950 flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
          <span>
            {actionSigStatus === 'expired'
              ? 'This quick-action link has expired, but you can still submit below.'
              : 'This quick-action link is no longer valid, but you can still submit below.'}
          </span>
        </div>
      )}

      {error && (
        <div role="alert" className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-900 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {resultMessage && (
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" aria-hidden="true" />
            <span className="font-medium">{resultMessage}</span>
          </div>
          {statementUrl && (
            <Link
              href={statementUrl}
              className="inline-flex items-center gap-1 px-3 py-1 bg-[#112A1F] text-[#9FE870] rounded-lg font-semibold"
            >
              Open Statement
            </Link>
          )}
        </div>
      )}

      {active === 'snooze' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitAction({ action: 'snooze', payDate, note });
          }}
          className="pt-2 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-12 gap-3 items-end"
        >
          <div className="sm:col-span-4">
            <label htmlFor="client-pay-date" className="block text-[11px] font-semibold text-slate-700 mb-1">
              Scheduled Payment Date
            </label>
            <input
              id="client-pay-date"
              type="date"
              required
              min={minPayDate}
              max={maxPayDate}
              value={payDate}
              onChange={(e) => setPayDate(e.target.value)}
              className="w-full h-9 px-2.5 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white"
            />
          </div>
          <div className="sm:col-span-5">
            <label htmlFor="client-pay-note" className="block text-[11px] font-semibold text-slate-700 mb-1">
              Optional Note
            </label>
            <input
              id="client-pay-note"
              type="text"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Queued in Friday ACH batch"
              className="w-full h-9 px-2.5 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white"
            />
          </div>
          <div className="sm:col-span-3">
            <button
              type="submit"
              disabled={busy}
              className="w-full h-9 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold cursor-pointer disabled:opacity-60"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
              <span>Confirm Date</span>
            </button>
          </div>
        </form>
      )}

      {active === 'w9' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitAction({ action: 'request_w9', note });
          }}
          className="pt-2 border-t border-slate-100 flex flex-col sm:flex-row gap-3 items-stretch sm:items-end"
        >
          <div className="flex-1">
            <label htmlFor="client-w9-note" className="block text-[11px] font-semibold text-slate-700 mb-1">
              Request W-9 or Account Statement (optional note)
            </label>
            <input
              id="client-w9-note"
              type="text"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Please send signed W-9 for vendor onboarding"
              className="w-full h-9 px-2.5 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="h-9 px-4 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold cursor-pointer disabled:opacity-60"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>Send Request</span>
          </button>
        </form>
      )}

      {active === 'dispute' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitAction({ action: 'dispute', reason });
          }}
          className="pt-2 border-t border-slate-100 space-y-2.5"
        >
          <div>
            <label htmlFor="client-dispute-reason" className="block text-[11px] font-semibold text-slate-700 mb-1">
              Describe your question or dispute (pauses automated reminders immediately)
            </label>
            <textarea
              id="client-dispute-reason"
              required
              minLength={3}
              maxLength={1000}
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Line item 2 shows 10 hours instead of 8 hours."
              className="w-full px-2.5 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 bg-white"
            />
          </div>
          <button
            type="submit"
            disabled={busy || reason.trim().length < 3}
            className="h-9 px-4 inline-flex items-center justify-center gap-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>Submit &amp; Pause Reminders</span>
          </button>
        </form>
      )}
    </section>
  );
}
