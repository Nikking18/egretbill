'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { canExportXRechnung, downloadXRechnungXml } from '../lib/xrechnung';
import type { BusinessProfile, Invoice } from '../lib/types';

export interface XRechnungCheckItem {
  id: 'seller_identity' | 'buyer_reference' | 'sepa_supply_vat';
  title: string;
  passed: boolean;
  badgeLabel: string;
  details: string[];
}

export interface XRechnungChecklistReport {
  checks: [XRechnungCheckItem, XRechnungCheckItem, XRechnungCheckItem];
  passedCount: number;
  allPassed: boolean;
  ibanDetected: string | null;
  hasSecondaryTaxWarning: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IBAN_CANDIDATE_RE = /\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?)\b/g;

// ISO 13616 IBAN lengths by 2-letter country code
const IBAN_COUNTRY_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22,
  BI: 27, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DJ: 27,
  DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22,
  GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23,
  IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21,
  LT: 20, LU: 20, LV: 21, LY: 25, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27,
  MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29,
  RO: 24, RS: 22, RU: 33, SA: 24, SC: 31, SD: 18, SE: 24, SI: 19, SK: 24,
  SM: 27, SO: 23, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22,
  VG: 24, XK: 20, YE: 30,
};

export function isValidIban(rawIban: string): boolean {
  const compact = rawIban.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) {
    return false;
  }
  const expectedLen = IBAN_COUNTRY_LENGTHS[compact.slice(0, 2)];
  if (expectedLen === undefined || compact.length !== expectedLen) {
    return false;
  }
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      remainder = (remainder * 100 + (code - 55)) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

export function evaluateXRechnungChecklist(
  invoice: Invoice,
  profile: BusinessProfile
): XRechnungChecklistReport {
  // 1. Seller Identity, Contact & Tax ID (BT-41 / BT-31 / BR-DE-6 / BR-DE-7)
  const hasSellerName = Boolean((profile.name || profile.ownerName || '').trim());
  const hasSellerAddress = Boolean((profile.address || '').trim());
  const hasSellerTaxId = Boolean((profile.taxId || '').trim());
  const hasSellerPhone = Boolean((profile.phone || '').trim());
  const hasSellerEmail = Boolean((profile.email || '').trim());
  const sellerDetails: string[] = [];
  if (!hasSellerName) {
    sellerDetails.push('Add your business or contact name (BT-41) in From / Business Settings.');
  }
  if (!hasSellerPhone) {
    sellerDetails.push('Add a seller contact phone number (BR-DE-6) in Business Settings.');
  }
  if (!hasSellerEmail) {
    sellerDetails.push('Add a seller contact email address (BR-DE-7) in Business Settings.');
  }
  if (!hasSellerAddress) {
    sellerDetails.push('Add your seller street, postal code, and city address.');
  }
  if (!hasSellerTaxId) {
    sellerDetails.push('Add your VAT / Tax ID (BT-31) in Business Settings.');
  }
  const sellerPassed =
    hasSellerName &&
    hasSellerAddress &&
    hasSellerTaxId &&
    hasSellerPhone &&
    hasSellerEmail;
  if (sellerPassed) {
    sellerDetails.push(
      'Seller name/contact, phone, email, postal address, and Tax ID are filled in.'
    );
  }

  // 2. Buyer Address & Reference / Leitweg-ID (BT-10)
  const hasBuyerName = Boolean((invoice.clientName || '').trim());
  const hasBuyerAddress = Boolean((invoice.clientAddress || '').trim());
  const hasBuyerRef = Boolean((invoice.poNumber || '').trim());
  const buyerDetails: string[] = [];
  if (!hasBuyerName) {
    buyerDetails.push('Enter the buyer name in Bill To.');
  }
  if (!hasBuyerAddress) {
    buyerDetails.push('Enter the buyer postal address.');
  }
  if (!hasBuyerRef) {
    buyerDetails.push(
      'Enter a Buyer Reference / Leitweg-ID (BT-10) in the PO / Reference field.'
    );
  }
  const buyerPassed = hasBuyerName && hasBuyerAddress && hasBuyerRef;
  if (buyerPassed) {
    buyerDetails.push('Buyer name, address, and Buyer Reference / Leitweg-ID are filled in.');
  }

  // 3. SEPA IBAN, Supply Date (BT-72) & VAT Rule
  const instructions = (invoice.paymentInstructions || '').toUpperCase();
  let detectedValidIban: string | null = null;
  for (const match of instructions.matchAll(IBAN_CANDIDATE_RE)) {
    const compact = match[1].replace(/\s+/g, '');
    if (isValidIban(compact)) {
      detectedValidIban = compact;
      break;
    }
  }
  const hasValidIban = detectedValidIban !== null;
  const hasIssueDate = ISO_DATE_RE.test((invoice.date || '').trim());
  const hasDueDateOrTerms =
    ISO_DATE_RE.test((invoice.dueDate || '').trim()) ||
    Boolean((invoice.paymentTerms || '').trim());
  const hasServiceDate = ISO_DATE_RE.test((invoice.serviceDate || '').trim());
  const hasSecondaryTaxWarning =
    !invoice.reverseCharge &&
    !invoice.smallBusinessExempt &&
    typeof invoice.secondaryTaxRate === 'number' &&
    Number.isFinite(invoice.secondaryTaxRate) &&
    invoice.secondaryTaxRate > 0;

  const sepaVatDetails: string[] = [];
  if (!hasValidIban) {
    sepaVatDetails.push(
      'Add a valid SEPA IBAN (verified ISO 13616 checksum and length) inside Payment Instructions.'
    );
  }
  if (!hasIssueDate) {
    sepaVatDetails.push('Set a valid Issue Date (YYYY-MM-DD, BR-03).');
  }
  if (!hasDueDateOrTerms) {
    sepaVatDetails.push(
      'Set a Due Date (BT-9) or Payment Terms (BT-20) so payment terms are defined (BR-CO-25).'
    );
  }
  if (!hasServiceDate) {
    sepaVatDetails.push(
      'Set the Supply / Delivery Date (BT-72) if required by your German buyer.'
    );
  }
  if (hasSecondaryTaxWarning) {
    sepaVatDetails.push(
      'A secondary tax rate (> 0%) is enabled. EN 16931 / XRechnung allows only one VAT rate per line (BR-S-08 compatibility warning).'
    );
  }
  const sepaVatPassed =
    hasValidIban &&
    hasIssueDate &&
    hasDueDateOrTerms &&
    hasServiceDate &&
    !hasSecondaryTaxWarning;
  if (sepaVatPassed) {
    sepaVatDetails.push(
      'Valid SEPA IBAN, Supply Date (BT-72), and single-rate VAT check passed.'
    );
  }

  const checks: [XRechnungCheckItem, XRechnungCheckItem, XRechnungCheckItem] = [
    {
      id: 'seller_identity',
      title: 'Seller Identity, Contact & Tax ID (BT-41 / BT-31)',
      passed: sellerPassed,
      badgeLabel: sellerPassed ? 'Pass' : 'Needs review',
      details: sellerDetails,
    },
    {
      id: 'buyer_reference',
      title: 'Buyer Address & Reference / Leitweg-ID (BT-10)',
      passed: buyerPassed,
      badgeLabel: buyerPassed ? 'Pass' : 'Needs review',
      details: buyerDetails,
    },
    {
      id: 'sepa_supply_vat',
      title: 'SEPA IBAN, Supply Date (BT-72) & VAT Rule',
      passed: sepaVatPassed,
      badgeLabel: sepaVatPassed ? 'Pass' : 'Warning',
      details: sepaVatDetails,
    },
  ];

  const passedCount = checks.filter((c) => c.passed).length;

  return {
    checks,
    passedCount,
    allPassed: passedCount === checks.length,
    ibanDetected: detectedValidIban,
    hasSecondaryTaxWarning,
  };
}

export interface XRechnungChecklistModalProps {
  open: boolean;
  onClose: () => void;
  invoice: Invoice;
  profile: BusinessProfile;
  onDownloaded?: (result: { filename: string; xml: string }) => void;
  onError?: (message: string) => void;
}

export function XRechnungChecklistModal({
  open,
  onClose,
  invoice,
  profile,
  onDownloaded,
  onError,
}: XRechnungChecklistModalProps) {
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [prevResetKey, setPrevResetKey] = useState(`${open}:${invoice.id}`);
  const resetKey = `${open}:${invoice.id}`;
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    if (open) setDownloadError(null);
  }
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useDialogA11y(open, onClose, dialogRef);

  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  const report = useMemo(
    () => evaluateXRechnungChecklist(invoice, profile),
    [invoice, profile]
  );

  if (!open) return null;

  const allowed = canExportXRechnung(invoice);

  const handleDownload = () => {
    if (!allowed) {
      setDownloadError(
        'XRechnung XML export is only available for invoices and receipts.'
      );
      return;
    }
    setDownloadError(null);
    try {
      const result = downloadXRechnungXml(invoice, profile);
      onDownloaded?.(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to generate XRechnung XML.';
      setDownloadError(msg);
      onError?.(msg);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="xrechnung-checklist-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-[#D4DFD7] rounded-2xl max-w-lg w-full shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="px-5 py-4 border-b border-[#E4ECE6] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#EFF5F0] border border-[#D4DFD7] text-[#112A1F] flex items-center justify-center shrink-0 mt-0.5">
              <FileCode2 className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="xrechnung-checklist-title"
                className="text-base font-bold text-[#0D1912]"
              >
                German XRechnung 3.0 Draft Pre-Check
              </h2>
              <p className="text-xs text-[#4A5D52] mt-0.5">
                #{invoice.invoiceNumber || 'Draft'} · 100% browser-local check ($0, zero server upload)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close XRechnung pre-check modal"
            className="p-2 rounded-lg text-[#4A5D52] hover:bg-[#EFF5F0] hover:text-[#0D1912] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {downloadError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{downloadError}</span>
            </div>
          )}

          <div
            className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs ${
              report.allPassed
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-amber-200 bg-amber-50 text-amber-950'
            }`}
          >
            <span className="font-semibold">
              {report.allPassed
                ? 'All 3 pre-check items passed.'
                : `${report.passedCount} of 3 checks passed — review highlighted items before filing.`}
            </span>
            <span className="font-mono font-bold tabular-nums shrink-0">
              {report.passedCount}/3
            </span>
          </div>

          <div className="space-y-2.5">
            {report.checks.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-[#D4DFD7] bg-[#FBFDFB] p-3.5 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="text-xs font-bold text-[#0D1912]">{item.title}</p>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${
                      item.passed
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-amber-50 text-amber-900 border-amber-200'
                    }`}
                  >
                    {item.passed ? (
                      <CheckCircle2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                    )}
                    <span>{item.badgeLabel}</span>
                  </span>
                </div>
                <ul className="space-y-1 text-[11px] text-[#4A5D52] leading-snug">
                  {item.details.map((detail, idx) => (
                    <li key={idx}>{detail}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-[#D4DFD7] bg-[#F5F8F5] px-3.5 py-2.5 flex items-start gap-2 text-[11px] text-[#4A5D52] leading-relaxed">
            <ShieldCheck
              className="w-4 h-4 text-[#1A6E35] shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span>
              Draft XML reminder: Validate your downloaded XRechnung 3.0 XML with an
              official KoSIT / EN 16931 validator before statutory filing or portal
              submission.
            </span>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-full border border-[#D4DFD7] hover:bg-[#EFF5F0] px-4 py-2 text-xs font-semibold text-[#4A5D52] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!allowed}
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#112A1F] hover:bg-[#193B2C] text-[#9FE870] px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50 transition-colors"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Download Draft XRechnung XML</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
