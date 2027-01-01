'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useDialogA11y } from '../hooks/useDialogA11y';
import {
  Archive,
  ArrowRight,
  CheckCircle2,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  MessageSquare,
  Receipt,
  ShieldCheck,
  X,
} from 'lucide-react';

export type SamplePreviewTab = 'pdf' | 'hub' | 'tax';

interface SampleOutputPreviewModalProps {
  open: boolean;
  onClose: () => void;
  initialTab?: SamplePreviewTab;
}

const TABS: readonly { id: SamplePreviewTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'pdf', label: 'Sample Invoice PDF', icon: FileText },
  { id: 'hub', label: 'No-Login Client Hub', icon: ExternalLink },
  { id: 'tax', label: '2026 Tax Prep Pack', icon: Archive },
];

export function SampleOutputPreviewModal({
  open,
  onClose,
  initialTab = 'pdf',
}: SampleOutputPreviewModalProps) {
  if (!open) return null;
  return <SampleOutputPreviewDialog onClose={onClose} initialTab={initialTab} />;
}

function SampleOutputPreviewDialog({
  onClose,
  initialTab,
}: {
  onClose: () => void;
  initialTab: SamplePreviewTab;
}) {
  const [activeTab, setActiveTab] = useState<SamplePreviewTab>(initialTab);
  const [hubPromptOpen, setHubPromptOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogA11y(true, onClose, dialogRef);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sample-output-preview-title"
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-[#0B1F16]/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 overflow-y-auto focus:outline-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-[#F5F8F5] border border-[#D4DFD7] rounded-2xl shadow-2xl max-w-3xl w-full max-h-[90dvh] flex flex-col overflow-hidden my-auto">
        {/* Modal Header */}
        <div className="shrink-0 bg-[#112A1F] text-white px-5 py-4 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="sample-output-preview-title"
                className="font-display text-base sm:text-lg font-bold tracking-[-0.02em] text-white"
              >
                Preview Sample Output
              </h2>
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] px-2 py-0.5 rounded-full bg-[rgba(159,232,112,0.16)] text-[#9FE870] border border-[rgba(159,232,112,0.35)]">
                Illustrative Sample
              </span>
            </div>
            <p className="text-xs text-[#CBE0D2] mt-1">
              Inspect what clients and accountants actually receive — before you create an account.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sample preview"
            className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-lg text-[#CBE0D2] hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Interactive Tabs */}
        <div className="shrink-0 bg-white border-b border-[#D4DFD7] px-3 sm:px-5 pt-2 sm:pt-3">
          <div role="tablist" aria-label="Sample output views" className="flex flex-nowrap items-center gap-1 sm:gap-1.5 overflow-x-auto scrollbar-none">
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveTab(tab.id)}
                  className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-2 sm:px-3.5 sm:py-2.5 text-[11px] sm:text-xs font-semibold border-b-2 whitespace-nowrap transition-colors cursor-pointer ${
                    selected
                      ? 'border-[#112A1F] text-[#0D1912]'
                      : 'border-transparent text-[#4A5D52] hover:text-[#0D1912]'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${selected ? 'text-[#1A6E35]' : 'text-[#8EA396]'}`} aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Tab Panel Body */}
        <div role="tabpanel" className="p-4 sm:p-6 flex-1 min-h-0 overflow-y-auto">
          {activeTab === 'pdf' && (
            <div className="bg-white border border-[#D4DFD7] rounded-xl shadow-xs overflow-hidden">
              <div className="h-2 bg-[#112A1F]" />
              <div className="p-5 sm:p-6 space-y-5 text-xs text-[#0D1912]">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-[#E7EEE9] pb-4">
                  <div>
                    <p className="font-display text-base font-extrabold text-[#0D1912]">
                      Northwind Design Studio
                    </p>
                    <p className="text-[#4A5D52] mt-0.5">
                      410 Alder St, Suite 200 · Portland, OR 97205
                    </p>
                    <p className="text-[#4A5D52]">billing@northwind.example</p>
                  </div>
                  <div className="sm:text-right font-mono tabular-nums space-y-0.5">
                    <p className="text-sm font-bold text-[#112A1F]">INVOICE #INV-2026-042</p>
                    <p className="text-[11px] text-[#4A5D52]">Issued: Jan 12, 2026</p>
                    <p className="text-[11px] text-[#4A5D52]">Due: Jan 27, 2026 (Net 15)</p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#F5F8F5] border border-[#E7EEE9] rounded-xl p-3.5">
                  <div>
                    <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                      Bill To
                    </p>
                    <p className="font-bold text-[#0D1912] mt-0.5">Pinecrest Architecture LLC</p>
                    <p className="text-[#4A5D52]">ap@pinecrest.example</p>
                  </div>
                  <div className="sm:text-right">
                    <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                      Balance Due
                    </p>
                    <p className="text-xl font-extrabold font-mono tabular-nums text-[#0D1912]">
                      $3,897.00 USD
                    </p>
                  </div>
                </div>

                {/* Mobile stacked line-item cards (< 640px) */}
                <div className="sm:hidden divide-y divide-[#EFF5F0] border border-[#E7EEE9] rounded-xl overflow-hidden">
                  <div className="p-3.5 space-y-1.5">
                    <p className="font-medium text-[#0D1912]">Brand Guidelines &amp; Print Kit</p>
                    <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-[11px]">
                      <span className="text-[#4A5D52]">1 × $1,800.00</span>
                      <span className="font-bold text-[#0D1912]">$1,800.00</span>
                    </div>
                  </div>
                  <div className="p-3.5 space-y-1.5">
                    <p className="font-medium text-[#0D1912]">Website Landing Page Redesign</p>
                    <div className="flex items-center justify-between gap-2 font-mono tabular-nums text-[11px]">
                      <span className="text-[#4A5D52]">12 hrs × $150.00</span>
                      <span className="font-bold text-[#0D1912]">$1,800.00</span>
                    </div>
                  </div>
                </div>

                {/* Desktop line-item table (>= 640px) */}
                <div className="hidden sm:block overflow-x-auto border border-[#E7EEE9] rounded-xl">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-[#F5F8F5] border-b border-[#E7EEE9] font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                      <tr>
                        <th className="py-2.5 px-3.5">Service / Item</th>
                        <th className="py-2.5 px-3 text-right">Qty</th>
                        <th className="py-2.5 px-3 text-right">Rate</th>
                        <th className="py-2.5 px-3.5 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EFF5F0]">
                      <tr>
                        <td className="py-2.5 px-3.5 font-medium">
                          Brand Guidelines &amp; Print Kit
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">1</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">$1,800.00</td>
                        <td className="py-2.5 px-3.5 text-right font-mono font-bold tabular-nums">
                          $1,800.00
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2.5 px-3.5 font-medium">
                          Website Landing Page Redesign
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">12 hrs</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">$150.00</td>
                        <td className="py-2.5 px-3.5 text-right font-mono font-bold tabular-nums">
                          $1,800.00
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pt-1">
                  <div className="space-y-2 max-w-sm">
                    <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#112A1F] text-[#9FE870] font-bold">
                      <span>Pay $3,897.00 Online</span>
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-white">
                        0% EgretBill Fee
                      </span>
                    </div>
                    <p className="text-[11px] text-[#4A5D52] leading-relaxed">
                      Sample Payment Link (PayPal, Wise, Square, or Bank ACH). Net 15 terms — thank you for your business.
                    </p>
                  </div>

                  <div className="w-full sm:w-56 space-y-1 font-mono tabular-nums text-[11px] bg-[#F5F8F5] border border-[#E7EEE9] rounded-xl p-3">
                    <div className="flex justify-between text-[#4A5D52]">
                      <span>Subtotal</span>
                      <span>$3,600.00</span>
                    </div>
                    <div className="flex justify-between text-[#4A5D52]">
                      <span>Tax (8.25%)</span>
                      <span>$297.00</span>
                    </div>
                    <div className="flex justify-between text-xs font-bold text-[#0D1912] pt-1 border-t border-[#DCE6DF]">
                      <span>Total Due</span>
                      <span>$3,897.00</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'hub' && (
            <div className="bg-white border border-[#D4DFD7] rounded-xl shadow-xs p-5 sm:p-6 space-y-4 text-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#E7EEE9] pb-4">
                <div>
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#EBF9E1] border border-[#B7E999] text-[#1A6E35] font-mono text-[10px] font-bold">
                    <ShieldCheck className="w-3 h-3" aria-hidden="true" />
                    No-Login Client Hub (/s/sample-link)
                  </span>
                  <h3 className="font-display text-base font-bold text-[#0D1912] mt-2">
                    Pinecrest Architecture LLC — Client Portal
                  </h3>
                  <p className="text-[#4A5D52]">
                    Clients view open balances, download past receipts, or ask billing questions without creating an account.
                  </p>
                </div>
                <div className="inline-flex items-center gap-1.5 px-3 h-8 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] font-mono text-[11px] font-bold text-[#0D1912] self-start whitespace-nowrap shrink-0">
                  Year: 2026
                </div>
              </div>

              <div className="divide-y divide-[#EFF5F0] border border-[#E7EEE9] rounded-xl overflow-hidden">
                <div className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <p className="font-bold text-[#0D1912]">INV-2026-042 · Brand &amp; Web Redesign</p>
                    <p className="text-[11px] text-[#4A5D52] font-mono">Issued Jan 12, 2026 · Due Jan 27, 2026</p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-bold tabular-nums text-[#0D1912]">$3,897.00</span>
                    <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">
                      Open
                    </span>
                    <span className="px-2.5 py-1 rounded-full bg-[#112A1F] text-[#9FE870] text-[11px] font-bold">
                      Pay / View
                    </span>
                  </div>
                </div>

                <div className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-[#F9FBF9]">
                  <div>
                    <p className="font-bold text-[#0D1912]">INV-2026-019 · Discovery Workshop</p>
                    <p className="text-[11px] text-[#4A5D52] font-mono">Paid Jan 05, 2026 · Bank ACH</p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-bold tabular-nums text-[#0D1912]">$1,250.00</span>
                    <span className="px-2 py-0.5 rounded-full bg-[#EBF9E1] border border-[#B7E999] text-[#1A6E35] text-[10px] font-bold inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                      Paid
                    </span>
                    <span className="px-2.5 py-1 rounded-full border border-[#D4DFD7] bg-white text-[#112A1F] text-[11px] font-semibold inline-flex items-center gap-1">
                      <Download className="w-3 h-3" aria-hidden="true" />
                      Receipt PDF
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => setHubPromptOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-full border border-[#D4DFD7] bg-[#F5F8F5] hover:bg-[#EFF5F0] text-xs font-semibold text-[#112A1F] cursor-pointer"
                >
                  <MessageSquare className="w-3.5 h-3.5 text-[#1A6E35]" aria-hidden="true" />
                  <span>Ask a Question / Request W-9</span>
                </button>
                <span className="text-[11px] text-[#4A5D52]">
                  Replies arrive straight in your workspace inbox and automatically pause overdue reminders.
                </span>
              </div>

              {hubPromptOpen && (
                <div className="p-3 rounded-xl bg-[#EFF5F0] border border-[#D4DFD7] text-[11px] text-[#0D1912]">
                  In a live client hub, clicking <strong>Ask a Question / Request W-9</strong> opens a simple message drawer so your client can request a W-9, updated PO number, or payment confirmation without logging in.
                </div>
              )}
            </div>
          )}

          {activeTab === 'tax' && (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-white border border-[#D4DFD7] rounded-xl p-4">
                  <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                    2026 Cash Income
                  </p>
                  <p className="text-xl font-extrabold font-mono tabular-nums text-[#0D1912] mt-1">
                    $48,250.00
                  </p>
                  <p className="text-[11px] text-[#4A5D52] mt-0.5">IRS Schedule C / CRA T2125</p>
                </div>
                <div className="bg-white border border-[#D4DFD7] rounded-xl p-4">
                  <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                    Sales Tax Collected
                  </p>
                  <p className="text-xl font-extrabold font-mono tabular-nums text-[#1A6E35] mt-1">
                    $1,920.00
                  </p>
                  <p className="text-[11px] text-[#4A5D52] mt-0.5">Grouped by jurisdiction rate</p>
                </div>
                <div className="bg-white border border-[#D4DFD7] rounded-xl p-4">
                  <p className="font-mono text-[10px] uppercase tracking-[0.06em] text-[#4A5D52]">
                    Logged Expenses
                  </p>
                  <p className="text-xl font-extrabold font-mono tabular-nums text-[#0D1912] mt-1">
                    $6,410.00
                  </p>
                  <p className="text-[11px] text-[#4A5D52] mt-0.5">With attached receipt files</p>
                </div>
              </div>

              <div className="bg-white border border-[#D4DFD7] rounded-xl p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7EEE9] pb-3">
                  <div className="flex items-center gap-2">
                    <Archive className="w-4 h-4 text-[#1A6E35]" aria-hidden="true" />
                    <span className="font-bold text-[#0D1912]">
                      Sample CPA ZIP Bundle (egretbill-cpa-pack-2026.zip)
                    </span>
                  </div>
                  <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-[#EBF9E1] text-[#1A6E35] font-bold">
                    1-Click Download
                  </span>
                </div>

                <ul className="space-y-2 font-mono text-[11px] text-[#0D1912]">
                  <li className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 px-3 py-2.5 sm:py-2 rounded-lg bg-[#F5F8F5] border border-[#E7EEE9]">
                    <span className="inline-flex items-center gap-2 whitespace-nowrap shrink-0">
                      <Receipt className="w-3.5 h-3.5 text-[#1A6E35] shrink-0" aria-hidden="true" />
                      <span>tax-summary-2026.pdf</span>
                    </span>
                    <span className="text-[#4A5D52]">Q1–Q4 &amp; annual totals</span>
                  </li>
                  <li className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 px-3 py-2.5 sm:py-2 rounded-lg bg-[#F5F8F5] border border-[#E7EEE9]">
                    <span className="inline-flex items-center gap-2 whitespace-nowrap shrink-0">
                      <FileSpreadsheet className="w-3.5 h-3.5 text-[#1A6E35] shrink-0" aria-hidden="true" />
                      <span>invoices-2026.csv</span>
                    </span>
                    <span className="text-[#4A5D52]">Standard, QuickBooks Online, or Xero</span>
                  </li>
                  <li className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 px-3 py-2.5 sm:py-2 rounded-lg bg-[#F5F8F5] border border-[#E7EEE9]">
                    <span className="inline-flex items-center gap-2 whitespace-nowrap shrink-0">
                      <FileSpreadsheet className="w-3.5 h-3.5 text-[#1A6E35] shrink-0" aria-hidden="true" />
                      <span>expenses-2026.csv</span>
                    </span>
                    <span className="text-[#4A5D52]">Deductible categories &amp; tax</span>
                  </li>
                  <li className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-2 px-3 py-2.5 sm:py-2 rounded-lg bg-[#F5F8F5] border border-[#E7EEE9]">
                    <span className="inline-flex items-center gap-2 whitespace-nowrap shrink-0">
                      <FolderOpen className="w-3.5 h-3.5 text-[#1A6E35] shrink-0" aria-hidden="true" />
                      <span>receipts/</span>
                    </span>
                    <span className="text-[#4A5D52]">Invoice PDFs &amp; expense receipts</span>
                  </li>
                </ul>
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="shrink-0 bg-white border-t border-[#D4DFD7] px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-[11px] text-[#4A5D52]">
            Illustrative sample data. Start in Guest Mode with zero signup or create a free account.
          </p>
          <div className="flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 h-9 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-xs font-semibold text-[#0D1912] cursor-pointer"
            >
              Close
            </button>
            <Link
              href="/builder"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 px-5 h-9 rounded-full bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold transition-colors"
            >
              <span>Try Live Builder Free</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
