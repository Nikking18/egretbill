'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Mail,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';

export interface ForwardingVerificationEntry {
  id: string;
  provider: 'gmail' | 'outlook' | 'other';
  targetKind: 'bill' | 'ar';
  confirmationCode: string | null;
  confirmationUrl: string | null;
  senderAuthStatus: 'pass' | 'fail' | 'unknown';
  receivedAt: string;
}

export interface ForwardingStatus {
  forwardedDraftsCount: number;
  arRepliesCount: number;
  recentVerifications: ForwardingVerificationEntry[];
}

type EmailProvider = 'gmail' | 'outlook' | 'other';
type ForwardingTarget = 'bill' | 'ar';

const GMAIL_SMART_FILTER =
  'subject:(invoice OR quote OR scope OR PO OR "ready to bill" OR "please bill") -from:egretbill.com';

const PROVIDER_STEPS: Record<EmailProvider, string[]> = {
  gmail: [
    'Open Gmail Settings (gear icon) → See all settings → Forwarding and POP/IMAP → Add a forwarding address, and paste your private address from Step 1.',
    'When Gmail sends a confirmation email, click "Check for Confirmation Code" below to copy the code, paste it back into Gmail, and press Verify.',
    'Go to Filters and Blocked Addresses → Create a new filter, paste the Smart Filter below into "Has the words", click Create filter, choose "Forward it to", and save.',
  ],
  outlook: [
    'Open Outlook Settings (gear icon) → Mail → Rules (or Forwarding) and choose to forward messages to your private address from Step 1.',
    'Add a keyword condition like "invoice", "quote", or "ready to bill" if you only want billing emails forwarded, then save.',
    'If Outlook sends a confirmation email first, click "Check for Confirmation Code" below to read and copy it right here.',
  ],
  other: [
    'Open your email app Settings and look for Rules, Filters, or Forwarding.',
    'Create a rule that forwards emails containing words like "invoice", "quote", or "ready to bill" to your private address from Step 1.',
    'If your email provider sends a confirmation email first, click "Check for Confirmation Code" below to read it here.',
  ],
};

function providerDisplayName(provider: EmailProvider): string {
  if (provider === 'gmail') return 'Gmail';
  if (provider === 'outlook') return 'Outlook';
  return 'Your email app';
}

function formatReceivedTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function InboxForwardingWizard({
  onClose,
  billAddress,
  arAddress,
  forwardingStatus,
  onCheckStatus,
  checking = false,
  initialTarget = 'bill',
}: {
  onClose: () => void;
  billAddress: string;
  arAddress: string;
  forwardingStatus: ForwardingStatus;
  onCheckStatus: () => void | Promise<void>;
  checking?: boolean;
  initialTarget?: ForwardingTarget;
}) {
  const [provider, setProvider] = useState<EmailProvider>('gmail');
  const [target, setTarget] = useState<ForwardingTarget>(initialTarget);
  const [copiedKey, setCopiedKey] = useState<'address' | 'filter' | 'code' | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const prevActive = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const raf = window.requestAnimationFrame(() => closeBtnRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      prevActive?.focus?.();
    };
  }, [onClose]);

  const activeAddress = target === 'bill' ? billAddress : arAddress;
  const latestVerification =
    forwardingStatus.recentVerifications.find((entry) => entry.targetKind === target) ?? null;
  const receivedCount =
    target === 'bill' ? forwardingStatus.forwardedDraftsCount : forwardingStatus.arRepliesCount;

  const testMailtoHref = billAddress
    ? `mailto:${billAddress}?subject=${encodeURIComponent(
        'Scope approval — Demo Client Co'
      )}&body=${encodeURIComponent(
        'Client: Demo Client Co (demo@example.com)\n2 hrs consulting @ $150/hr\nTerms: Net 15'
      )}`
    : '';

  const handleCopy = async (key: 'address' | 'filter' | 'code', value: string, label: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setCopyError(null);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } catch {
      setCopyError(`Could not copy ${label}. Select and copy it manually.`);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D1912]/55 backdrop-blur-[2px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="inbox-forwarding-wizard-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-3xl bg-[#F5F8F5] border border-[#D4DFD7] shadow-[0_24px_60px_rgba(13,25,18,0.28)]">
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-start justify-between gap-4 bg-white border-b border-[#D4DFD7] px-6 py-5 rounded-t-3xl">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#1A6E35] bg-[#EBF9E1] border border-[#B7E999] px-2.5 py-0.5 rounded-full">
              <Mail className="w-3 h-3" aria-hidden="true" />
              <span>60-Second Setup</span>
            </div>
            <h2
              id="inbox-forwarding-wizard-title"
              className="font-display text-xl font-extrabold tracking-[-0.03em] text-[#0D1912]"
            >
              Auto-forward emails to EgretBill
            </h2>
            <p className="text-xs text-[#4A5D52]">
              Forward only the emails you pick, and grab Gmail or Outlook confirmation codes right
              inside this window.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close setup guide"
            className="rounded-full p-2 text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912] cursor-pointer transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Provider Pills + Goal Toggle */}
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Email app">
              {(
                [
                  { id: 'gmail', label: 'Gmail / Google Workspace' },
                  { id: 'outlook', label: 'Outlook / Microsoft 365' },
                  { id: 'other', label: 'Apple Mail / Other' },
                ] as const
              ).map((item) => {
                const active = provider === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setProvider(item.id)}
                    className={`rounded-full px-3.5 py-2 text-xs font-bold border transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                        : 'bg-white border-[#D4DFD7] text-[#354B3E] hover:bg-[#EFF5F0]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            <div
              className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-2xl bg-white border border-[#D4DFD7] p-1"
              role="group"
              aria-label="Forwarding goal"
            >
              <button
                type="button"
                aria-pressed={target === 'bill'}
                onClick={() => setTarget('bill')}
                className={`rounded-xl px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                  target === 'bill'
                    ? 'bg-[#EBF9E1] border border-[#112A1F] text-[#0D1912]'
                    : 'border border-transparent text-[#4A5D52] hover:bg-[#F5F8F5]'
                }`}
              >
                <span className="block text-xs font-bold">New Invoice Drafts</span>
                <span className="block text-[11px] opacity-80 mt-0.5">
                  Turns scopes and quotes into drafts
                </span>
              </button>
              <button
                type="button"
                aria-pressed={target === 'ar'}
                onClick={() => setTarget('ar')}
                className={`rounded-xl px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                  target === 'ar'
                    ? 'bg-[#EBF9E1] border border-[#112A1F] text-[#0D1912]'
                    : 'border border-transparent text-[#4A5D52] hover:bg-[#F5F8F5]'
                }`}
              >
                <span className="block text-xs font-bold">
                  Auto-Pause Reminders on Client Replies
                </span>
                <span className="block text-[11px] opacity-80 mt-0.5">
                  Stops follow-ups the moment a client writes back
                </span>
              </button>
            </div>
          </div>

          {copyError && (
            <div
              role="alert"
              className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950"
            >
              {copyError}
            </div>
          )}

          {/* Step 1 */}
          <section className="rounded-2xl bg-white border border-[#D4DFD7] p-4 space-y-2.5">
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-[#112A1F] text-[#9FE870] font-mono text-[10px] font-bold inline-flex items-center justify-center">
                1
              </span>
              <h3 className="text-sm font-bold text-[#0D1912]">
                Copy your private EgretBill address
              </h3>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                readOnly
                value={activeAddress || 'Loading address...'}
                aria-label="Private EgretBill forwarding address"
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 rounded-xl border border-[#D4DFD7] bg-[#F5F8F5] px-3 py-2 font-mono text-[11.5px] text-[#0D1912] focus:outline-none focus:ring-2 focus:ring-[#9FE870]"
              />
              <button
                type="button"
                disabled={!activeAddress}
                onClick={() => void handleCopy('address', activeAddress, 'address')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold border transition-colors cursor-pointer disabled:opacity-50 shrink-0 ${
                  copiedKey === 'address'
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-[#112A1F] border-[#112A1F] text-[#9FE870] hover:bg-[#193B2C]'
                }`}
              >
                {copiedKey === 'address' ? (
                  <>
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Copied!</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Copy address</span>
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Step 2 */}
          <section className="rounded-2xl bg-white border border-[#D4DFD7] p-4 space-y-3">
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-[#112A1F] text-[#9FE870] font-mono text-[10px] font-bold inline-flex items-center justify-center">
                2
              </span>
              <h3 className="text-sm font-bold text-[#0D1912]">
                Follow 3 simple clicks in your email app
              </h3>
            </div>
            <ol className="space-y-2 text-xs text-[#354B3E] leading-relaxed list-decimal pl-5">
              {PROVIDER_STEPS[provider].map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>

            {provider === 'gmail' && (
              <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-bold text-[#0D1912]">Smart Filter (recommended)</p>
                  <button
                    type="button"
                    onClick={() => void handleCopy('filter', GMAIL_SMART_FILTER, 'Smart Filter')}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold border transition-colors cursor-pointer ${
                      copiedKey === 'filter'
                        ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                        : 'bg-white border-[#D4DFD7] text-[#112A1F] hover:bg-[#EFF5F0]'
                    }`}
                  >
                    {copiedKey === 'filter' ? (
                      <>
                        <Check className="w-3 h-3" aria-hidden="true" />
                        <span>Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" aria-hidden="true" />
                        <span>Copy Smart Filter</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="font-mono text-[11px] text-[#0D1912] bg-white border border-[#E4ECE6] rounded-lg px-2.5 py-2 break-all">
                  {GMAIL_SMART_FILTER}
                </p>
                <p className="text-[11px] text-[#4A5D52]">
                  Forwards only billing emails — never spam, receipts, or newsletters.
                </p>
              </div>
            )}
          </section>

          {/* Live Verification Code Panel */}
          <section className="rounded-2xl bg-white border border-[#D4DFD7] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[#1A6E35]" aria-hidden="true" />
                <h3 className="text-sm font-bold text-[#0D1912]">Confirmation code inbox</h3>
              </div>
              <button
                type="button"
                onClick={() => void onCheckStatus()}
                disabled={checking}
                className="inline-flex items-center gap-1.5 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] hover:bg-[#EFF5F0] px-3.5 py-1.5 text-xs font-bold text-[#0D1912] cursor-pointer disabled:opacity-60 transition-colors"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{checking ? 'Checking...' : 'Check for Confirmation Code'}</span>
              </button>
            </div>

            {latestVerification ? (
              <div className="rounded-xl bg-[#EBF9E1] border border-[#9CD67A] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-bold text-[#112A1F]">
                    <CheckCircle2 className="w-4 h-4 text-[#1A6E35]" aria-hidden="true" />
                    <span>
                      {providerDisplayName(latestVerification.provider)} confirmation received
                    </span>
                  </span>
                  <span className="text-[11px] text-[#354B3E]">
                    {formatReceivedTime(latestVerification.receivedAt)}
                  </span>
                </div>

                {latestVerification.confirmationCode && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white border border-[#B7E999] px-4 py-3">
                    <div>
                      <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#4A5D52]">
                        Confirmation Code
                      </p>
                      <p className="font-mono text-2xl font-extrabold tracking-[0.12em] text-[#0D1912] tabular-nums">
                        {latestVerification.confirmationCode}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy(
                          'code',
                          latestVerification.confirmationCode ?? '',
                          'confirmation code'
                        )
                      }
                      className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-bold transition-colors cursor-pointer ${
                        copiedKey === 'code'
                          ? 'bg-emerald-700 text-white'
                          : 'bg-[#112A1F] text-[#9FE870] hover:bg-[#193B2C]'
                      }`}
                    >
                      {copiedKey === 'code' ? (
                        <>
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Copied!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Copy Code</span>
                        </>
                      )}
                    </button>
                  </div>
                )}

                {latestVerification.confirmationUrl ? (
                  <a
                    href={latestVerification.confirmationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-[#112A1F] hover:text-[#1A6E35] underline underline-offset-4"
                  >
                    <span>Open official confirmation link</span>
                    <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  </a>
                ) : latestVerification.senderAuthStatus === 'fail' ? (
                  <p className="text-[11px] text-amber-900">
                    Sender check did not pass, so the link was hidden for your safety.
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="rounded-xl bg-[#F5F8F5] border border-dashed border-[#C0CFC4] px-4 py-3 text-xs text-[#4A5D52]">
                No confirmation email received yet for this address. It will never turn into a junk
                draft or pause reminders — click{' '}
                <span className="font-semibold text-[#0D1912]">Check for Confirmation Code</span>{' '}
                a few seconds after adding it in your email app.
              </div>
            )}
          </section>

          {/* Step 3 */}
          <section className="rounded-2xl bg-white border border-[#D4DFD7] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-[#112A1F] text-[#9FE870] font-mono text-[10px] font-bold inline-flex items-center justify-center">
                  3
                </span>
                <h3 className="text-sm font-bold text-[#0D1912]">Test it in 10 seconds</h3>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                  receivedCount > 0
                    ? 'bg-emerald-50 border border-emerald-200 text-emerald-800'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                {receivedCount} {target === 'bill' ? 'forwarded emails' : 'client replies'} received
                so far
              </span>
            </div>
            <p className="text-xs text-[#4A5D52] leading-relaxed">
              Send a quick sample email to your invoice intake address to watch it appear in your
              draft queue in seconds.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-3">
              {testMailtoHref ? (
                <a
                  href={testMailtoHref}
                  className="inline-flex items-center gap-2 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-2 text-xs font-bold transition-colors"
                >
                  <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Send Test Email from My Inbox</span>
                </a>
              ) : (
                <span className="text-xs text-[#4A5D52]">Address still loading...</span>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] px-4 py-2 text-xs font-bold text-[#0D1912] cursor-pointer transition-colors"
              >
                Done
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
