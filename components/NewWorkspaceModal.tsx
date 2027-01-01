'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowRight,
  Building2,
  Loader2,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { clearCloudWorkspaceCache } from '../hooks/useRepository';
import { CURRENCIES } from '../lib/types';

export interface CreatedWorkspaceResult {
  workspace: {
    id: string;
    name: string;
    currencyCode: string;
    role: string;
    plan: string;
    effectivePlan: string;
  };
  switched: boolean;
}

export interface NewWorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  defaultCurrencyCode?: string;
  onCreated?: (result: CreatedWorkspaceResult) => void | Promise<void>;
}

const QUICK_CURRENCIES = [
  { code: 'USD', label: 'USD ($)', hint: 'United States Dollar' },
  { code: 'CAD', label: 'CAD (CA$)', hint: 'Canadian Dollar' },
] as const;

export function NewWorkspaceModal({
  open,
  onClose,
  defaultCurrencyCode = 'USD',
  onCreated,
}: NewWorkspaceModalProps) {
  const normalizedDefault = CURRENCIES.some(
    (c) => c.code === defaultCurrencyCode.trim().toUpperCase()
  )
    ? defaultCurrencyCode.trim().toUpperCase()
    : 'USD';

  const [name, setName] = useState('');
  const [currencyCode, setCurrencyCode] = useState(normalizedDefault);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [planRequired, setPlanRequired] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setName('');
      setCurrencyCode(normalizedDefault);
      setSubmitting(false);
      setError(null);
      setPlanRequired(false);
    }
  }

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogA11y(open, () => {
    if (!submitting) onClose();
  }, dialogRef);

  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  if (!open) return null;

  const trimmedName = name.trim();
  const canSubmit = trimmedName.length >= 1 && trimmedName.length <= 80 && !submitting;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    setSubmitting(true);
    setError(null);
    setPlanRequired(false);

    try {
      const res = await fetch('/api/v1/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          name: trimmedName,
          currencyCode,
          switchToNew: true,
        }),
      });

      const body = (await res.json().catch(() => ({}))) as Partial<CreatedWorkspaceResult> & {
        error?: string;
        code?: string;
        message?: string;
      };

      if (!res.ok || !body.workspace) {
        if (
          res.status === 403 &&
          (body.error === 'plan_required' || body.code === 'plan_required')
        ) {
          setPlanRequired(true);
          setError(
            body.message ||
              'Creating additional workspaces requires an active Pro or Business plan.'
          );
          return;
        }
        throw new Error(body.message || 'Could not create workspace. Please try again.');
      }

      clearCloudWorkspaceCache();

      const result: CreatedWorkspaceResult = {
        workspace: body.workspace,
        switched: body.switched !== false,
      };

      if (onCreated) {
        await onCreated(result);
      } else {
        window.location.assign('/dashboard');
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not create workspace. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-workspace-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div className="bg-white border border-[#D4DFD7] rounded-2xl max-w-md w-full shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-4 border-b border-[#E4ECE6] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#EFF5F0] border border-[#D4DFD7] text-[#112A1F] flex items-center justify-center shrink-0 mt-0.5">
              <Building2 className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id="new-workspace-title" className="text-base font-bold text-[#0D1912]">
                Create New Workspace
              </h2>
              <p className="text-xs text-[#4A5D52] mt-0.5">
                Set up an isolated USD or CAD business workspace in seconds.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close new workspace modal"
            className="p-2 rounded-lg text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912] cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {planRequired ? (
            <div
              role="alert"
              className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <Sparkles className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="font-bold text-amber-950">Upgrade to Pro or Business</p>
                  <p className="leading-relaxed text-amber-900">
                    {error ||
                      'Creating additional workspaces requires an active Pro or Business plan.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-full border border-amber-300 bg-white hover:bg-amber-100/60 px-3.5 py-1.5 text-xs font-semibold text-amber-900 cursor-pointer"
                >
                  Cancel
                </button>
                <Link
                  href="/pricing?plan=pro"
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-4 py-1.5 text-xs font-bold"
                >
                  <span>Upgrade to Pro</span>
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          ) : (
            error && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="new-workspace-name"
                className="block text-xs font-semibold text-[#0D1912]"
              >
                Workspace Name <span className="text-rose-500">*</span>
              </label>
              <input
                id="new-workspace-name"
                type="text"
                required
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Maple Design Canada"
                className="w-full rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] px-3.5 py-2.5 text-xs text-[#0D1912] placeholder:text-[#7A8F82] focus:outline-none focus:ring-2 focus:ring-[#9FE870] focus:border-[#112A1F]"
              />
            </div>

            <div className="space-y-2">
              <span className="block text-xs font-semibold text-[#0D1912]">
                Default Currency
              </span>
              <div className="grid grid-cols-2 gap-2.5" role="group" aria-label="Quick currency selector">
                {QUICK_CURRENCIES.map((curr) => {
                  const selected = currencyCode === curr.code;
                  return (
                    <button
                      key={curr.code}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setCurrencyCode(curr.code)}
                      className={`rounded-xl border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                        selected
                          ? 'bg-[#112A1F] border-[#112A1F] text-[#9FE870]'
                          : 'bg-[#FBFDFB] border-[#D4DFD7] text-[#0D1912] hover:bg-[#EFF5F0]'
                      }`}
                    >
                      <span className="block text-xs font-bold">{curr.label}</span>
                      <span
                        className={`block text-[10.5px] mt-0.5 ${
                          selected ? 'text-[#CBE0D2]' : 'text-[#4A5D52]'
                        }`}
                      >
                        {curr.hint}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="pt-0.5">
                <label
                  htmlFor="new-workspace-currency-other"
                  className="sr-only"
                >
                  Other currency
                </label>
                <select
                  id="new-workspace-currency-other"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                  className="w-full rounded-xl border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#4A5D52] focus:outline-none focus:ring-2 focus:ring-[#9FE870] focus:border-[#112A1F]"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.name.endsWith(`(${c.code})`) ? c.name : `${c.name} (${c.code})`}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="rounded-xl bg-[#F5F8F5] border border-[#D4DFD7] px-3.5 py-2.5 text-xs text-[#4A5D52] flex items-start gap-2 leading-relaxed">
              <ShieldCheck className="w-4 h-4 text-[#1A6E35] shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                This workspace is completely isolated with its own clients, invoices, and tax
                settings, and starts on its own <strong>Free plan (1 seat)</strong>.
              </span>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#4A5D52] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!canSubmit}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
              >
                {submitting && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>{submitting ? 'Creating...' : 'Create Workspace'}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
