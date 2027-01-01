'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Clock,
  ExternalLink,
  Loader2,
  Lock,
  Play,
  Square,
  Trash2,
} from 'lucide-react';
import { formatCurrency, localToday } from '../lib/calculations';
import { getEntitlements, type Plan } from '../lib/entitlements';
import { hasPermission } from '../lib/roles';
import { currencyMinorDigits } from '../lib/server/money';
import { CURRENCIES } from '../lib/types';
import { useAuthBridge } from './AuthBridgeProvider';

interface TimeEntryItem {
  id: string;
  entryDate: string;
  startedAt: string | null;
  endedAt: string | null;
  isRunning: boolean;
  durationMinutes: number;
  durationLabel: string;
  hourlyRate: number;
  amount: number;
  currencyCode: string;
  projectName: string;
  description: string;
  isBillable: boolean;
  clientId: string | null;
  clientName: string | null;
  billedInvoiceId: string | null;
  billedInvoiceNumber: string | null;
}

interface UnbilledClientGroup {
  clientId: string;
  clientName: string;
  currencyCode: string;
  totalMinutes: number;
  amount: number;
  entryIds: string[];
}

interface UnbilledCurrencyGroup {
  currencyCode: string;
  minutes: number;
  amount: number;
}

interface ClientOption {
  id: string;
  name: string;
}

function symFor(code: string): string {
  return CURRENCIES.find((c) => c.code === code)?.symbol || '$';
}

function fmtMinutes(totalMinutes: number): string {
  const safe = Math.max(0, Math.round(totalMinutes || 0));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function fmtElapsed(startedAtIso: string, nowMs: number): string {
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return '00:00:00';
  const secs = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hh = String(Math.floor(secs / 3600)).padStart(2, '0');
  const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function TimeTrackerClient() {
  const { data: authData, isPending: authPending } = useAuthBridge();
  const [loading, setLoading] = useState(true);
  const [planLocked, setPlanLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; invoiceId?: string } | null>(null);

  const [entries, setEntries] = useState<TimeEntryItem[]>([]);
  const [runningTimer, setRunningTimer] = useState<TimeEntryItem | null>(null);
  const [unbilledByClient, setUnbilledByClient] = useState<UnbilledClientGroup[]>([]);
  const [lastRateByClient, setLastRateByClient] = useState<
    Record<string, { hourlyRate: number; currencyCode: string }>
  >({});
  const [summary, setSummary] = useState<{
    unbilledMinutes: number;
    unbilledValue: number;
    currencyCode: string;
    billedThisMonthMinutes: number;
    unbilledByCurrency?: UnbilledCurrencyGroup[];
  }>({
    unbilledMinutes: 0,
    unbilledValue: 0,
    currencyCode: 'USD',
    billedThisMonthMinutes: 0,
    unbilledByCurrency: [],
  });
  const [entitledChecked, setEntitledChecked] = useState(false);
  const [workspaceRole, setWorkspaceRole] = useState<string | null>(null);
  const [clients, setClients] = useState<ClientOption[]>([]);

  const [statusFilter, setStatusFilter] = useState<'unbilled' | 'billed' | 'all'>('unbilled');
  const [clientFilter, setClientFilter] = useState('all');
  const [entryTab, setEntryTab] = useState<'timer' | 'manual'>('timer');
  const [groupByMode, setGroupByMode] = useState<'detailed' | 'by_project'>('detailed');

  // Shared Entry Form
  const [formDate, setFormDate] = useState(() => localToday());
  const [formDuration, setFormDuration] = useState('');
  const [formClientId, setFormClientId] = useState('');
  const [formProject, setFormProject] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formRate, setFormRate] = useState('');
  const [formCurrency, setFormCurrency] = useState('USD');
  const [formBillable, setFormBillable] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [convertingKey, setConvertingKey] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!runningTimer?.startedAt) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [runningTimer?.startedAt]);

  const applyTimeResponse = useCallback(
    (json: {
      entries?: TimeEntryItem[];
      runningTimer?: TimeEntryItem | null;
      unbilledByClient?: UnbilledClientGroup[];
      lastRateByClient?: Record<string, { hourlyRate: number; currencyCode: string }>;
      summary?: {
        unbilledMinutes: number;
        unbilledValue: number;
        currencyCode: string;
        billedThisMonthMinutes: number;
        unbilledByCurrency?: UnbilledCurrencyGroup[];
      };
    }) => {
      setEntries(json.entries ?? []);
      setRunningTimer(json.runningTimer ?? null);
      setUnbilledByClient(json.unbilledByClient ?? []);
      setLastRateByClient(json.lastRateByClient ?? {});
      if (json.summary) setSummary(json.summary);
    },
    []
  );

  const reload = useCallback(async () => {
    if (!authData?.user || planLocked) return;
    const qs = new URLSearchParams({ status: statusFilter });
    if (clientFilter !== 'all') qs.set('clientId', clientFilter);
    const [timeRes, cliRes] = await Promise.all([
      fetch(`/api/v1/time?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' }),
      fetch('/api/v1/clients', { cache: 'no-store', credentials: 'same-origin' }),
    ]);
    if (timeRes.status === 403) {
      setPlanLocked(true);
      return;
    }
    if (!timeRes.ok) {
      const j = (await timeRes.json().catch(() => ({}))) as { message?: string };
      throw new Error(j.message || 'Could not load time log.');
    }
    const timeJson = await timeRes.json();
    applyTimeResponse(timeJson);
    if (cliRes.ok) {
      const cJson = (await cliRes.json()) as { clients?: ClientOption[] };
      setClients(cJson.clients ?? []);
    }
  }, [authData?.user, planLocked, statusFilter, clientFilter, applyTimeResponse]);

  useEffect(() => {
    if (authPending || !authData?.user) return;
    let active = true;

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
              setWorkspaceRole(wsJson.role);
            }
            setEntitledChecked(true);
            if (wsJson.effectivePlan && !getEntitlements(wsJson.effectivePlan).timeTracking) {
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

        const qs = new URLSearchParams({ status: statusFilter });
        if (clientFilter !== 'all') qs.set('clientId', clientFilter);

        const [timeRes, cliRes] = await Promise.all([
          fetch(`/api/v1/time?${qs.toString()}`, { cache: 'no-store', credentials: 'same-origin' }),
          fetch('/api/v1/clients', { cache: 'no-store', credentials: 'same-origin' }),
        ]);
        if (!active) return;
        if (timeRes.status === 403) {
          setPlanLocked(true);
          return;
        }
        if (!timeRes.ok) {
          const j = (await timeRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(j.message || 'Could not load time log.');
        }
        const timeJson = await timeRes.json();
        if (!active) return;
        setPlanLocked(false);
        setError(null);
        applyTimeResponse(timeJson);
        if (cliRes.ok) {
          const cJson = (await cliRes.json()) as { clients?: ClientOption[] };
          if (active) setClients(cJson.clients ?? []);
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Could not load time log.');
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [authPending, authData?.user, entitledChecked, planLocked, statusFilter, clientFilter, applyTimeResponse]);

  const handleClientPick = (nextClientId: string) => {
    setFormClientId(nextClientId);
    const saved = lastRateByClient[nextClientId];
    if (saved) {
      setFormRate(String(saved.hourlyRate));
      setFormCurrency(saved.currencyCode);
    }
  };

  const handleStartTimer = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/v1/time', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'timer',
          clientId: formClientId || null,
          projectName: formProject.trim(),
          description: formDescription.trim(),
          hourlyRate: Number(formRate || 0),
          currencyCode: formCurrency,
          isBillable: formBillable,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(json.message || 'Could not start timer.');
      setNowMs(Date.now());
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start timer.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStopTimer = async () => {
    if (!runningTimer) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/time/${encodeURIComponent(runningTimer.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        if (res.status === 409) {
          await reload().catch(() => {});
        }
        throw new Error(json.message || 'Could not stop timer.');
      }
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not stop timer.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogManual = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/v1/time', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'manual',
          entryDate: formDate,
          duration: formDuration.trim(),
          clientId: formClientId || null,
          projectName: formProject.trim(),
          description: formDescription.trim(),
          hourlyRate: Number(formRate || 0),
          currencyCode: formCurrency,
          isBillable: formBillable,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(json.message || 'Could not log hours.');
      setFormDuration('');
      setFormDescription('');
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not log hours.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConvertGroup = async (group: UnbilledClientGroup) => {
    const key = `${group.clientId}::${group.currencyCode}`;
    setConvertingKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/time/convert', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entryIds: group.entryIds,
          groupBy: groupByMode,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        invoiceId?: string;
        invoiceNumber?: string;
        message?: string;
      };
      if (!res.ok || !json.invoiceId) {
        if (res.status === 409) {
          await reload().catch(() => {});
        }
        throw new Error(json.message || 'Could not convert hours to invoice.');
      }
      setNotice({
        text: `Created Draft invoice ${json.invoiceNumber || ''} for ${group.clientName}.`,
        invoiceId: json.invoiceId,
      });
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not convert hours to invoice.');
    } finally {
      setConvertingKey(null);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/v1/time/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { message?: string };
        if (res.status === 409) {
          await reload().catch(() => {});
        }
        throw new Error(j.message || 'Could not delete entry.');
      }
      setConfirmDeleteId(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete entry.');
    }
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
          <Clock className="w-5 h-5 text-[#112A1F]" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-bold text-[#0D1912]">Sign in to track billable hours</h1>
        <p className="text-xs text-[#4C6255] leading-relaxed">
          Start a live timer or log hours manually, then turn unbilled work into a clean Draft invoice in one click.
        </p>
        <Link
          href="/login?next=/time"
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
        <h1 className="text-lg font-bold text-[#0D1912]">Optional Time Tracker → 1-Click Invoice</h1>
        <p className="text-xs text-[#4C6255] leading-relaxed">
          Included on Pro ($15/mo or $12/mo yearly) and Business plans. Track live or manual hours by client and convert unbilled work into an invoice in one tap.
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

  const rateMinorDigits = currencyMinorDigits(formCurrency);
  const rateStep = rateMinorDigits === 0 ? '1' : rateMinorDigits === 3 ? '0.001' : '0.01';
  const canWriteDraft =
    workspaceRole !== null && hasPermission(workspaceRole, 'invoice:write_draft');

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-[-0.02em] text-[#0D1912]">
          Time Tracker
        </h1>
        <p className="text-xs text-[#4C6255] mt-1">
          Track billable hours and turn them into an invoice in one click.
        </p>
      </div>

      {/* 3 Volt Ledger KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Unbilled Hours
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0D1912] mt-1">
            {fmtMinutes(summary.unbilledMinutes)}
          </p>
        </div>
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Unbilled Value ({summary.currencyCode})
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#1A6E35] mt-1">
            {formatCurrency(summary.unbilledValue, summary.currencyCode, symFor(summary.currencyCode))}
          </p>
          {(summary.unbilledByCurrency?.length ?? 0) > 1 && (
            <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11px] font-mono text-[#4C6255]">
              {summary.unbilledByCurrency!
                .filter((c) => c.currencyCode !== summary.currencyCode)
                .map((c) => (
                  <span key={c.currencyCode}>
                    + {formatCurrency(c.amount, c.currencyCode, symFor(c.currencyCode))} ({c.currencyCode})
                  </span>
                ))}
            </div>
          )}
        </div>
        <div className="bg-white border border-[#D4DFD7] rounded-2xl p-5">
          <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
            Billed This Month
          </p>
          <p className="text-2xl font-bold font-mono tabular-nums text-[#0D1912] mt-1">
            {fmtMinutes(summary.billedThisMonthMinutes)}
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
          <span className="font-semibold">{notice.text}</span>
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

      {/* Live Timer & Manual Entry Card */}
      {canWriteDraft && (
        <section className="bg-white border border-[#D4DFD7] rounded-2xl p-5 space-y-4">
        {runningTimer?.startedAt ? (
          (() => {
            const startMs = Date.parse(runningTimer.startedAt);
            const isAtOrOver24h =
              Number.isFinite(startMs) && nowMs - startMs >= 1440 * 60_000;
            return (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-[#112A1F] text-white">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.06em] text-[#9FE870]">
                    <span className="w-2 h-2 rounded-full bg-[#9FE870] animate-pulse" />
                    <span>Timer Running</span>
                  </div>
                  <p className="text-sm font-bold">
                    {runningTimer.projectName || 'Tracked Time'}
                    {runningTimer.clientName ? ` · ${runningTimer.clientName}` : ''}
                  </p>
                  {runningTimer.description && (
                    <p className="text-xs text-white/75">{runningTimer.description}</p>
                  )}
                  {isAtOrOver24h && (
                    <p className="text-[11px] font-medium text-amber-200 bg-amber-950/60 border border-amber-400/30 rounded-lg px-2.5 py-1 inline-block">
                      Reached the 24-hour (1,440 min) single-entry cap — stopping will save 24h.
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-4">
                  <span className="font-mono text-2xl font-bold tabular-nums text-[#9FE870]">
                    {fmtElapsed(runningTimer.startedAt, nowMs)}
                  </span>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleStopTimer()}
                    className="inline-flex items-center gap-1.5 px-4 h-10 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                    <span>Stop &amp; Save</span>
                  </button>
                </div>
              </div>
            );
          })()
        ) : (
          <>
            <div className="inline-flex rounded-full bg-[#EFF5F0] p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setEntryTab('timer')}
                className={`px-4 py-1.5 rounded-full cursor-pointer transition-colors ${
                  entryTab === 'timer' ? 'bg-[#112A1F] text-[#9FE870]' : 'text-[#4C6255]'
                }`}
              >
                Live Timer
              </button>
              <button
                type="button"
                onClick={() => setEntryTab('manual')}
                className={`px-4 py-1.5 rounded-full cursor-pointer transition-colors ${
                  entryTab === 'manual' ? 'bg-[#112A1F] text-[#9FE870]' : 'text-[#4C6255]'
                }`}
              >
                Log Hours Manually
              </button>
            </div>

            <form
              onSubmit={(e) => void (entryTab === 'timer' ? handleStartTimer(e) : handleLogManual(e))}
              className="grid grid-cols-1 sm:grid-cols-12 gap-3 text-xs items-end"
            >
              {entryTab === 'manual' && (
                <>
                  <div className="sm:col-span-2 space-y-1">
                    <label htmlFor="time-date" className="block font-semibold text-[#0D1912]">Date</label>
                    <input
                      id="time-date"
                      type="date"
                      required
                      value={formDate}
                      onChange={(e) => setFormDate(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[#D4DFD7] px-2.5"
                    />
                  </div>
                  <div className="sm:col-span-2 space-y-1">
                    <label htmlFor="time-duration" className="block font-semibold text-[#0D1912]">
                      Duration
                    </label>
                    <input
                      id="time-duration"
                      type="text"
                      required
                      value={formDuration}
                      onChange={(e) => setFormDuration(e.target.value)}
                      placeholder="1.5, 1:30, 1h 30m"
                      className="w-full h-9 rounded-lg border border-[#D4DFD7] px-2.5"
                    />
                  </div>
                </>
              )}

              <div className={entryTab === 'manual' ? 'sm:col-span-3 space-y-1' : 'sm:col-span-3 space-y-1'}>
                <label htmlFor="time-client" className="block font-semibold text-[#0D1912]">Client</label>
                <select
                  id="time-client"
                  value={formClientId}
                  onChange={(e) => handleClientPick(e.target.value)}
                  className="w-full h-9 py-1.5 leading-5 rounded-lg border border-[#D4DFD7] bg-white px-2.5"
                >
                  <option value="">No client yet</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>

              <div className={entryTab === 'manual' ? 'sm:col-span-3 space-y-1' : 'sm:col-span-4 space-y-1'}>
                <label htmlFor="time-project" className="block font-semibold text-[#0D1912]">
                  Project / Task
                </label>
                <input
                  id="time-project"
                  type="text"
                  maxLength={160}
                  value={formProject}
                  onChange={(e) => setFormProject(e.target.value)}
                  placeholder="Website redesign, Advisory..."
                  className="w-full h-9 rounded-lg border border-[#D4DFD7] px-2.5"
                />
              </div>

              <div className={entryTab === 'manual' ? 'sm:col-span-2 space-y-1' : 'sm:col-span-2 space-y-1'}>
                <label htmlFor="time-rate" className="block font-semibold text-[#0D1912]">
                  Rate / hr ({formCurrency})
                </label>
                <input
                  id="time-rate"
                  type="number"
                  step={rateStep}
                  min="0"
                  value={formRate}
                  onChange={(e) => setFormRate(e.target.value)}
                  placeholder="120"
                  className="w-full h-9 rounded-lg border border-[#D4DFD7] px-2.5"
                />
              </div>

              <div className={entryTab === 'manual' ? 'sm:col-span-2 space-y-1' : 'sm:col-span-1 space-y-1'}>
                <label htmlFor="time-cur" className="block font-semibold text-[#0D1912]">Currency</label>
                <select
                  id="time-cur"
                  value={formCurrency}
                  onChange={(e) => setFormCurrency(e.target.value)}
                  className="w-full h-9 py-1.5 leading-5 rounded-lg border border-[#D4DFD7] bg-white px-2"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>{c.code}</option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-12 flex flex-col sm:flex-row sm:flex-nowrap sm:items-center justify-between gap-3 pt-1">
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-3 flex-1 min-w-0">
                  <input
                    type="text"
                    maxLength={1000}
                    value={formDescription}
                    onChange={(e) => setFormDescription(e.target.value)}
                    placeholder="Optional note shown on invoice line item"
                    aria-label="Description"
                    className="flex-1 min-w-0 w-full sm:w-auto h-9 rounded-lg border border-[#D4DFD7] px-2.5"
                  />
                  <label className="inline-flex items-center gap-1.5 font-semibold text-[#0D1912] cursor-pointer whitespace-nowrap shrink-0">
                    <input
                      type="checkbox"
                      checked={formBillable}
                      onChange={(e) => setFormBillable(e.target.checked)}
                      className="rounded border-[#D4DFD7]"
                    />
                    <span>Billable</span>
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-1.5 px-5 h-9 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] font-bold cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 w-full sm:w-auto"
                >
                  {submitting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : entryTab === 'timer' ? (
                    <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  ) : null}
                  <span>{entryTab === 'timer' ? 'Start Timer' : 'Save Hours'}</span>
                </button>
              </div>
            </form>
          </>
        )}
      </section>
      )}

      {/* Ready to Invoice Strip (Grouped by Client) */}
      {unbilledByClient.length > 0 && (
        <section className="bg-[#EFF5F0] border border-[#D4DFD7] rounded-2xl p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-[#0D1912]">Ready to Invoice</h2>
            <div className="inline-flex rounded-full bg-white border border-[#D4DFD7] p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => setGroupByMode('detailed')}
                className={`px-3 py-1 rounded-full cursor-pointer ${
                  groupByMode === 'detailed' ? 'bg-[#112A1F] text-[#9FE870]' : 'text-[#4C6255]'
                }`}
              >
                Detailed
              </button>
              <button
                type="button"
                onClick={() => setGroupByMode('by_project')}
                className={`px-3 py-1 rounded-full cursor-pointer ${
                  groupByMode === 'by_project' ? 'bg-[#112A1F] text-[#9FE870]' : 'text-[#4C6255]'
                }`}
              >
                By project
              </button>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {unbilledByClient.map((group) => {
              const key = `${group.clientId}::${group.currencyCode}`;
              return (
                <div
                  key={key}
                  className="bg-white border border-[#D4DFD7] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-[#0D1912] break-words">{group.clientName}</p>
                    <p className="text-xs font-mono text-[#4C6255] mt-0.5">
                      {fmtMinutes(group.totalMinutes)} ·{' '}
                      {formatCurrency(group.amount, group.currencyCode, symFor(group.currencyCode))}
                    </p>
                  </div>
                  {canWriteDraft && (
                    <button
                      type="button"
                      disabled={convertingKey === key}
                      onClick={() => void handleConvertGroup(group)}
                      className="inline-flex items-center gap-1.5 px-4 h-9 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-xs font-bold cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      <span>{convertingKey === key ? 'Creating...' : 'Turn into Invoice'}</span>
                      <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Time Log List */}
      <div className="bg-white border border-[#D4DFD7] rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E7EEE9] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="inline-flex rounded-full bg-[#EFF5F0] p-0.5 font-semibold">
            {(['unbilled', 'billed', 'all'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1 rounded-full capitalize cursor-pointer ${
                  statusFilter === st ? 'bg-[#112A1F] text-[#9FE870]' : 'text-[#4C6255]'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
          <select
            aria-label="Filter by client"
            value={clientFilter}
            onChange={(e) => setClientFilter(e.target.value)}
            className="h-9 py-1.5 leading-5 rounded-lg border border-[#D4DFD7] bg-white px-3 text-xs font-semibold text-[#0D1912]"
          >
            <option value="all">All Clients</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </div>

        {loading ? (
          <div className="p-10 text-center text-xs text-[#4C6255]">Loading time entries...</div>
        ) : entries.length === 0 ? (
          <div className="p-10 text-center space-y-1.5">
            <p className="text-sm font-bold text-[#0D1912]">No time entries yet</p>
            <p className="text-xs text-[#4C6255]">
              Start a live timer above or log hours manually to track billable work.
            </p>
          </div>
        ) : (
          <>
            <div className="sm:hidden divide-y divide-[#E7EEE9]">
              {entries.map((entry) => (
                <div key={entry.id} className="p-4 space-y-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-[#0D1912]">{entry.projectName || 'Tracked Time'}</p>
                      <p className="text-[11px] text-[#4C6255]">
                        {entry.entryDate}
                        {entry.clientName ? ` · ${entry.clientName}` : ''}
                      </p>
                      {entry.description && (
                        <p className="text-[11px] text-[#4C6255] mt-0.5 break-words">
                          {entry.description}
                        </p>
                      )}
                    </div>
                    <p className="font-mono font-bold tabular-nums text-[#0D1912] shrink-0">
                      {entry.isRunning ? 'Running' : entry.durationLabel}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[#1A6E35]">
                      {formatCurrency(entry.amount, entry.currencyCode, symFor(entry.currencyCode))}
                    </span>
                    {entry.billedInvoiceId ? (
                      <Link
                        href={`/builder?edit=${encodeURIComponent(entry.billedInvoiceId)}`}
                        className="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-semibold"
                      >
                        Billed {entry.billedInvoiceNumber || ''}
                      </Link>
                    ) : canWriteDraft ? (
                      confirmDeleteId === entry.id ? (
                        <button
                          type="button"
                          onClick={() => void handleDelete(entry.id)}
                          className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold cursor-pointer"
                        >
                          Confirm
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Delete ${entry.projectName || 'time entry'}`}
                          onClick={() => setConfirmDeleteId(entry.id)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )
                    ) : (
                      <span className="text-[10px] text-slate-400">Unbilled</span>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="hidden sm:block overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                  <tr>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-3">Project / Note</th>
                    <th className="py-3 px-3">Client</th>
                    <th className="py-3 px-3 text-right">Duration</th>
                    <th className="py-3 px-3 text-right">Amount</th>
                    <th className="py-3 px-4 text-right">Status / Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFF5F0]">
                  {entries.map((entry) => (
                    <tr key={entry.id} className="hover:bg-[#F5F8F5]">
                      <td className="py-3 px-4 font-mono tabular-nums text-[#4C6255] whitespace-nowrap">
                        {entry.entryDate}
                      </td>
                      <td className="py-3 px-3 font-semibold text-[#0D1912]">
                        <div>{entry.projectName || 'Tracked Time'}</div>
                        {entry.description && (
                          <div className="text-[11px] font-normal text-[#4C6255] truncate max-w-[240px]">
                            {entry.description}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-3 text-[#4C6255] whitespace-nowrap">
                        {entry.clientName || '—'}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {entry.isRunning ? (
                          <span className="text-[#1A6E35] font-bold">Running</span>
                        ) : (
                          entry.durationLabel
                        )}
                      </td>
                      <td className="py-3 px-3 text-right font-mono font-bold tabular-nums text-[#0D1912] whitespace-nowrap">
                        {formatCurrency(entry.amount, entry.currencyCode, symFor(entry.currencyCode))}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {entry.billedInvoiceId ? (
                          <Link
                            href={`/builder?edit=${encodeURIComponent(entry.billedInvoiceId)}`}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-semibold"
                          >
                            <span>Billed {entry.billedInvoiceNumber || ''}</span>
                            <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
                          </Link>
                        ) : canWriteDraft ? (
                          confirmDeleteId === entry.id ? (
                            <button
                              type="button"
                              onClick={() => void handleDelete(entry.id)}
                              className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold cursor-pointer"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Delete ${entry.projectName || 'time entry'}`}
                              onClick={() => setConfirmDeleteId(entry.id)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] text-slate-400">Unbilled</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
