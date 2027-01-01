'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, MessageSquare, X } from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';

export interface ClientHubOpenInvoiceOption {
  id: string;
  invoiceNumber: string;
}

export interface ClientHubQuestionDrawerProps {
  token: string;
  businessName: string;
  defaultName?: string;
  defaultEmail?: string;
  openInvoices: ClientHubOpenInvoiceOption[];
}

export function ClientHubQuestionDrawer({
  token,
  businessName,
  defaultName = '',
  defaultEmail = '',
  openInvoices,
}: ClientHubQuestionDrawerProps) {
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState<'question' | 'w9' | 'statement'>('question');
  const [senderName, setSenderName] = useState(defaultName);
  const [senderEmail, setSenderEmail] = useState(defaultEmail);
  const [invoiceId, setInvoiceId] = useState<string>('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeDrawer = useCallback(() => setOpen(false), []);
  useDialogA11y(open, closeDrawer, dialogRef);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  const handleOpen = () => {
    setError(null);
    setSubmitted(false);
    setOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/s/${encodeURIComponent(token)}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderName: senderName.trim(),
          senderEmail: senderEmail.trim(),
          topic,
          message: message.trim(),
          ...(invoiceId ? { invoiceId } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (!res.ok) {
        throw new Error(data.message || 'Could not send message right now.');
      }
      setSubmitted(true);
      setMessage('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send message right now.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleOpen}
        className="inline-flex items-center gap-1.5 px-3.5 py-2.5 min-h-[40px] bg-white hover:bg-[#F5F8F5] text-[#112A1F] border border-[#DCE6DF] text-xs font-semibold rounded-xl transition-colors shadow-2xs cursor-pointer whitespace-nowrap"
      >
        <MessageSquare className="w-3.5 h-3.5 text-[#1A6E35]" aria-hidden="true" />
        <span>Ask a Question / Request W-9</span>
      </button>

      {open && (
        <div
          ref={dialogRef}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#112A1F]/40 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="client-hub-msg-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="w-full max-w-md bg-white border border-[#DCE6DF] rounded-2xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 bg-[#F5F8F5] border-b border-[#DCE6DF] flex items-center justify-between gap-3">
              <div>
                <h2 id="client-hub-msg-title" className="text-sm font-bold text-[#112A1F]">
                  Message {businessName}
                </h2>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Automated reminders pause immediately while your note is reviewed.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close message drawer"
                onClick={() => setOpen(false)}
                className="p-1.5 rounded-lg text-slate-500 hover:text-[#112A1F] hover:bg-white cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            {submitted ? (
              <div className="p-6 text-center space-y-3">
                <div className="w-10 h-10 mx-auto rounded-full bg-[#E8F8DC] flex items-center justify-center">
                  <CheckCircle2 className="w-5 h-5 text-[#1A6E35]" aria-hidden="true" />
                </div>
                <p className="text-sm font-semibold text-[#112A1F]">
                  Message sent — automated reminders are paused while the business reviews your note.
                </p>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="inline-flex items-center justify-center px-4 py-2 rounded-xl bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-semibold cursor-pointer"
                >
                  Done
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-3.5 text-xs">
                {error && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800"
                  >
                    {error}
                  </div>
                )}

                <div className="space-y-1">
                  <label htmlFor="hub-topic" className="block font-semibold text-[#112A1F]">
                    Topic
                  </label>
                  <select
                    id="hub-topic"
                    value={topic}
                    onChange={(e) =>
                      setTopic(e.target.value as 'question' | 'w9' | 'statement')
                    }
                    className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
                  >
                    <option value="question">Question about an invoice</option>
                    <option value="w9">Request W-9 / Tax form</option>
                    <option value="statement">Request updated statement</option>
                  </select>
                </div>

                {openInvoices.length > 0 && (
                  <div className="space-y-1">
                    <label htmlFor="hub-invoice" className="block font-semibold text-[#112A1F]">
                      Related Invoice (optional)
                    </label>
                    <select
                      id="hub-invoice"
                      value={invoiceId}
                      onChange={(e) => setInvoiceId(e.target.value)}
                      className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
                    >
                      <option value="">General account inquiry</option>
                      {openInvoices.map((inv) => (
                        <option key={inv.id} value={inv.id}>
                          {inv.invoiceNumber}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="hub-name" className="block font-semibold text-[#112A1F]">
                      Your Name
                    </label>
                    <input
                      id="hub-name"
                      type="text"
                      required
                      maxLength={200}
                      value={senderName}
                      onChange={(e) => setSenderName(e.target.value)}
                      placeholder="Alex Rivera"
                      className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="hub-email" className="block font-semibold text-[#112A1F]">
                      Email (optional)
                    </label>
                    <input
                      id="hub-email"
                      type="email"
                      maxLength={320}
                      value={senderEmail}
                      onChange={(e) => setSenderEmail(e.target.value)}
                      placeholder="alex@company.com"
                      className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label htmlFor="hub-message" className="block font-semibold text-[#112A1F]">
                    Message
                  </label>
                  <textarea
                    id="hub-message"
                    required
                    minLength={3}
                    maxLength={1500}
                    rows={4}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder="Share your question, W-9 request, or payment update..."
                    className="w-full rounded-lg border border-[#DCE6DF] bg-white px-3 py-2 text-xs text-[#112A1F] focus:outline-none focus:border-[#112A1F]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    className="px-3.5 py-2 rounded-xl border border-[#DCE6DF] text-slate-700 hover:bg-slate-50 font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                    <span>Send Message</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}
