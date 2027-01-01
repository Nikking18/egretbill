'use client';

import { Landmark } from 'lucide-react';

export interface StatementPaymentSettingsCardProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}

const QUICK_TEMPLATES: ReadonlyArray<{
  id: 'interac' | 'zelle' | 'ach';
  label: string;
  text: string;
}> = [
  {
    id: 'interac',
    label: 'Interac e-Transfer',
    text: 'Interac e-Transfer:\nSend to: payments@yourbusiness.com\nMemo: Include your invoice number(s)\nAuto-deposit enabled — no security question needed.',
  },
  {
    id: 'zelle',
    label: 'Zelle',
    text: 'Zelle Transfer:\nSend to: payments@yourbusiness.com (or (555) 123-4567)\nRecipient Name: Your Business Name\nMemo: Include your invoice number(s).',
  },
  {
    id: 'ach',
    label: 'US Bank Transfer (ACH)',
    text: 'US Bank Transfer (ACH):\nAccount Name: Your Business LLC\nBank Name: Your Bank\nRouting (ABA): 000000000\nAccount Number: 0000000000\nMemo / Reference: Include your invoice number(s).',
  },
];

export function StatementPaymentSettingsCard({
  value,
  onChange,
  disabled = false,
}: StatementPaymentSettingsCardProps) {
  const applyTemplate = (templateText: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      onChange(templateText);
      return;
    }
    const combined = `${trimmed}\n\n${templateText}`.slice(0, 3000);
    onChange(combined);
  };

  return (
    <div className="sm:col-span-2 md:col-span-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <label
          htmlFor="settings-default-payment-instructions"
          className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700"
        >
          <Landmark className="w-3.5 h-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
          <span>Statement Payment Instructions (Interac, Zelle, or US Bank ACH)</span>
        </label>

        <div className="flex flex-wrap items-center gap-1.5">
          {QUICK_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              disabled={disabled}
              onClick={() => applyTemplate(tpl.text)}
              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              + {tpl.label}
            </button>
          ))}
        </div>
      </div>

      <textarea
        id="settings-default-payment-instructions"
        name="defaultPaymentInstructions"
        rows={4}
        maxLength={3000}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Paste copy-ready Interac e-Transfer, Zelle, or US Bank ACH instructions for combined Client Hub statements..."
        className="w-full rounded-lg border border-slate-200 bg-white text-slate-900 px-3 py-2 text-xs leading-relaxed focus:outline-none focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-100 disabled:text-slate-500"
      />

      <p className="text-[11px] text-slate-500">
        Shown with a 1-click Copy button inside your Client Hub so clients can pay their full
        open balance directly at 0% EgretBill fee and notify you when transfer is sent.
      </p>
    </div>
  );
}
