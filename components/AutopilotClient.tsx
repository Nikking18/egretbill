'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Copy,
  Inbox,
  Loader2,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Undo2,
  XCircle,
} from 'lucide-react';
import { fromMinorUnits } from '../lib/server/money';

interface LearnedRule {
  id: string;
  kind: string;
  pattern: string;
  actionSummary: string;
  overrideCount: number;
  distinctDocCount: number;
  undoCount: number;
  approved: boolean;
  paused: boolean;
}

interface AutopilotPolicy {
  id: string;
  globalTrustLevel: 'off' | 'copilot' | 'autopilot';
  switchRoutineReplies: boolean;
  switchSavedClientsAutoSend: boolean;
  switchNewClientsAutoSend: boolean;
  maxAutoAmountMu: number;
  minConfidenceBps: number;
  dailyAutoActionLimit: number;
  collectionTone: 'gentle' | 'professional' | 'firm';
  learnedRulesJson: LearnedRule[];
  weeklyDigestEnabled: boolean;
  weeklyDigestDay: number;
}

interface InboundDraftRow {
  id: string;
  sourceChannel: 'email' | 'paste' | 'change_order';
  fromAddress: string;
  subject: string;
  senderAuthStatus: 'pass' | 'fail' | 'unknown';
  statedVsComputedMismatch: boolean;
  confidenceBps: number;
  reviewStatus: 'pending' | 'approved' | 'rejected' | 'auto_queued' | 'auto_sent' | 'cancelled';
  scheduledSendJobId: string | null;
  createdInvoiceId: string | null;
  extractedJson: {
    clientName?: string | null;
    clientEmail?: string | null;
    poNumber?: string | null;
  } | null;
  computedPreviewJson: {
    currencyCode?: string;
    grandTotalMu?: number;
    extractionMode?: string;
    modelName?: string;
    lineItems?: Array<{ description?: string; quantity?: number; unitPrice?: number }>;
  } | null;
  createdAt: string;
}

interface ArThreadMessageRow {
  id: string;
  direction: 'inbound' | 'outbound';
  fromAddress: string;
  sanitizedText: string;
  createdAt: string;
}

interface ArThreadRow {
  id: string;
  invoiceId: string | null;
  clientEmail: string;
  subject: string;
  status: 'open' | 'snoozed' | 'disputed' | 'resolved' | 'ignored';
  autoRemindersPaused: boolean;
  pauseReason: string | null;
  lastMessageAt: string;
  messages: ArThreadMessageRow[];
}

interface AgentActionRow {
  id: string;
  actionType: string;
  entityType: string;
  entityId: string;
  trustMode: 'deterministic' | 'copilot' | 'autopilot';
  confidenceBps: number | null;
  reasoning: string;
  status: 'executed' | 'queued' | 'cancelled' | 'undone' | 'failed';
  createdAt: string;
}

interface WeeklyDigest {
  isoWeekKey: string;
  collectedLast7dByCurrency: Record<string, number>;
  openOverdueCount: number;
  openOverdueTotalByCurrency: Record<string, number>;
  dueNext7dCount: number;
  pendingDraftsCount: number;
  openDisputesCount: number;
  threshold1099Usd: number;
}

interface AdaptersStatus {
  llmConfigured: boolean;
  llmProvider: string;
  llmModel: string;
  qstashConfigured: boolean;
  killSwitchActive: boolean;
}

type ActiveTab = 'drafts' | 'inbox' | 'actions' | 'settings';

function formatMu(mu: number | undefined, currencyCode = 'USD'): string {
  const safe = Math.round(Number(mu ?? 0));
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

export function AutopilotClient() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('drafts');
  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [policy, setPolicy] = useState<AutopilotPolicy | null>(null);
  const [addresses, setAddresses] = useState<{ bill: string; ar: string }>({ bill: '', ar: '' });
  const [adapters, setAdapters] = useState<AdaptersStatus | null>(null);
  const [drafts, setDrafts] = useState<InboundDraftRow[]>([]);
  const [threads, setThreads] = useState<ArThreadRow[]>([]);
  const [actions, setActions] = useState<AgentActionRow[]>([]);
  const [digest, setDigest] = useState<WeeklyDigest | null>(null);

  const [pasteSubject, setPasteSubject] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [capDollars, setCapDollars] = useState('0');

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [pRes, dRes, iRes, aRes, wRes] = await Promise.all([
          fetch('/api/v1/autopilot/policy', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/drafts', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/inbox', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/actions', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/digest', { cache: 'no-store' }),
        ]);
        if (!active) return;
        if (pRes.status === 401) {
          throw new Error('Sign in to access your workspace Autopilot Control Center.');
        }
        if (!pRes.ok) {
          const body = (await pRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(body.message || 'Could not load Autopilot settings.');
        }

        const pData = (await pRes.json()) as {
          policy: AutopilotPolicy;
          inboundAddresses: { bill: string; ar: string };
          adapters: AdaptersStatus;
        };
        const dData = dRes.ok ? ((await dRes.json()) as { drafts?: InboundDraftRow[] }) : {};
        const iData = iRes.ok ? ((await iRes.json()) as { threads?: ArThreadRow[] }) : {};
        const aData = aRes.ok ? ((await aRes.json()) as { actions?: AgentActionRow[] }) : {};
        const wData = wRes.ok ? ((await wRes.json()) as { digest?: WeeklyDigest }) : {};

        if (!active) return;
        setPolicy(pData.policy);
        setAddresses(pData.inboundAddresses);
        setAdapters(pData.adapters);
        setCapDollars(String(Math.round((pData.policy.maxAutoAmountMu ?? 0) / 100)));
        setDrafts(Array.isArray(dData.drafts) ? dData.drafts : []);
        setThreads(Array.isArray(iData.threads) ? iData.threads : []);
        setActions(Array.isArray(aData.actions) ? aData.actions : []);
        setDigest(wData.digest ?? null);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load Autopilot Control Center.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshTick]);

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`Copied ${label}.`);
      setError(null);
    } catch {
      setError(`Could not copy ${label}. Select and copy it manually.`);
    }
  };

  const patchPolicy = async (payload: Record<string, unknown>, successMsg: string) => {
    setBusyKey('policy');
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/autopilot/policy', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as {
        policy?: AutopilotPolicy;
        message?: string;
      };
      if (!res.ok) throw new Error(body.message || 'Could not update Autopilot policy.');
      if (body.policy) {
        setPolicy(body.policy);
        setCapDollars(String(Math.round((body.policy.maxAutoAmountMu ?? 0) / 100)));
      }
      setNotice(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Policy update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreatePasteDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pasteText.trim().length < 5) {
      setError('Paste an email, quote, or job notes (at least 5 characters).');
      return;
    }
    setBusyKey('paste');
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/v1/autopilot/drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          subject: pasteSubject.trim(),
          rawText: pasteText.trim(),
          allowDeterministicFallback: true,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message || 'Could not parse pasted text.');
      setPasteSubject('');
      setPasteText('');
      setNotice('Draft created and totals recomputed deterministically.');
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Draft creation failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleApproveDraft = async (draftId: string, queueSendWithCancelWindow: boolean) => {
    setBusyKey(`approve:${draftId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/autopilot/drafts/${draftId}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queueSendWithCancelWindow }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        invoice?: { invoiceNumber?: string };
        message?: string;
      };
      if (!res.ok) throw new Error(body.message || 'Could not approve draft.');
      setNotice(
        queueSendWithCancelWindow
          ? `Approved ${body.invoice?.invoiceNumber ?? 'invoice'} and queued 10-minute Cancel-Before-Send window.`
          : `Approved draft as ${body.invoice?.invoiceNumber ?? 'new invoice'}.`
      );
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRejectDraft = async (draftId: string) => {
    setBusyKey(`reject:${draftId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/autopilot/drafts/${draftId}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message || 'Could not reject draft.');
      setNotice('Draft rejected.');
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reject failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setBusyKey(`cancel:${jobId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/autopilot/jobs/${jobId}/cancel`, {
        method: 'POST',
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message || 'Could not cancel scheduled send.');
      setNotice(body.message || 'Scheduled send cancelled before delivery.');
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cancel failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleResolveThread = async (threadId: string, resumeReminders: boolean) => {
    setBusyKey(`thread:${threadId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/autopilot/inbox/${threadId}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'resolved', resumeReminders }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message || 'Could not resolve thread.');
      setNotice(resumeReminders ? 'Thread resolved and reminders resumed.' : 'Thread marked resolved.');
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Thread update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUndoAction = async (actionId: string) => {
    setBusyKey(`undo:${actionId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/v1/autopilot/actions/${actionId}/undo`, {
        method: 'POST',
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message || 'Could not undo action.');
      setNotice(body.message || 'Undo processed.');
      triggerRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Undo failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const pendingDraftsCount = drafts.filter((d) => d.reviewStatus === 'pending').length;
  const openThreadsCount = threads.filter((t) => t.status === 'open' || t.status === 'disputed').length;

  return (
    <div className="space-y-6">
      {/* Hero Banner */}
      <section className="rounded-2xl bg-[#112A1F] text-white p-6 sm:p-7 border border-[#1E4634] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
        <div className="space-y-2 max-w-2xl">
          <div className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.08em] text-[#9FE870]">
            <Bot className="w-3.5 h-3.5" aria-hidden="true" />
            <span>EgretBill Autopilot · Co-Pilot Default</span>
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-extrabold tracking-[-0.03em]">
            Back-office billing with a hard safety leash.
          </h1>
          <p className="text-sm text-[#CBE0D2] leading-relaxed">
            Forward job emails or paste rough notes into 1-tap drafts. Reminders auto-pause on
            every client reply, and every autonomous send waits 10 minutes with Cancel-Before-Send.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {adapters && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-[#CBE0D2]">
              <ShieldCheck className="w-3.5 h-3.5 text-[#9FE870]" aria-hidden="true" />
              {adapters.llmConfigured ? `AI: ${adapters.llmModel}` : 'AI: Deterministic Smart Paste'}
            </span>
          )}
          <button
            type="button"
            onClick={triggerRefresh}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] px-4 py-2 text-xs font-bold cursor-pointer transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </section>

      {/* Alerts */}
      {adapters?.killSwitchActive && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
          <span>Global Autopilot kill switch is active. Autonomous sends are paused.</span>
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-900"
        >
          <XCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      {/* Weekly Cash Digest Preview */}
      {digest && (
        <section className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="rounded-xl bg-white border border-[#D4DFD7] p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#4D6457]">
              Collected (7d)
            </p>
            <p className="mt-1 text-base font-bold text-[#0D1912] tabular-nums">
              {Object.entries(digest.collectedLast7dByCurrency)
                .map(([cc, amt]) => `${cc} ${amt.toFixed(2)}`)
                .join(' · ') || '$0.00'}
            </p>
          </div>
          <div className="rounded-xl bg-white border border-[#D4DFD7] p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#4D6457]">
              Overdue Open
            </p>
            <p className="mt-1 text-base font-bold text-[#0D1912] tabular-nums">
              {digest.openOverdueCount}
            </p>
          </div>
          <div className="rounded-xl bg-white border border-[#D4DFD7] p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#4D6457]">
              Due Next 7d
            </p>
            <p className="mt-1 text-base font-bold text-[#0D1912] tabular-nums">
              {digest.dueNext7dCount}
            </p>
          </div>
          <div className="rounded-xl bg-white border border-[#D4DFD7] p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#4D6457]">
              Pending Drafts
            </p>
            <p className="mt-1 text-base font-bold text-[#0D1912] tabular-nums">
              {digest.pendingDraftsCount}
            </p>
          </div>
          <div className="rounded-xl bg-white border border-[#D4DFD7] p-4 col-span-2 md:col-span-1">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-[#4D6457]">
              Open Disputes
            </p>
            <p className="mt-1 text-base font-bold text-[#0D1912] tabular-nums">
              {digest.openDisputesCount}
            </p>
          </div>
        </section>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-[#D4DFD7] pb-3" role="tablist">
        {(
          [
            { id: 'drafts', label: `Drafts (${pendingDraftsCount})`, icon: Sparkles },
            { id: 'inbox', label: `AR Inbox (${openThreadsCount})`, icon: Inbox },
            { id: 'actions', label: 'Agent Actions', icon: Clock },
            { id: 'settings', label: 'Trust Dial', icon: ShieldCheck },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-bold transition-colors cursor-pointer ${
                isActive
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'bg-white border border-[#D4DFD7] text-[#354B3E] hover:bg-[#EAF1EC]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="rounded-2xl bg-white border border-[#D4DFD7] p-12 flex items-center justify-center gap-2 text-sm text-[#4D6457]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          Loading Autopilot Control Center…
        </div>
      ) : (
        <>
          {/* TAB 1: Drafts & Paste-to-Invoice */}
          {activeTab === 'drafts' && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="space-y-4">
                <div className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3">
                  <div className="flex items-center gap-2">
                    <Mail className="w-4 h-4 text-[#112A1F]" aria-hidden="true" />
                    <h2 className="text-sm font-bold text-[#0D1912]">Your Signed Email Addresses</h2>
                  </div>
                  <div className="space-y-2 text-xs">
                    <div className="rounded-lg bg-[#F5F8F5] border border-[#D4DFD7] p-2.5 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[10px] font-bold uppercase text-[#4D6457]">
                          Forward-to-Invoice
                        </p>
                        <p className="font-mono text-[11px] truncate">{addresses.bill || '—'}</p>
                      </div>
                      {addresses.bill && (
                        <button
                          type="button"
                          onClick={() => void copyText('bill+ address', addresses.bill)}
                          className="p-1.5 rounded-md hover:bg-white text-[#112A1F] cursor-pointer"
                          aria-label="Copy bill address"
                        >
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <div className="rounded-lg bg-[#F5F8F5] border border-[#D4DFD7] p-2.5 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[10px] font-bold uppercase text-[#4D6457]">
                          AR Reply Auto-Pause
                        </p>
                        <p className="font-mono text-[11px] truncate">{addresses.ar || '—'}</p>
                      </div>
                      {addresses.ar && (
                        <button
                          type="button"
                          onClick={() => void copyText('ar+ address', addresses.ar)}
                          className="p-1.5 rounded-md hover:bg-white text-[#112A1F] cursor-pointer"
                          aria-label="Copy AR reply address"
                        >
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleCreatePasteDraft(e)}
                  className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3"
                >
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-[#112A1F]" aria-hidden="true" />
                    <h2 className="text-sm font-bold text-[#0D1912]">Paste-to-Invoice</h2>
                  </div>
                  <input
                    type="text"
                    value={pasteSubject}
                    onChange={(e) => setPasteSubject(e.target.value)}
                    placeholder="Subject or PO # (optional)"
                    className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                  />
                  <textarea
                    rows={5}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder="Paste client email, scope approval, or line items (e.g. '10 hrs UX design @ $120/hr for Acme Corp, acme@example.com')"
                    className="w-full rounded-lg border border-[#D4DFD7] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                    required
                  />
                  <button
                    type="submit"
                    disabled={busyKey === 'paste'}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-2.5 text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {busyKey === 'paste' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    Extract Draft
                  </button>
                </form>
              </div>

              <div className="lg:col-span-2 space-y-3">
                <h2 className="text-sm font-bold text-[#0D1912]">Pending &amp; Recent Drafts</h2>
                {drafts.length === 0 ? (
                  <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-8 text-center text-xs text-[#4D6457]">
                    No drafts yet. Paste job notes on the left or forward an email to your{' '}
                    <span className="font-mono">bill+</span> address.
                  </div>
                ) : (
                  drafts.map((d) => {
                    const confPct = Math.round((d.confidenceBps ?? 0) / 100);
                    const total = formatMu(
                      d.computedPreviewJson?.grandTotalMu,
                      d.computedPreviewJson?.currencyCode || 'USD'
                    );
                    return (
                      <article
                        key={d.id}
                        className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-bold text-[#0D1912]">{d.subject}</h3>
                              <span className="rounded-full bg-[#EAF1EC] px-2 py-0.5 text-[10px] font-bold uppercase text-[#112A1F]">
                                {d.sourceChannel.replace('_', ' ')}
                              </span>
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                                {d.reviewStatus.replace('_', ' ')}
                              </span>
                            </div>
                            <p className="text-xs text-[#4D6457] mt-0.5">
                              {d.extractedJson?.clientName || 'Unknown client'}
                              {d.extractedJson?.clientEmail
                                ? ` · ${d.extractedJson.clientEmail}`
                                : ''}{' '}
                              · Confidence: <strong>{confPct}%</strong> · Auth: {d.senderAuthStatus}
                            </p>
                          </div>
                          <p className="text-base font-extrabold text-[#0D1912] tabular-nums">
                            {total}
                          </p>
                        </div>

                        {d.statedVsComputedMismatch && (
                          <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-700" />
                            <span>
                              Math mismatch flagged: source text stated total does not match
                              computed line-item math. Review before approving.
                            </span>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {d.reviewStatus === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={busyKey === `approve:${d.id}`}
                                onClick={() => void handleApproveDraft(d.id, false)}
                                className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-white px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50"
                              >
                                Approve Draft
                              </button>
                              <button
                                type="button"
                                disabled={
                                  busyKey === `approve:${d.id}` || !d.extractedJson?.clientEmail
                                }
                                onClick={() => void handleApproveDraft(d.id, true)}
                                className="rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50"
                              >
                                Approve &amp; Queue 10m Send
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === `reject:${d.id}`}
                                onClick={() => void handleRejectDraft(d.id)}
                                className="rounded-full border border-[#D4DFD7] hover:bg-red-50 hover:text-red-800 px-3.5 py-1.5 text-xs font-semibold text-[#4D6457] cursor-pointer disabled:opacity-50"
                              >
                                Reject
                              </button>
                            </>
                          )}
                          {d.reviewStatus === 'auto_queued' && d.scheduledSendJobId && (
                            <button
                              type="button"
                              disabled={busyKey === `cancel:${d.scheduledSendJobId}`}
                              onClick={() => void handleCancelJob(d.scheduledSendJobId!)}
                              className="rounded-full bg-red-600 hover:bg-red-700 text-white px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                              Cancel Before Send
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* TAB 2: AR Inbox */}
          {activeTab === 'inbox' && (
            <section className="space-y-3">
              <h2 className="text-sm font-bold text-[#0D1912]">AR Reply Inbox (Auto-Pause Enabled)</h2>
              {threads.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-8 text-center text-xs text-[#4D6457]">
                  No client replies yet. Every reply to your signed <span className="font-mono">ar+</span>{' '}
                  address automatically pauses reminders on that invoice.
                </div>
              ) : (
                threads.map((t) => (
                  <article
                    key={t.id}
                    className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-bold text-[#0D1912]">{t.subject}</h3>
                        <p className="text-xs text-[#4D6457]">
                          {t.clientEmail} · Status: <strong>{t.status}</strong>
                          {t.autoRemindersPaused ? ' · Reminders paused' : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={busyKey === `thread:${t.id}`}
                          onClick={() => void handleResolveThread(t.id, false)}
                          className="rounded-full border border-[#D4DFD7] hover:bg-[#EAF1EC] px-3 py-1.5 text-xs font-semibold text-[#0D1912] cursor-pointer"
                        >
                          Resolve
                        </button>
                        {t.autoRemindersPaused && (
                          <button
                            type="button"
                            disabled={busyKey === `thread:${t.id}`}
                            onClick={() => void handleResolveThread(t.id, true)}
                            className="rounded-full bg-[#112A1F] text-[#9FE870] px-3 py-1.5 text-xs font-bold cursor-pointer"
                          >
                            Resolve &amp; Resume Reminders
                          </button>
                        )}
                      </div>
                    </div>
                    {t.messages.slice(-2).map((m) => (
                      <div
                        key={m.id}
                        className="rounded-lg bg-[#F5F8F5] border border-[#E2EAE4] p-3 text-xs text-[#283B30] whitespace-pre-wrap"
                      >
                        <p className="text-[10px] font-bold uppercase text-[#4D6457] mb-1">
                          {m.direction} · {m.fromAddress}
                        </p>
                        {m.sanitizedText || '(empty body)'}
                      </div>
                    ))}
                  </article>
                ))
              )}
            </section>
          )}

          {/* TAB 3: Agent Actions Ledger */}
          {activeTab === 'actions' && (
            <section className="space-y-3">
              <h2 className="text-sm font-bold text-[#0D1912]">Immutable Agent Actions Ledger</h2>
              {actions.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-8 text-center text-xs text-[#4D6457]">
                  No autopilot or deterministic actions logged yet.
                </div>
              ) : (
                <div className="rounded-2xl bg-white border border-[#D4DFD7] divide-y divide-[#E4ECE6] overflow-hidden">
                  {actions.map((a) => (
                    <div
                      key={a.id}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-[#0D1912]">
                            {a.actionType}
                          </span>
                          <span className="rounded-full bg-[#EAF1EC] px-2 py-0.5 text-[10px] font-bold uppercase text-[#112A1F]">
                            {a.trustMode}
                          </span>
                          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                            {a.status}
                          </span>
                        </div>
                        <p className="text-xs text-[#4D6457]">{a.reasoning}</p>
                      </div>
                      {(a.status === 'queued' || a.status === 'executed') && (
                        <button
                          type="button"
                          disabled={busyKey === `undo:${a.id}`}
                          onClick={() => void handleUndoAction(a.id)}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[#D4DFD7] hover:bg-slate-100 px-3 py-1.5 text-xs font-semibold text-[#0D1912] cursor-pointer shrink-0"
                        >
                          <Undo2 className="w-3 h-3" aria-hidden="true" />
                          {a.status === 'queued' ? 'Cancel Before Send' : 'Undo / Flag'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* TAB 4: Trust Dial Settings */}
          {activeTab === 'settings' && policy && (
            <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-5">
                <div>
                  <h2 className="text-sm font-bold text-[#0D1912]">Global Trust Dial</h2>
                  <p className="text-xs text-[#4D6457] mt-0.5">
                    Co-Pilot is the safe default: drafts wait for your 1-tap approval.
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {(['off', 'copilot', 'autopilot'] as const).map((level) => (
                    <button
                      key={level}
                      type="button"
                      disabled={busyKey === 'policy'}
                      onClick={() =>
                        void patchPolicy(
                          { globalTrustLevel: level },
                          `Trust Dial set to ${level.toUpperCase()}.`
                        )
                      }
                      className={`rounded-xl border px-3 py-2.5 text-xs font-bold uppercase cursor-pointer transition-colors ${
                        policy.globalTrustLevel === level
                          ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                          : 'bg-white border-[#D4DFD7] text-[#354B3E] hover:bg-[#F5F8F5]'
                      }`}
                    >
                      {level === 'copilot' ? 'Co-Pilot' : level}
                    </button>
                  ))}
                </div>

                <div className="space-y-3 pt-2 border-t border-[#E4ECE6]">
                  <h3 className="text-xs font-bold uppercase tracking-wide text-[#4D6457]">
                    Progressive Opt-In Switches (Full Autopilot Only)
                  </h3>
                  {(
                    [
                      {
                        key: 'switchRoutineReplies',
                        title: 'Switch A — Routine replies & reminders',
                        desc: 'Never runs on disputes, W-9, refunds, or voids.',
                        value: policy.switchRoutineReplies,
                      },
                      {
                        key: 'switchSavedClientsAutoSend',
                        title: 'Switch B — Auto-queue saved clients (10m cancel)',
                        desc: 'Only when all 6 safety gates & dollar cap pass.',
                        value: policy.switchSavedClientsAutoSend,
                      },
                      {
                        key: 'switchNewClientsAutoSend',
                        title: 'Switch C — Auto-queue new clients (10m cancel)',
                        desc: 'Off by default. Requires SPF/DKIM/DMARC pass.',
                        value: policy.switchNewClientsAutoSend,
                      },
                    ] as const
                  ).map((sw) => (
                    <label
                      key={sw.key}
                      className="flex items-start justify-between gap-3 rounded-xl border border-[#E4ECE6] p-3 cursor-pointer"
                    >
                      <div>
                        <p className="text-xs font-bold text-[#0D1912]">{sw.title}</p>
                        <p className="text-[11px] text-[#4D6457]">{sw.desc}</p>
                      </div>
                      <input
                        type="checkbox"
                        checked={sw.value}
                        disabled={busyKey === 'policy'}
                        onChange={(e) =>
                          void patchPolicy({ [sw.key]: e.target.checked }, `${sw.title} updated.`)
                        }
                        className="mt-1 h-4 w-4 accent-[#112A1F]"
                      />
                    </label>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-5">
                <h2 className="text-sm font-bold text-[#0D1912]">Guardrails &amp; Weekly Digest</h2>

                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-[#0D1912]">
                    Max Auto-Send Dollar Cap ($ USD equivalent)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={capDollars}
                      onChange={(e) => setCapDollars(e.target.value)}
                      className="flex-1 rounded-lg border border-[#D4DFD7] px-3 py-2 text-xs tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={busyKey === 'policy'}
                      onClick={() => {
                        const parsed = Math.max(0, Math.round(Number(capDollars) || 0));
                        void patchPolicy(
                          { maxAutoAmountMu: parsed * 100 },
                          `Dollar cap updated to $${parsed}.`
                        );
                      }}
                      className="rounded-full bg-[#112A1F] text-[#9FE870] px-4 py-2 text-xs font-bold cursor-pointer"
                    >
                      Save Cap
                    </button>
                  </div>
                  <p className="text-[11px] text-[#4D6457]">
                    Default is $0 (all invoices wait for human approval until you raise it).
                  </p>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-[#0D1912]">
                    Collection Reminder Tone
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {(['gentle', 'professional', 'firm'] as const).map((tone) => (
                      <button
                        key={tone}
                        type="button"
                        disabled={busyKey === 'policy'}
                        onClick={() =>
                          void patchPolicy({ collectionTone: tone }, `Tone set to ${tone}.`)
                        }
                        className={`rounded-lg border px-3 py-2 text-xs font-semibold capitalize cursor-pointer ${
                          policy.collectionTone === tone
                            ? 'bg-[#EAF1EC] border-[#112A1F] text-[#112A1F]'
                            : 'bg-white border-[#D4DFD7] text-[#4D6457]'
                        }`}
                      >
                        {tone}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-start justify-between gap-3 rounded-xl border border-[#E4ECE6] p-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-bold text-[#0D1912]">Weekly Cash Digest Email</p>
                    <p className="text-[11px] text-[#4D6457]">
                      Sent once per week with collected cash, overdue count, pending drafts, and
                      2026 tax cliff readiness.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={policy.weeklyDigestEnabled}
                    disabled={busyKey === 'policy'}
                    onChange={(e) =>
                      void patchPolicy(
                        { weeklyDigestEnabled: e.target.checked },
                        e.target.checked ? 'Weekly Cash Digest enabled.' : 'Weekly Cash Digest paused.'
                      )
                    }
                    className="mt-1 h-4 w-4 accent-[#112A1F]"
                  />
                </label>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
