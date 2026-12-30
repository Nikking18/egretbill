'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Bot,
  Check,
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
import { useAuthBridge } from './AuthBridgeProvider';
import {
  InboxForwardingWizard,
  type ForwardingStatus,
} from './InboxForwardingWizard';
import { PaymentMatcherPanel } from './PaymentMatcherPanel';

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

interface DraftLineItemPreview {
  description?: string;
  quantity?: number;
  unitPrice?: number;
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
    lineItems?: DraftLineItemPreview[];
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

interface AdaptersStatus {
  llmConfigured: boolean;
  llmProvider: string;
  llmModel: string;
  qstashConfigured: boolean;
  killSwitchActive: boolean;
}

type ActiveTab = 'drafts' | 'match' | 'inbox' | 'actions' | 'settings';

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

function formatMajor(amount: number | undefined, currencyCode = 'USD'): string {
  const safe = Number(amount ?? 0);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currencyCode.toUpperCase(),
    }).format(Number.isFinite(safe) ? safe : 0);
  } catch {
    return `${currencyCode} ${(Number.isFinite(safe) ? safe : 0).toFixed(2)}`;
  }
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function confidenceBadgeClass(confPct: number): string {
  if (confPct >= 90) {
    return 'bg-emerald-50 border-emerald-200 text-emerald-800';
  }
  if (confPct >= 70) {
    return 'bg-amber-50 border-amber-200 text-amber-900';
  }
  return 'bg-slate-100 border-slate-200 text-slate-700';
}

function threadStatusPillClass(status: ArThreadRow['status']): string {
  if (status === 'disputed') return 'bg-rose-50 border-rose-200 text-rose-800';
  if (status === 'open') return 'bg-amber-50 border-amber-200 text-amber-900';
  if (status === 'resolved') return 'bg-emerald-50 border-emerald-200 text-emerald-800';
  return 'bg-slate-100 border-slate-200 text-slate-700';
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#9FE870] focus-visible:ring-offset-2 ${
        checked
          ? 'bg-[#112A1F] border-[#112A1F]'
          : 'bg-[#DCE5DF] border-[#C5D2C9]'
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-block h-4 w-4 transform rounded-full transition-transform shadow-xs ${
          checked ? 'translate-x-5.5 bg-[#9FE870]' : 'translate-x-1 bg-white'
        }`}
      />
    </button>
  );
}

export function AutopilotClient() {
  const { data: authData, isPending: authPending } = useAuthBridge();
  const isSignedIn = Boolean(authData?.user);

  const [activeTab, setActiveTab] = useState<ActiveTab>('drafts');
  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [signedOutError, setSignedOutError] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'bill' | 'ar' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [policy, setPolicy] = useState<AutopilotPolicy | null>(null);
  const [addresses, setAddresses] = useState<{ bill: string; ar: string }>({ bill: '', ar: '' });
  const [forwardingStatus, setForwardingStatus] = useState<ForwardingStatus>({
    forwardedDraftsCount: 0,
    arRepliesCount: 0,
    recentVerifications: [],
  });
  const [recentVerificationTarget, setRecentVerificationTarget] = useState<'bill' | 'ar' | null>(
    null
  );
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardInitialTarget, setWizardInitialTarget] = useState<'bill' | 'ar'>('bill');
  const [checkingForwarding, setCheckingForwarding] = useState(false);
  const [adapters, setAdapters] = useState<AdaptersStatus | null>(null);
  const [drafts, setDrafts] = useState<InboundDraftRow[]>([]);
  const [threads, setThreads] = useState<ArThreadRow[]>([]);
  const [actions, setActions] = useState<AgentActionRow[]>([]);

  const [pasteSubject, setPasteSubject] = useState('');
  const [pasteText, setPasteText] = useState('');
  const [capDollars, setCapDollars] = useState('0');

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  const refreshForwardingStatus = useCallback(async () => {
    setCheckingForwarding(true);
    try {
      const res = await fetch('/api/v1/autopilot/policy', { cache: 'no-store' });
      if (!res.ok) return;
      const pData = (await res.json()) as { forwardingStatus?: ForwardingStatus };
      const nextForwarding: ForwardingStatus = {
        forwardedDraftsCount: Number(pData.forwardingStatus?.forwardedDraftsCount ?? 0),
        arRepliesCount: Number(pData.forwardingStatus?.arRepliesCount ?? 0),
        recentVerifications: Array.isArray(pData.forwardingStatus?.recentVerifications)
          ? pData.forwardingStatus.recentVerifications
          : [],
      };
      const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
      const freshVerification = nextForwarding.recentVerifications.find((entry) => {
        const ts = Date.parse(entry.receivedAt);
        return (
          Number.isFinite(ts) &&
          ts >= cutoffMs &&
          Boolean(entry.confirmationCode || entry.confirmationUrl)
        );
      });
      setForwardingStatus(nextForwarding);
      setRecentVerificationTarget(freshVerification ? freshVerification.targetKind : null);
    } finally {
      setCheckingForwarding(false);
    }
  }, []);

  useEffect(() => {
    if (authPending || !isSignedIn) {
      return;
    }
    let active = true;
    (async () => {
      try {
        const [pRes, dRes, iRes, aRes] = await Promise.all([
          fetch('/api/v1/autopilot/policy', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/drafts', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/inbox', { cache: 'no-store' }),
          fetch('/api/v1/autopilot/actions', { cache: 'no-store' }),
        ]);
        if (!active) return;
        if (pRes.status === 401) {
          setSignedOutError(true);
          return;
        }
        if (!pRes.ok) {
          const body = (await pRes.json().catch(() => ({}))) as { message?: string };
          throw new Error(body.message || 'Could not load Autopilot settings.');
        }

        const pData = (await pRes.json()) as {
          policy: AutopilotPolicy;
          inboundAddresses: { bill: string; ar: string };
          forwardingStatus?: ForwardingStatus;
          adapters: AdaptersStatus;
        };
        const dData = dRes.ok ? ((await dRes.json()) as { drafts?: InboundDraftRow[] }) : {};
        const iData = iRes.ok ? ((await iRes.json()) as { threads?: ArThreadRow[] }) : {};
        const aData = aRes.ok ? ((await aRes.json()) as { actions?: AgentActionRow[] }) : {};

        if (!active) return;
        const nextForwarding: ForwardingStatus = {
          forwardedDraftsCount: Number(pData.forwardingStatus?.forwardedDraftsCount ?? 0),
          arRepliesCount: Number(pData.forwardingStatus?.arRepliesCount ?? 0),
          recentVerifications: Array.isArray(pData.forwardingStatus?.recentVerifications)
            ? pData.forwardingStatus.recentVerifications
            : [],
        };
        const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
        const freshVerification = nextForwarding.recentVerifications.find((entry) => {
          const ts = Date.parse(entry.receivedAt);
          return (
            Number.isFinite(ts) &&
            ts >= cutoffMs &&
            Boolean(entry.confirmationCode || entry.confirmationUrl)
          );
        });
        setSignedOutError(false);
        setPolicy(pData.policy);
        setAddresses(pData.inboundAddresses);
        setForwardingStatus(nextForwarding);
        setRecentVerificationTarget(freshVerification ? freshVerification.targetKind : null);
        setAdapters(pData.adapters);
        setCapDollars(String(Math.round((pData.policy.maxAutoAmountMu ?? 0) / 100)));
        setDrafts(Array.isArray(dData.drafts) ? dData.drafts : []);
        setThreads(Array.isArray(iData.threads) ? iData.threads : []);
        setActions(Array.isArray(aData.actions) ? aData.actions : []);
        setError(null);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load Autopilot workbench.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [authPending, isSignedIn, refreshTick]);

  const copyText = async (field: 'bill' | 'ar', label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setNotice(`Copied ${label}.`);
      setError(null);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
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
      setNotice(
        resumeReminders ? 'Thread resolved and reminders resumed.' : 'Thread marked resolved.'
      );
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

  if ((!authPending && !isSignedIn) || signedOutError) {
    return (
      <div className="max-w-lg mx-auto bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center shadow-xs mt-6 space-y-5">
        <div className="w-12 h-12 rounded-2xl bg-[#112A1F] text-[#9FE870] mx-auto flex items-center justify-center">
          <Bot className="w-6 h-6" aria-hidden="true" />
        </div>
        <div className="space-y-2">
          <h1 className="font-display text-2xl font-extrabold tracking-[-0.03em] text-[#0D1912]">
            Sign in to open Autopilot
          </h1>
          <p className="text-sm text-[#4A5D52] leading-relaxed">
            Your signed email intake addresses, Co-Pilot draft queue, AR reply auto-pause inbox,
            and Trust Dial guardrails are private to your workspace.
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
          <Link
            href="/login?next=/autopilot"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-6 h-11 text-sm font-bold transition-colors"
          >
            <span>Sign in</span>
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </Link>
          <Link
            href="/sign-up?next=/autopilot"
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

  const pendingDraftsCount = drafts.filter((d) => d.reviewStatus === 'pending').length;
  const openThreadsCount = threads.filter(
    (t) => t.status === 'open' || t.status === 'disputed'
  ).length;
  const trustLabel =
    policy?.globalTrustLevel === 'autopilot'
      ? 'Autopilot · Full Autopilot'
      : policy?.globalTrustLevel === 'off'
        ? 'Autopilot · Paused'
        : 'Autopilot · Co-Pilot Default';
  const capUsdWhole = Math.round((policy?.maxAutoAmountMu ?? 0) / 100);

  return (
    <div className="space-y-6">
      {/* Light-Canvas Editorial Header */}
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-[#1A6E35] bg-[#EBF9E1] border border-[#B7E999] px-2.5 py-1 rounded-full mb-2">
            <Bot className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{trustLabel}</span>
          </div>
          <h1 className="font-display text-3xl font-extrabold tracking-[-0.035em] text-[#0D1912] leading-tight">
            Autopilot
          </h1>
          <p className="text-sm text-[#4A5D52] mt-1 max-w-2xl">
            Turn forwarded emails and pasted notes into 1-tap invoice drafts, auto-pause reminders
            on replies, and hold autonomous sends for a 10-minute cancel window.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {adapters && (
            <div
              title={adapters.llmConfigured ? adapters.llmModel : 'Deterministic Smart Paste'}
              className="inline-flex items-center gap-2 bg-[#112A1F] text-white pl-2.5 pr-4 h-10 rounded-full shadow-[0_6px_16px_rgba(17,42,31,0.14)] text-xs font-semibold"
            >
              <span className="w-5 h-5 rounded-full bg-[#9FE870] text-[#0B1F16] inline-flex items-center justify-center">
                <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
              <span>
                {adapters.llmConfigured ? 'Gemma 4 · Zero Retention' : 'Smart Paste Mode'}
              </span>
            </div>
          )}
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full bg-white border border-[#D4DFD7] hover:bg-[#EFF5F0] text-xs font-semibold text-[#0D1912] transition-colors"
          >
            <span>Pipeline</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
          <button
            type="button"
            onClick={triggerRefresh}
            className="inline-flex items-center gap-1.5 h-10 px-4 rounded-full bg-white border border-[#D4DFD7] hover:bg-[#EFF5F0] text-xs font-semibold text-[#0D1912] cursor-pointer transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {/* Compact Operations Strip */}
      <div className="bg-white border border-[#D4DFD7] rounded-2xl px-5 py-3.5 shadow-[0_1px_2px_rgba(13,25,18,0.04)] flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-[#4A5D52] font-medium">Pending drafts</span>
            <span className="font-mono font-bold text-[#0D1912] tabular-nums bg-[#EFF5F0] px-2 py-0.5 rounded-full">
              {pendingDraftsCount}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[#4A5D52] font-medium">Open replies</span>
            <span className="font-mono font-bold text-[#0D1912] tabular-nums bg-[#EFF5F0] px-2 py-0.5 rounded-full">
              {openThreadsCount}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[#4A5D52] font-medium">Auto-send cap</span>
            <span className="font-mono font-bold text-[#0D1912] tabular-nums">
              ${capUsdWhole.toLocaleString('en-US')} USD
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[#4A5D52] font-medium">Weekly digest</span>
            <span
              className={`font-mono text-[11px] font-bold px-2 py-0.5 rounded-full ${
                policy?.weeklyDigestEnabled
                  ? 'bg-[#EBF9E1] text-[#1A6E35]'
                  : 'bg-slate-100 text-slate-600'
              }`}
            >
              {policy?.weeklyDigestEnabled ? 'Active' : 'Paused'}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-4 text-xs font-semibold">
          <Link
            href="/dashboard"
            className="text-[#4A5D52] hover:text-[#112A1F] underline underline-offset-4"
          >
            Pipeline
          </Link>
          <Link
            href="/tax-prep"
            className="text-[#4A5D52] hover:text-[#112A1F] underline underline-offset-4"
          >
            Tax Prep
          </Link>
        </div>
      </div>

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
          className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900"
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

      {/* Segmented Control Pill Bar */}
      <div
        className="inline-flex flex-wrap rounded-2xl sm:rounded-full bg-white border border-[#D4DFD7] p-1 shadow-[0_1px_2px_rgba(13,25,18,0.04)] gap-1"
        role="tablist"
        aria-label="Autopilot views"
      >
        {(
          [
            { id: 'drafts', label: 'Drafts & Intake', count: pendingDraftsCount, icon: Sparkles },
            { id: 'match', label: 'Match Payments', count: 0, icon: ArrowLeftRight },
            { id: 'inbox', label: 'AR Inbox', count: openThreadsCount, icon: Inbox },
            { id: 'actions', label: 'Activity Ledger', count: 0, icon: Clock },
            { id: 'settings', label: 'Trust Dial', count: 0, icon: ShieldCheck },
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
              className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-bold transition-colors cursor-pointer ${
                isActive
                  ? 'bg-[#112A1F] text-[#9FE870]'
                  : 'text-[#354B3E] hover:bg-[#EFF5F0] hover:text-[#0D1912]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{tab.label}</span>
              {tab.count > 0 && (
                <span
                  className={`font-mono text-[10px] px-1.5 py-0.5 rounded-full tabular-nums leading-none ${
                    isActive
                      ? 'bg-[#9FE870] text-[#0B1F16]'
                      : 'bg-[#EFF5F0] text-[#112A1F]'
                  }`}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {authPending || loading ? (
        <div className="rounded-2xl bg-white border border-[#D4DFD7] p-12 flex items-center justify-center gap-2 text-sm text-[#4A5D52]">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          Loading Autopilot workbench…
        </div>
      ) : (
        <>
          {/* TAB 1: Drafts & Intake */}
          {activeTab === 'drafts' && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
              <div className="space-y-4">
                <div className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3 shadow-[0_1px_2px_rgba(13,25,18,0.04)]">
                  <div className="flex items-center gap-2">
                    <Mail className="w-4 h-4 text-[#112A1F]" aria-hidden="true" />
                    <h2 className="text-sm font-bold text-[#0D1912]">Signed Intake Addresses</h2>
                  </div>
                  <p className="text-[11px] text-[#4A5D52] leading-relaxed">
                    Forward client emails or scopes to create drafts automatically, or reply-to your
                    AR address to pause reminders on reply.
                  </p>
                  <div className="space-y-2.5 text-xs">
                    <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] p-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
                          Forward-to-Invoice
                        </p>
                        <p className="font-mono text-[11px] text-[#0D1912] truncate mt-0.5">
                          {addresses.bill || '—'}
                        </p>
                      </div>
                      {addresses.bill && (
                        <button
                          type="button"
                          onClick={() => void copyText('bill', 'bill+ address', addresses.bill)}
                          className="p-2 rounded-lg hover:bg-white border border-transparent hover:border-[#D4DFD7] text-[#112A1F] cursor-pointer transition-colors shrink-0"
                          aria-label="Copy bill address"
                        >
                          {copiedField === 'bill' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-700" aria-hidden="true" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                    <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] p-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-mono text-[10px] font-bold uppercase tracking-wide text-[#4A5D52]">
                          AR Reply Auto-Pause
                        </p>
                        <p className="font-mono text-[11px] text-[#0D1912] truncate mt-0.5">
                          {addresses.ar || '—'}
                        </p>
                      </div>
                      {addresses.ar && (
                        <button
                          type="button"
                          onClick={() => void copyText('ar', 'ar+ address', addresses.ar)}
                          className="p-2 rounded-lg hover:bg-white border border-transparent hover:border-[#D4DFD7] text-[#112A1F] cursor-pointer transition-colors shrink-0"
                          aria-label="Copy AR reply address"
                        >
                          {copiedField === 'ar' ? (
                            <Check className="w-3.5 h-3.5 text-emerald-700" aria-hidden="true" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="pt-1 space-y-2">
                    <button
                      type="button"
                      onClick={() => {
                        setWizardInitialTarget('bill');
                        setWizardOpen(true);
                      }}
                      className="w-full inline-flex items-center justify-center gap-2 rounded-full border border-[#112A1F] bg-[#EBF9E1] hover:bg-[#DCF3CE] text-[#112A1F] px-3.5 py-2 text-xs font-bold transition-colors cursor-pointer"
                    >
                      <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>60-Second Auto-Forward Guide</span>
                    </button>
                    {recentVerificationTarget !== null && (
                      <button
                        type="button"
                        onClick={() => {
                          setWizardInitialTarget(recentVerificationTarget);
                          setWizardOpen(true);
                        }}
                        className="w-full inline-flex items-center justify-center gap-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-1.5 text-[11px] font-bold transition-colors cursor-pointer"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Confirmation code ready — View code</span>
                      </button>
                    )}
                    {forwardingStatus.forwardedDraftsCount > 0 && (
                      <p className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-800 px-1">
                        <span
                          className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0"
                          aria-hidden="true"
                        />
                        <span>
                          Auto-forwarding active · {forwardingStatus.forwardedDraftsCount} received
                        </span>
                      </p>
                    )}
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleCreatePasteDraft(e)}
                  className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3 shadow-[0_1px_2px_rgba(13,25,18,0.04)]"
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
                    className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-2 text-xs text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                  />
                  <textarea
                    rows={5}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder="Paste client email, scope approval, or line items (e.g. '10 hrs UX design @ $120/hr for Acme Corp, acme@example.com')"
                    className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-2.5 text-xs text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
                    required
                  />
                  <button
                    type="submit"
                    disabled={busyKey === 'paste'}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-2.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    {busyKey === 'paste' && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    )}
                    Extract Draft
                  </button>
                </form>
              </div>

              <div className="lg:col-span-2 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-[#0D1912]">Draft Review Queue</h2>
                  <span className="font-mono text-[11px] text-[#4A5D52] tabular-nums">
                    {drafts.length} total
                  </span>
                </div>
                {drafts.length === 0 ? (
                  <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-10 text-center space-y-2">
                    <Sparkles className="w-5 h-5 text-[#4A5D52] mx-auto" aria-hidden="true" />
                    <p className="text-sm font-semibold text-[#0D1912]">No drafts in queue</p>
                    <p className="text-xs text-[#4A5D52] max-w-sm mx-auto">
                      Paste job notes on the left or forward an email to your signed{' '}
                      <span className="font-mono">bill+</span> address to generate a draft.
                    </p>
                  </div>
                ) : (
                  drafts.map((d) => {
                    const confPct = Math.round((d.confidenceBps ?? 0) / 100);
                    const currencyCode = d.computedPreviewJson?.currencyCode || 'USD';
                    const total = formatMu(d.computedPreviewJson?.grandTotalMu, currencyCode);
                    const lines = Array.isArray(d.computedPreviewJson?.lineItems)
                      ? d.computedPreviewJson.lineItems
                      : [];
                    const previewLines = lines.slice(0, 3);
                    const extraLines = Math.max(0, lines.length - previewLines.length);

                    return (
                      <article
                        key={d.id}
                        className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3.5 shadow-[0_1px_2px_rgba(13,25,18,0.04)]"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-bold text-[#0D1912]">{d.subject}</h3>
                              <span className="rounded-full bg-[#EFF5F0] border border-[#D4DFD7] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#112A1F]">
                                {d.sourceChannel.replace('_', ' ')}
                              </span>
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold capitalize text-slate-700">
                                {d.reviewStatus.replace('_', ' ')}
                              </span>
                              <span
                                className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold tabular-nums ${confidenceBadgeClass(
                                  confPct
                                )}`}
                              >
                                {confPct}% match
                              </span>
                            </div>
                            <p className="text-xs text-[#4A5D52]">
                              {d.extractedJson?.clientName || 'Unknown client'}
                              {d.extractedJson?.clientEmail
                                ? ` · ${d.extractedJson.clientEmail}`
                                : ''}
                              {` · Auth: ${d.senderAuthStatus}`}
                              {d.createdAt ? ` · ${formatTimestamp(d.createdAt)}` : ''}
                            </p>
                          </div>
                          <p className="text-lg font-extrabold text-[#0D1912] tabular-nums shrink-0">
                            {total}
                          </p>
                        </div>

                        {previewLines.length > 0 && (
                          <div className="rounded-xl bg-[#F5F8F5] border border-[#E2EAE4] px-3.5 py-2.5 space-y-1.5">
                            {previewLines.map((li, idx) => (
                              <div
                                key={`${d.id}-li-${idx}`}
                                className="flex items-baseline justify-between gap-3 text-xs"
                              >
                                <span className="text-[#283B30] truncate">
                                  {li.description || 'Line item'}
                                </span>
                                <span className="font-mono text-[11px] text-[#4A5D52] tabular-nums shrink-0">
                                  {li.quantity ?? 1} × {formatMajor(li.unitPrice, currencyCode)}
                                </span>
                              </div>
                            ))}
                            {extraLines > 0 && (
                              <p className="text-[11px] text-[#4A5D52] font-medium">
                                +{extraLines} more {extraLines === 1 ? 'line item' : 'line items'}
                              </p>
                            )}
                          </div>
                        )}

                        {d.statedVsComputedMismatch && (
                          <div className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                            <AlertTriangle
                              className="w-3.5 h-3.5 shrink-0 text-amber-700"
                              aria-hidden="true"
                            />
                            <span>
                              Math mismatch flagged: source text stated total does not match
                              computed line-item math. Review before approving.
                            </span>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {d.reviewStatus === 'pending' && (
                            <>
                              <button
                                type="button"
                                disabled={busyKey === `approve:${d.id}`}
                                onClick={() => void handleApproveDraft(d.id, false)}
                                className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-white px-4 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                              >
                                Approve Draft
                              </button>
                              <button
                                type="button"
                                disabled={
                                  busyKey === `approve:${d.id}` || !d.extractedJson?.clientEmail
                                }
                                onClick={() => void handleApproveDraft(d.id, true)}
                                className="rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] px-4 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                              >
                                Approve &amp; Queue 10m Send
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === `reject:${d.id}`}
                                onClick={() => void handleRejectDraft(d.id)}
                                className="rounded-full border border-[#D4DFD7] hover:bg-rose-50 hover:border-rose-200 hover:text-rose-800 px-3.5 py-1.5 text-xs font-semibold text-[#4A5D52] cursor-pointer disabled:opacity-50 transition-colors"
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
                              className="rounded-full bg-rose-600 hover:bg-rose-700 text-white px-4 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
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

          {/* TAB 1b: Smart Payment Matching */}
          {activeTab === 'match' && <PaymentMatcherPanel onApplied={triggerRefresh} />}

          {/* TAB 2: AR Inbox */}
          {activeTab === 'inbox' && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#0D1912]">AR Reply Inbox</h2>
                <span className="text-xs text-[#4A5D52]">
                  Every reply auto-pauses reminders deterministically
                </span>
              </div>
              {threads.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-10 text-center space-y-2">
                  <Inbox className="w-5 h-5 text-[#4A5D52] mx-auto" aria-hidden="true" />
                  <p className="text-sm font-semibold text-[#0D1912]">Inbox is clear</p>
                  <p className="text-xs text-[#4A5D52] max-w-sm mx-auto">
                    Replies sent to your signed <span className="font-mono">ar+</span> address
                    appear here and immediately halt follow-up reminders.
                  </p>
                </div>
              ) : (
                threads.map((t) => (
                  <article
                    key={t.id}
                    className="rounded-2xl bg-white border border-[#D4DFD7] p-5 space-y-3.5 shadow-[0_1px_2px_rgba(13,25,18,0.04)]"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-[#0D1912]">{t.subject}</h3>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${threadStatusPillClass(
                              t.status
                            )}`}
                          >
                            {t.status}
                          </span>
                          {t.autoRemindersPaused && (
                            <span className="rounded-full bg-[#EFF5F0] border border-[#D4DFD7] px-2 py-0.5 text-[10px] font-semibold text-[#1A6E35]">
                              Reminders paused
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#4A5D52]">
                          {t.clientEmail}
                          {t.lastMessageAt ? ` · ${formatTimestamp(t.lastMessageAt)}` : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={busyKey === `thread:${t.id}`}
                          onClick={() => void handleResolveThread(t.id, false)}
                          className="rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-3.5 py-1.5 text-xs font-semibold text-[#0D1912] cursor-pointer disabled:opacity-50 transition-colors"
                        >
                          Resolve
                        </button>
                        {t.autoRemindersPaused && (
                          <button
                            type="button"
                            disabled={busyKey === `thread:${t.id}`}
                            onClick={() => void handleResolveThread(t.id, true)}
                            className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-3.5 py-1.5 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                          >
                            Resolve &amp; Resume Reminders
                          </button>
                        )}
                      </div>
                    </div>
                    {t.messages.slice(-2).map((m) => (
                      <div
                        key={m.id}
                        className="rounded-xl bg-[#F5F8F5] border border-[#E2EAE4] p-3.5 text-xs text-[#283B30] whitespace-pre-wrap leading-relaxed"
                      >
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="font-mono text-[10px] font-bold uppercase text-[#4A5D52]">
                            {m.direction} · {m.fromAddress}
                          </span>
                          <span className="font-mono text-[10px] text-[#7A8F82]">
                            {formatTimestamp(m.createdAt)}
                          </span>
                        </div>
                        {m.sanitizedText || '(empty body)'}
                      </div>
                    ))}
                  </article>
                ))
              )}
            </section>
          )}

          {/* TAB 3: Activity Ledger */}
          {activeTab === 'actions' && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#0D1912]">Immutable Activity Ledger</h2>
                <span className="font-mono text-[11px] text-[#4A5D52] tabular-nums">
                  {actions.length} recorded
                </span>
              </div>
              {actions.length === 0 ? (
                <div className="rounded-2xl bg-white border border-dashed border-[#C0CFC4] p-10 text-center space-y-2">
                  <Clock className="w-5 h-5 text-[#4A5D52] mx-auto" aria-hidden="true" />
                  <p className="text-sm font-semibold text-[#0D1912]">No activity yet</p>
                  <p className="text-xs text-[#4A5D52] max-w-sm mx-auto">
                    Every draft extraction, auto-pause, delayed send, and undo is logged here with
                    its trust mode and reasoning.
                  </p>
                </div>
              ) : (
                <div className="rounded-2xl bg-white border border-[#D4DFD7] divide-y divide-[#E4ECE6] overflow-hidden shadow-[0_1px_2px_rgba(13,25,18,0.04)]">
                  {actions.map((a) => (
                    <div
                      key={a.id}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold text-[#0D1912]">
                            {a.actionType}
                          </span>
                          <span className="rounded-full bg-[#EFF5F0] border border-[#D4DFD7] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#112A1F]">
                            {a.trustMode}
                          </span>
                          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold capitalize text-slate-700">
                            {a.status}
                          </span>
                          <span className="font-mono text-[10px] text-[#7A8F82]">
                            {formatTimestamp(a.createdAt)}
                          </span>
                        </div>
                        <p className="text-xs text-[#4A5D52] leading-relaxed">{a.reasoning}</p>
                      </div>
                      {(a.status === 'queued' || a.status === 'executed') && (
                        <button
                          type="button"
                          disabled={busyKey === `undo:${a.id}`}
                          onClick={() => void handleUndoAction(a.id)}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-3.5 py-1.5 text-xs font-semibold text-[#0D1912] cursor-pointer shrink-0 disabled:opacity-50 transition-colors"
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

          {/* TAB 4: Trust Dial */}
          {activeTab === 'settings' && policy && (
            <section className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              <div className="rounded-2xl bg-white border border-[#D4DFD7] p-6 space-y-5 shadow-[0_1px_2px_rgba(13,25,18,0.04)]">
                <div>
                  <h2 className="text-sm font-bold text-[#0D1912]">Global Trust Dial</h2>
                  <p className="text-xs text-[#4A5D52] mt-0.5">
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
                      className={`rounded-xl border px-3 py-2.5 text-xs font-bold uppercase cursor-pointer transition-colors disabled:opacity-50 ${
                        policy.globalTrustLevel === level
                          ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                          : 'bg-white border-[#D4DFD7] text-[#354B3E] hover:bg-[#F5F8F5]'
                      }`}
                    >
                      {level === 'copilot' ? 'Co-Pilot' : level}
                    </button>
                  ))}
                </div>

                <div className="space-y-3 pt-3 border-t border-[#E4ECE6]">
                  <h3 className="font-mono text-[10.5px] font-bold uppercase tracking-[0.06em] text-[#4A5D52]">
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
                    <div
                      key={sw.key}
                      className="flex items-start justify-between gap-4 rounded-xl border border-[#E4ECE6] bg-[#FBFDFB] p-3.5"
                    >
                      <div className="space-y-0.5">
                        <p className="text-xs font-bold text-[#0D1912]">{sw.title}</p>
                        <p className="text-[11px] text-[#4A5D52]">{sw.desc}</p>
                      </div>
                      <ToggleSwitch
                        checked={sw.value}
                        disabled={busyKey === 'policy'}
                        label={sw.title}
                        onToggle={(next) =>
                          void patchPolicy({ [sw.key]: next }, `${sw.title} updated.`)
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-2xl bg-white border border-[#D4DFD7] p-6 space-y-5 shadow-[0_1px_2px_rgba(13,25,18,0.04)]">
                <h2 className="text-sm font-bold text-[#0D1912]">Guardrails &amp; Weekly Digest</h2>

                <div className="space-y-2">
                  <label
                    htmlFor="autopilot-cap-dollars"
                    className="block text-xs font-semibold text-[#0D1912]"
                  >
                    Max Auto-Send Dollar Cap ($ USD equivalent)
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="autopilot-cap-dollars"
                      type="number"
                      min="0"
                      step="1"
                      value={capDollars}
                      onChange={(e) => setCapDollars(e.target.value)}
                      className="flex-1 rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3 py-2 text-xs font-mono tabular-nums text-[#0D1912] focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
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
                      className="rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
                    >
                      Save Cap
                    </button>
                  </div>
                  <p className="text-[11px] text-[#4A5D52]">
                    Default is $0 (all invoices wait for human approval until you raise it).
                  </p>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-semibold text-[#0D1912]">Collection Reminder Tone</p>
                  <div className="grid grid-cols-3 gap-2">
                    {(['gentle', 'professional', 'firm'] as const).map((tone) => (
                      <button
                        key={tone}
                        type="button"
                        disabled={busyKey === 'policy'}
                        onClick={() =>
                          void patchPolicy({ collectionTone: tone }, `Tone set to ${tone}.`)
                        }
                        className={`rounded-xl border px-3 py-2 text-xs font-semibold capitalize cursor-pointer disabled:opacity-50 transition-colors ${
                          policy.collectionTone === tone
                            ? 'bg-[#EBF9E1] border-[#112A1F] text-[#0D1912]'
                            : 'bg-white border-[#D4DFD7] text-[#4A5D52] hover:bg-[#F5F8F5]'
                        }`}
                      >
                        {tone}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-start justify-between gap-4 rounded-xl border border-[#E4ECE6] bg-[#FBFDFB] p-3.5">
                  <div className="space-y-0.5">
                    <p className="text-xs font-bold text-[#0D1912]">Weekly Cash Digest Email</p>
                    <p className="text-[11px] text-[#4A5D52]">
                      Sent once per week with collected cash, overdue count, pending drafts, and
                      2026 tax cliff readiness.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={policy.weeklyDigestEnabled}
                    disabled={busyKey === 'policy'}
                    label="Weekly Cash Digest Email"
                    onToggle={(next) =>
                      void patchPolicy(
                        { weeklyDigestEnabled: next },
                        next ? 'Weekly Cash Digest enabled.' : 'Weekly Cash Digest paused.'
                      )
                    }
                  />
                </div>
              </div>
            </section>
          )}
        </>
      )}

      {wizardOpen && (
        <InboxForwardingWizard
          onClose={() => setWizardOpen(false)}
          billAddress={addresses.bill}
          arAddress={addresses.ar}
          forwardingStatus={forwardingStatus}
          onCheckStatus={refreshForwardingStatus}
          checking={checkingForwarding}
          initialTarget={wizardInitialTarget}
        />
      )}
    </div>
  );
}
