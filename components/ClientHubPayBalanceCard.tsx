'use client';

import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Landmark,
  Loader2,
  Send,
} from 'lucide-react';
import { formatCurrency } from '../lib/calculations';
import { sanitizeSafeUrl } from '../lib/safeUrl';

export interface ClientHubBalanceBucket {
  currencyCode: string;
  currencySymbol: string;
  invoiceCount: number;
  balanceDue: number;
  balanceDueMu: number;
}

export interface ClientHubPayBalanceCardProps {
  token: string;
  businessName: string;
  defaultName?: string;
  defaultEmail?: string;
  currencyBuckets: ClientHubBalanceBucket[];
  openInvoices: Array<{ id: string; invoiceNumber: string }>;
  statementPaymentLink: string;
  statementPaymentInstructions: string;
  clientHubEnabled: boolean;
  paymentSentSig?: string;
  paymentSentExp?: string;
}

export function ClientHubPayBalanceCard({
  token,
  businessName,
  defaultName = '',
  defaultEmail = '',
  currencyBuckets,
  openInvoices,
  statementPaymentLink,
  statementPaymentInstructions,
  clientHubEnabled,
  paymentSentSig = '',
  paymentSentExp = '',
}: ClientHubPayBalanceCardProps) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [method, setMethod] = useState<'interac' | 'zelle' | 'ach' | 'bank_transfer' | 'other'>(
    'interac'
  );
  const [senderName, setSenderName] = useState(defaultName);
  const [senderEmail, setSenderEmail] = useState(defaultEmail);
  const [amountNote, setAmountNote] = useState('');
  const [reference, setReference] = useState('');
  const [invoiceId, setInvoiceId] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedUntil, setSubmittedUntil] = useState<string | null>(null);

  const safePaymentLink = statementPaymentLink
    ? sanitizeSafeUrl(statementPaymentLink, ['https:', 'http:', 'upi:'], {
        rejectPrivateHosts: true,
      })
    : null;
  const hasGuidance = Boolean(safePaymentLink || statementPaymentInstructions);
  const canReportPayment = Boolean(clientHubEnabled && paymentSentSig && paymentSentExp);

  const handleCopy = async () => {
    if (!statementPaymentInstructions) return;
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(statementPaymentInstructions);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      setCopyError('Clipboard blocked — please highlight and copy the instructions manually.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canReportPayment) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/s/${encodeURIComponent(token)}/payment-sent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderName: senderName.trim(),
          senderEmail: senderEmail.trim(),
          method,
          amountNote: amountNote.trim(),
          reference: reference.trim(),
          note: note.trim(),
          ...(invoiceId ? { invoiceId } : {}),
          sig: paymentSentSig,
          exp: paymentSentExp,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        snoozedUntil?: string;
        message?: string;
      };
      if (!res.ok) {
        throw new Error(data.message || 'Could not notify the business right now.');
      }
      setSubmittedUntil(data.snoozedUntil || '14 days');
      setFormOpen(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not notify the business right now.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      id="pay-open-balance"
      aria-labelledby="pay-open-balance-heading"
      className="scroll-mt-44 sm:scroll-mt-24 bg-white border border-[#DCE6DF] rounded-2xl p-5 sm:p-6 shadow-2xs space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#1A6E35]">
            <Landmark className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Direct Payment · 0% EgretBill Fee</span>
          </div>
          <h2 id="pay-open-balance-heading" className="text-base font-bold text-[#112A1F]">
            {hasGuidance ? 'Pay Full Open Balance' : 'Already Paid? Notify Business'}
          </h2>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 pt-0.5">
            {currencyBuckets.map((bucket) => (
              <span key={bucket.currencyCode} className="inline-flex items-center gap-1.5">
                <span>Total due ({bucket.currencyCode}):</span>
                <strong className="font-mono tabular-nums text-[#112A1F]">
                  {formatCurrency(
                    bucket.balanceDue,
                    bucket.currencyCode,
                    bucket.currencySymbol
                  )}
                </strong>
              </span>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {safePaymentLink && (
            <div className="flex flex-col items-start sm:items-end gap-1">
              <a
                href={safePaymentLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[40px] bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-semibold rounded-xl transition-colors shadow-xs whitespace-nowrap"
              >
                <span>Pay Full Open Balance</span>
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
              <span className="text-[10px] text-slate-500">0% EgretBill fee</span>
            </div>
          )}

          {canReportPayment && !submittedUntil && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setFormOpen((prev) => !prev);
              }}
              aria-expanded={formOpen}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 min-h-[40px] bg-[#E8F8DC] hover:bg-[#DCF3CA] text-[#112A1F] border border-[#C3DFB2] text-xs font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap"
            >
              <Send className="w-3.5 h-3.5 text-[#1A6E35]" aria-hidden="true" />
              <span>I&apos;ve Sent Payment</span>
            </button>
          )}
        </div>
      </div>

      {statementPaymentInstructions && (
        <div className="rounded-xl border border-[#DCE6DF] bg-[#F5F8F5] p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              Payment Instructions
            </p>
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-[#DCE6DF] text-[11px] font-semibold text-[#112A1F] transition-colors cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3 text-[#1A6E35]" aria-hidden="true" />
                  <span>Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3 text-slate-500" aria-hidden="true" />
                  <span>Copy Instructions</span>
                </>
              )}
            </button>
          </div>
          <pre className="text-xs text-[#112A1F] whitespace-pre-wrap font-sans leading-relaxed m-0">
            {statementPaymentInstructions}
          </pre>
          {copyError && (
            <p role="alert" className="text-[11px] text-rose-700 font-medium">
              {copyError}
            </p>
          )}
        </div>
      )}

      {submittedUntil && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950 flex items-start gap-2.5"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">
              Payment notice sent to {businessName} — automated reminders are paused until{' '}
              {submittedUntil} pending owner verification.
            </p>
            <p className="text-emerald-900">
              Your open balance will update as Paid once {businessName} confirms receipt in their
              bank account.
            </p>
          </div>
        </div>
      )}

      {formOpen && canReportPayment && !submittedUntil && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="rounded-xl border border-[#DCE6DF] bg-[#F5F8F5] p-4 space-y-3 text-xs"
        >
          <div>
            <p className="font-bold text-[#112A1F]">Confirm Transfer Details</p>
            <p className="text-[11px] text-slate-600 mt-0.5">
              This pauses automated reminders for 14 days while {businessName} verifies your
              payment.
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="pay-sent-method" className="block font-semibold text-[#112A1F]">
                Payment Method
              </label>
              <select
                id="pay-sent-method"
                value={method}
                onChange={(e) =>
                  setMethod(
                    e.target.value as 'interac' | 'zelle' | 'ach' | 'bank_transfer' | 'other'
                  )
                }
                className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
              >
                <option value="interac">Interac e-Transfer</option>
                <option value="zelle">Zelle</option>
                <option value="ach">US Bank Transfer (ACH)</option>
                <option value="bank_transfer">Bank Transfer / Wire</option>
                <option value="other">Other</option>
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="pay-sent-amount" className="block font-semibold text-[#112A1F]">
                Amount Sent (optional)
              </label>
              <input
                id="pay-sent-amount"
                type="text"
                maxLength={60}
                value={amountNote}
                onChange={(e) => setAmountNote(e.target.value)}
                placeholder="e.g. $450.00"
                className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="pay-sent-name" className="block font-semibold text-[#112A1F]">
                Your Name
              </label>
              <input
                id="pay-sent-name"
                type="text"
                required
                maxLength={200}
                value={senderName}
                onChange={(e) => setSenderName(e.target.value)}
                placeholder="Alex Rivera"
                className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="pay-sent-email" className="block font-semibold text-[#112A1F]">
                Your Email (optional)
              </label>
              <input
                id="pay-sent-email"
                type="email"
                maxLength={254}
                value={senderEmail}
                onChange={(e) => setSenderEmail(e.target.value)}
                placeholder="alex@company.com"
                className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="pay-sent-ref" className="block font-semibold text-[#112A1F]">
                Confirmation / Reference # (optional)
              </label>
              <input
                id="pay-sent-ref"
                type="text"
                maxLength={200}
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="e.g. Interac ref #839201"
                className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
              />
            </div>

            {openInvoices.length > 0 && (
              <div className="space-y-1">
                <label htmlFor="pay-sent-invoice" className="block font-semibold text-[#112A1F]">
                  Applying To (optional)
                </label>
                <select
                  id="pay-sent-invoice"
                  value={invoiceId}
                  onChange={(e) => setInvoiceId(e.target.value)}
                  className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#112A1F] focus:border-[#112A1F]"
                >
                  <option value="">Full open balance ({openInvoices.length} invoices)</option>
                  {openInvoices.map((inv) => (
                    <option key={inv.id} value={inv.id}>
                      {inv.invoiceNumber}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="pay-sent-note" className="block font-semibold text-[#112A1F]">
              Note (optional)
            </label>
            <textarea
              id="pay-sent-note"
              rows={2}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Any details that help match your payment..."
              className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="px-3.5 py-2 rounded-xl border border-[#DCE6DF] bg-white text-slate-700 hover:bg-slate-50 font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] font-semibold disabled:opacity-50 cursor-pointer"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
              <span>Notify {businessName}</span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
