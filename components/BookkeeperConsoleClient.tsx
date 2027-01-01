'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  BookkeeperOverviewResult,
  BookkeeperWorkspaceItem,
} from '../lib/server/bookkeeperOverview';
import { fromMinorUnits } from '../lib/server/money';
import { clearCloudWorkspaceCache } from '../hooks/useRepository';
import { useAuthBridge } from './AuthBridgeProvider';
import { NewWorkspaceModal } from './NewWorkspaceModal';

type FilterMode = 'all' | 'attention' | 'overdue' | 'tax';

function formatByCurrency(byCurrency: Record<string, number>): string {
  const entries = Object.entries(byCurrency).filter(([, mu]) => mu > 0);
  if (entries.length === 0) return '$0.00';
  return entries
    .map(([code, mu]) => {
      const major = fromMinorUnits(mu, code);
      try {
        return new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: code.toUpperCase(),
        }).format(major);
      } catch {
        return `${code} ${major.toFixed(2)}`;
      }
    })
    .join(' · ');
}

function taxPill(ws: BookkeeperWorkspaceItem): { label: string; cls: string } {
  if (ws.craGstStatus === 'exceeded') {
    return {
      label: 'CRA $30k Exceeded',
      cls: 'bg-rose-50 border-rose-200 text-rose-800',
    };
  }
  if (ws.craGstStatus === 'approaching') {
    return {
      label: 'Near CRA $30k',
      cls: 'bg-amber-50 border-amber-200 text-amber-900',
    };
  }
  if (!ws.hasTaxId && ws.hasCurrentYearRevenue) {
    return {
      label: 'Add Tax ID',
      cls: 'bg-amber-50 border-amber-200 text-amber-900',
    };
  }
  return {
    label: 'On Track',
    cls: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  };
}

export function BookkeeperConsoleClient() {
  const { data: authData, isPending: authPending } = useAuthBridge();
  const isSignedIn = Boolean(authData?.user);

  const [overview, setOverview] = useState<BookkeeperOverviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [signedOutError, setSignedOutError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [showNewWorkspaceModal, setShowNewWorkspaceModal] = useState(false);

  const triggerRefresh = useCallback(() => {
    setRefreshing(true);
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (authPending || !isSignedIn) return;
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/v1/workspaces/overview', {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (!active) return;
        if (res.status === 401) {
          setSignedOutError(true);
          return;
        }
        const body = (await res.json().catch(() => ({}))) as BookkeeperOverviewResult & {
          message?: string;
        };
        if (!res.ok) {
          throw new Error(body.message || 'Could not load client workspaces.');
        }
        setSignedOutError(false);
        setOverview(body);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load workspaces.');
      } finally {
        if (active) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [authPending, isSignedIn, refreshTick]);

  const handleOpenWorkspaceRoute = async (
    ws: BookkeeperWorkspaceItem,
    destination: '/dashboard' | '/autopilot' | '/tax-prep'
  ) => {
    const key = `${ws.id}:${destination}`;
    setSwitchingKey(key);
    setError(null);
    try {
      if (!ws.isActive) {
        const res = await fetch('/api/v1/workspace/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ organizationId: ws.id }),
        });
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        if (!res.ok) {
          throw new Error(body.message || 'Could not switch workspace.');
        }
        clearCloudWorkspaceCache();
      }
      window.location.assign(destination);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open workspace.');
      setSwitchingKey(null);
    }
  };

  const filteredWorkspaces = useMemo(() => {
    const list = overview?.workspaces ?? [];
    const q = search.trim().toLowerCase();
    return list.filter((ws) => {
      if (q && !ws.name.toLowerCase().includes(q) && !ws.role.toLowerCase().includes(q)) {
        return false;
      }
      if (filterMode === 'attention') return ws.needsAttention;
      if (filterMode === 'overdue') return ws.overdueCount > 0;
      if (filterMode === 'tax') {
        return (
          ws.craGstStatus === 'exceeded' ||
          ws.craGstStatus === 'approaching' ||
          (!ws.hasTaxId && ws.hasCurrentYearRevenue)
        );
      }
      return true;
    });
  }, [overview, search, filterMode]);

  const alertYear = overview?.summary?.summaryYear ?? new Date().getUTCFullYear();

  if ((!authPending && !isSignedIn) || signedOutError) {
    return (
      <div className="max-w-lg mx-auto bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center shadow-xs mt-6 space-y-5">
        <div className="w-12 h-12 rounded-2xl bg-[#112A1F] text-[#9FE870] mx-auto flex items-center justify-center">
          <Building2 className="w-6 h-6" aria-hidden="true" />
        </div>
        <div className="space-y-2">
          <h1 className="font-display text-2xl font-extrabold tracking-[-0.03em] text-[#0D1912]">
            Sign in to open All Client Workspaces
          </h1>
          <p className="text-sm text-[#4A5D52] leading-relaxed">
            Monitor overdue balances, pending Autopilot drafts, client replies, and {alertYear} tax alerts
            across every workspace you manage.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
          <Link
            href="/login?next=/workspaces"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-6 h-11 text-sm font-bold transition-colors"
          >
            <span>Sign in</span>
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </Link>
          <Link
            href="/sign-up?next=/workspaces"
            className="w-full sm:w-auto inline-flex items-center justify-center rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] px-5 h-11 text-sm font-semibold transition-colors"
          >
            Create free account
          </Link>
        </div>
        <Link
          href="/builder"
          className="inline-block text-xs font-semibold text-[#4A5D52] hover:text-[#0D1912] underline underline-offset-4"
        >
          Back to Invoice Builder
        </Link>
      </div>
    );
  }

  if (authPending || loading) {
    return (
      <div className="rounded-2xl bg-white border border-[#D4DFD7] p-12 flex items-center justify-center gap-2 text-sm text-[#4A5D52]">
        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
        Loading client workspaces…
      </div>
    );
  }

  if (!overview) {
    return (
      <div
        role="alert"
        className="max-w-lg mx-auto bg-white border border-rose-200 rounded-2xl p-8 text-center shadow-xs mt-6 space-y-4"
      >
        <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 mx-auto flex items-center justify-center">
          <XCircle className="w-6 h-6" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h1 className="font-display text-xl font-extrabold tracking-[-0.02em] text-[#0D1912]">
            Unable to load client workspaces
          </h1>
          <p className="text-xs text-[#4A5D52] leading-relaxed">
            {error || 'Could not load your workspaces right now. Please try again.'}
          </p>
        </div>
        <button
          type="button"
          disabled={refreshing}
          onClick={triggerRefresh}
          className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 h-10 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{refreshing ? 'Retrying…' : 'Retry'}</span>
        </button>
      </div>
    );
  }

  if (overview && overview.workspaces.length <= 1) {
    return (
      <>
        <div className="max-w-xl mx-auto bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center shadow-xs mt-6 space-y-5">
          <div className="w-12 h-12 rounded-2xl bg-[#EFF5F0] border border-[#D4DFD7] text-[#112A1F] mx-auto flex items-center justify-center">
            <Users className="w-6 h-6" aria-hidden="true" />
          </div>
          <div className="space-y-2">
            <h1 className="font-display text-2xl font-extrabold tracking-[-0.03em] text-[#0D1912]">
              Multi-Client View Turns On Automatically
            </h1>
            <p className="text-sm text-[#4A5D52] leading-relaxed">
              Right now you belong to one workspace. Create a second USD or CAD workspace in 10
              seconds—or accept a client&apos;s Accountant or Approver invite—and every workspace
              rolls up right here with overdue totals and tax alerts.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => setShowNewWorkspaceModal(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 h-10 text-xs font-bold cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>New Workspace</span>
            </button>
            <Link
              href="/dashboard"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] px-5 h-10 text-xs font-semibold transition-colors"
            >
              <span>Overview</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
            <Link
              href="/autopilot"
              className="inline-flex items-center rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] px-5 h-10 text-xs font-semibold transition-colors"
            >
              Autopilot
            </Link>
            <Link
              href="/settings/team"
              className="inline-flex items-center rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] px-5 h-10 text-xs font-semibold transition-colors"
            >
              Team Settings
            </Link>
          </div>
        </div>
        <NewWorkspaceModal
          open={showNewWorkspaceModal}
          onClose={() => setShowNewWorkspaceModal(false)}
          onCreated={(created) => {
            setShowNewWorkspaceModal(false);
            if (created.switched) {
              window.location.assign('/dashboard');
            } else {
              triggerRefresh();
            }
          }}
        />
      </>
    );
  }

  const summary = overview?.summary;

  return (
    <div className="space-y-6">
      {/* Editorial Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-[#1A6E35] bg-[#EBF9E1] border border-[#B7E999] px-2.5 py-1 rounded-full mb-2">
            <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Multi-Client Bookkeeper View</span>
          </div>
          <h1 className="font-display text-3xl font-extrabold tracking-[-0.035em] text-[#0D1912] leading-tight">
            All Client Workspaces
          </h1>
          <p className="text-sm text-[#4A5D52] mt-1 max-w-2xl">
            Spot overdue balances, pending drafts, client disputes, and {alertYear} tax alerts across all
            workspaces you manage—sorted by urgency.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setShowNewWorkspaceModal(true)}
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-xs font-bold text-[#9FE870] cursor-pointer transition-colors"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>New Workspace</span>
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={triggerRefresh}
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full bg-white border border-[#D4DFD7] hover:bg-[#EFF5F0] text-xs font-semibold text-[#0D1912] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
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

      {/* Portfolio Summary Strip */}
      {summary && (
        <div className="bg-white border border-[#D4DFD7] rounded-2xl px-5 py-4 shadow-[0_1px_2px_rgba(13,25,18,0.04)] grid grid-cols-2 lg:grid-cols-5 gap-4">
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
              Total Workspaces
            </p>
            <p className="mt-1 text-lg font-extrabold font-mono text-[#0D1912] tabular-nums">
              {summary.totalWorkspaces}
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
              Overdue Invoices
            </p>
            <p className="mt-1 text-sm font-extrabold font-mono text-rose-700 tabular-nums">
              {summary.totalOverdueCount}{' '}
              <span className="text-xs font-semibold text-[#4A5D52]">
                ({formatByCurrency(summary.overdueByCurrency)})
              </span>
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
              Pending Drafts
            </p>
            <p className="mt-1 text-lg font-extrabold font-mono text-[#0D1912] tabular-nums">
              {summary.totalPendingDrafts}
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
              Replies / Disputes
            </p>
            <p className="mt-1 text-lg font-extrabold font-mono text-[#0D1912] tabular-nums">
              {summary.totalOpenReplies + summary.totalOpenDisputes}
              {summary.totalOpenDisputes > 0 && (
                <span className="ml-1.5 text-[11px] font-semibold text-rose-700">
                  ({summary.totalOpenDisputes} disputed)
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
              {summary.summaryYear ?? alertYear} Tax Alerts
            </p>
            <p className="mt-1 text-lg font-extrabold font-mono text-amber-800 tabular-nums">
              {summary.taxAlertsCount}
            </p>
          </div>
        </div>
      )}

      {/* Search & Filter Pills */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search
            className="w-4 h-4 text-[#7A8F82] absolute left-3 top-2.5"
            aria-hidden="true"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter workspaces…"
            aria-label="Filter workspaces"
            className="w-full rounded-full border border-[#D4DFD7] bg-white pl-9 pr-4 py-2 text-xs text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#112A1F] focus:border-[#112A1F]"
          />
        </div>

        <div
          role="group"
          aria-label="Filter workspaces by status"
          className="inline-flex flex-wrap rounded-2xl sm:rounded-full bg-white border border-[#D4DFD7] p-1 gap-1"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'attention', label: 'Needs Attention' },
              { id: 'overdue', label: 'Overdue' },
              { id: 'tax', label: 'Tax Alerts' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filterMode === f.id}
              onClick={() => setFilterMode(f.id)}
              className={`rounded-full px-3.5 py-1.5 text-xs font-bold cursor-pointer transition-colors ${
                filterMode === f.id
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912]'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Workspace Cards */}
      <div className="space-y-3">
        {filteredWorkspaces.length === 0 ? (
          <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-8 text-center text-xs text-[#4A5D52]">
            No workspaces match that filter.
          </div>
        ) : (
          filteredWorkspaces.map((ws) => {
            const pill = taxPill(ws);
            return (
              <article
                key={ws.id}
                className="rounded-2xl bg-white border border-[#D4DFD7] p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-[0_1px_2px_rgba(13,25,18,0.04)]"
              >
                <div className="space-y-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-display text-base font-bold text-[#0D1912] truncate">
                      {ws.name}
                    </h2>
                    <span className="rounded-full bg-[#EFF5F0] border border-[#D4DFD7] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#112A1F]">
                      {ws.role}
                    </span>
                    {ws.isActive && (
                      <span className="rounded-full bg-[#112A1F] text-[#9FE870] px-2 py-0.5 font-mono text-[10px] font-bold uppercase">
                        Active
                      </span>
                    )}
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${pill.cls}`}>
                      {pill.label}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
                    {ws.overdueCount > 0 ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-rose-700 tabular-nums">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        {ws.overdueCount} overdue ({formatByCurrency(ws.overdueTotalByCurrency)})
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        All current
                      </span>
                    )}
                    <span className="text-[#4A5D52] tabular-nums">
                      Drafts: <strong className="text-[#0D1912]">{ws.pendingDraftsCount}</strong>
                    </span>
                    <span className="text-[#4A5D52] tabular-nums">
                      Replies:{' '}
                      <strong className="text-[#0D1912]">
                        {ws.openRepliesCount + ws.openDisputesCount}
                      </strong>
                    </span>
                    {ws.openCount > 0 && (
                      <span className="text-[#4A5D52] font-mono text-[11px] tabular-nums">
                        Open AR: {formatByCurrency(ws.openTotalByCurrency)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {(
                    [
                      { path: '/dashboard', label: 'Overview', primary: true },
                      { path: '/autopilot', label: 'Autopilot', primary: false },
                      { path: '/tax-prep', label: 'Tax Prep', primary: false },
                    ] as const
                  ).map((btn) => {
                    const key = `${ws.id}:${btn.path}`;
                    const busy = switchingKey === key;
                    return (
                      <button
                        key={btn.path}
                        type="button"
                        disabled={switchingKey !== null}
                        onClick={() => void handleOpenWorkspaceRoute(ws, btn.path)}
                        className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors ${
                          btn.primary
                            ? 'bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870]'
                            : 'bg-white border border-[#D4DFD7] hover:bg-[#EFF5F0] text-[#0D1912]'
                        }`}
                      >
                        {busy && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
                        <span>{btn.label}</span>
                      </button>
                    );
                  })}
                </div>
              </article>
            );
          })
        )}
      </div>

      <NewWorkspaceModal
        open={showNewWorkspaceModal}
        onClose={() => setShowNewWorkspaceModal(false)}
        onCreated={(created) => {
          setShowNewWorkspaceModal(false);
          if (created.switched) {
            window.location.assign('/dashboard');
          } else {
            triggerRefresh();
          }
        }}
      />
    </div>
  );
}
