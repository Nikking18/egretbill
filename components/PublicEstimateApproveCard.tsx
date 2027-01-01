/* eslint-disable @next/next/no-img-element */
'use client';

import React, { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertCircle,
  CheckCircle2,
  Eraser,
  FileCheck2,
  Loader2,
  PenTool,
  Type,
} from 'lucide-react';
import { formatSafeDateTime } from '../lib/invoiceDefaults';
import { SAFE_PNG_DATA_URI_RE } from '../lib/types';

export interface PublicEstimateApproveCardProps {
  token: string;
  documentType: 'quote' | 'estimate';
  estimateApprovedAt?: string | null;
  estimateApprovedBy?: string | null;
  estimateSignatureType?: 'typed' | 'drawn' | null;
  estimateSignatureData?: string | null;
  estimateSignerTitle?: string | null;
  isVoided?: boolean;
  agreementTitle?: string;
  agreementBody?: string;
  agreementAcceptedAt?: string | null;
  expectedUpdatedAt?: string | null;
}

export function PublicEstimateApproveCard({
  token,
  documentType,
  estimateApprovedAt,
  estimateApprovedBy,
  estimateSignatureType,
  estimateSignatureData,
  estimateSignerTitle,
  isVoided = false,
  agreementTitle,
  agreementBody,
  agreementAcceptedAt,
  expectedUpdatedAt,
}: PublicEstimateApproveCardProps) {
  const hasAgreement = Boolean(agreementBody?.trim());
  const [agreementChecked, setAgreementChecked] = useState(Boolean(agreementAcceptedAt));
  const [approvedAt, setApprovedAt] = useState<string | null>(estimateApprovedAt ?? null);
  const [approvedBy, setApprovedBy] = useState<string | null>(estimateApprovedBy ?? null);
  const [sigType, setSigType] = useState<'typed' | 'drawn'>(
    estimateSignatureType ?? 'typed'
  );
  const [sigData, setSigData] = useState<string | null>(estimateSignatureData ?? null);
  const [savedTitle, setSavedTitle] = useState<string | null>(estimateSignerTitle ?? null);

  const [approverName, setApproverName] = useState<string>('');
  const [signerTitle, setSignerTitle] = useState<string>('');
  const [signerEmail, setSignerEmail] = useState<string>('');
  const [mode, setMode] = useState<'typed' | 'drawn'>('typed');
  const [hasDrawn, setHasDrawn] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const router = useRouter();

  const label = documentType === 'quote' ? 'Quote' : 'Estimate';

  if (isVoided) {
    if (!approvedAt) {
      return null;
    }
    return (
      <section
        aria-label={`${label} cancelled`}
        className="no-print p-4 sm:p-5 bg-rose-50 border border-rose-200 rounded-xl text-rose-950 text-xs flex items-start gap-2.5 shadow-2xs"
      >
        <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="space-y-1">
          <p className="font-semibold">
            This {label.toLowerCase()} has been cancelled and is no longer active.
          </p>
          <p className="text-rose-900">
            Prior approval{approvedBy ? ` by ${approvedBy}` : ''} (
            {formatSafeDateTime(approvedAt, 'recorded')}) was voided when this{' '}
            {label.toLowerCase()} was cancelled.
          </p>
        </div>
      </section>
    );
  }

  if (approvedAt) {
    const showDrawnImg =
      sigType === 'drawn' && sigData && SAFE_PNG_DATA_URI_RE.test(sigData);

    return (
      <section
        aria-label={`${label} approval status`}
        className="no-print p-4 sm:p-5 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-950 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs"
      >
        <div className="flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div>
              <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-emerald-100 border border-emerald-300 text-emerald-900 font-bold text-[10px] uppercase tracking-wider mr-2">
                Approved
              </span>
              <span className="font-semibold">
                {label} approved{approvedBy ? ` by ${approvedBy}` : ''}
                {savedTitle ? ` (${savedTitle})` : ''}
              </span>
              <span className="text-emerald-800 ml-1">
                · {formatSafeDateTime(approvedAt, 'recorded')}
              </span>
            </div>

            {showDrawnImg ? (
              <div className="pt-1">
                <img
                  src={sigData}
                  alt="Client signature"
                  className="max-h-14 max-w-[240px] object-contain bg-white border border-emerald-200 rounded-lg px-2 py-1"
                />
              </div>
            ) : (sigData || approvedBy) ? (
              <p className="text-base font-serif italic text-emerald-950 pt-0.5">
                {sigData || approvedBy}
              </p>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.setPointerCapture(e.pointerId);
    const { x, y } = getCanvasPoint(e);
    ctx.fillStyle = '#112A1F';
    ctx.strokeStyle = '#112A1F';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.arc(x, y, 1.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x, y);
    isDrawingRef.current = true;
    setHasDrawn(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { x, y } = getCanvasPoint(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const canvas = canvasRef.current;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    isDrawingRef.current = false;
  };

  const switchMode = (nextMode: 'typed' | 'drawn') => {
    if (nextMode === mode) return;
    isDrawingRef.current = false;
    setHasDrawn(false);
    setMode(nextMode);
  };

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    isDrawingRef.current = false;
    setHasDrawn(false);
  };

  const handleApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    const trimmedName = approverName.trim();
    if (!trimmedName) {
      setError('Please enter your full name to approve.');
      return;
    }
    if (hasAgreement && !agreementChecked) {
      setError('Please confirm that you have read and agree to the Scope & Agreement terms.');
      return;
    }

    let signatureDataPayload: string | undefined;
    if (mode === 'drawn') {
      if (!hasDrawn || !canvasRef.current) {
        setError('Please draw your signature on the pad before approving.');
        return;
      }
      signatureDataPayload = canvasRef.current.toDataURL('image/png');
    } else {
      signatureDataPayload = trimmedName;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/i/${encodeURIComponent(token)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          approverName: trimmedName,
          signatureType: mode,
          signatureData: signatureDataPayload,
          ...(signerTitle.trim() ? { signerTitle: signerTitle.trim() } : {}),
          ...(signerEmail.trim() ? { signerEmail: signerEmail.trim() } : {}),
          ...(hasAgreement ? { agreementAccepted: agreementChecked } : {}),
          ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        approvedAt?: string;
        approvedBy?: string;
        signatureType?: 'typed' | 'drawn';
        signatureData?: string;
        signerTitle?: string | null;
        message?: string;
      };
      if (!res.ok) {
        throw new Error(data.message || `Could not approve ${label.toLowerCase()}.`);
      }

      setApprovedAt(data.approvedAt || new Date().toISOString());
      setApprovedBy(data.approvedBy || trimmedName);
      setSigType(data.signatureType || mode);
      setSigData(data.signatureData || signatureDataPayload || trimmedName);
      setSavedTitle(data.signerTitle ?? (signerTitle.trim() || null));
      router.refresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Unable to approve ${label.toLowerCase()} right now.`
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label={`Approve ${label.toLowerCase()}`}
      className="no-print bg-white border border-slate-200 rounded-xl p-4 sm:p-5 shadow-2xs space-y-3.5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-start gap-2.5">
          <FileCheck2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <h2 className="text-xs sm:text-sm font-bold text-slate-900">
              Ready to proceed with this {label.toLowerCase()}?
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Sign below to record your electronic approval and timestamp.
            </p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Signature mode"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 self-start sm:self-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'typed'}
            onClick={() => switchMode('typed')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
              mode === 'typed'
                ? 'bg-white text-slate-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Type className="w-3 h-3" aria-hidden="true" />
            <span>Type Signature</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'drawn'}
            onClick={() => switchMode('drawn')}
            className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
              mode === 'drawn'
                ? 'bg-white text-slate-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <PenTool className="w-3 h-3" aria-hidden="true" />
            <span>Draw Signature</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {hasAgreement && (
        <div className="rounded-xl border border-[#DCE6DF] bg-[#F5F8F5] p-4 space-y-2.5">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#112A1F]">
            {agreementTitle?.trim() || 'Scope & Agreement'}
          </p>
          <div className="text-xs text-slate-700 leading-relaxed whitespace-pre-wrap max-h-60 overflow-y-auto pr-1">
            {agreementBody?.trim()}
          </div>
          <label className="flex items-start gap-2 pt-2 border-t border-[#DCE6DF] text-xs font-medium text-[#112A1F] cursor-pointer">
            <input
              type="checkbox"
              checked={agreementChecked}
              onChange={(e) => setAgreementChecked(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-[#112A1F] focus:ring-[#112A1F]"
            />
            <span>I have read and agree to the Scope &amp; Agreement terms above.</span>
          </label>
        </div>
      )}

      <form onSubmit={(e) => void handleApprove(e)} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div>
            <label htmlFor="public-approver-name" className="sr-only">
              Your full name
            </label>
            <input
              id="public-approver-name"
              name="approverName"
              type="text"
              required
              maxLength={120}
              value={approverName}
              onChange={(e) => setApproverName(e.target.value)}
              placeholder="Your full name (e.g. Jordan Rivera)"
              className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 px-3 py-2 text-xs focus:outline-none focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
          <div>
            <label htmlFor="public-signer-title" className="sr-only">
              Title or Role (optional)
            </label>
            <input
              id="public-signer-title"
              name="signerTitle"
              type="text"
              maxLength={120}
              value={signerTitle}
              onChange={(e) => setSignerTitle(e.target.value)}
              placeholder="Title / Role (optional)"
              className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 px-3 py-2 text-xs focus:outline-none focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
          <div>
            <label htmlFor="public-signer-email" className="sr-only">
              Email (optional)
            </label>
            <input
              id="public-signer-email"
              name="signerEmail"
              type="email"
              maxLength={320}
              value={signerEmail}
              onChange={(e) => setSignerEmail(e.target.value)}
              placeholder="Email (optional)"
              className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 px-3 py-2 text-xs focus:outline-none focus:border-slate-900 focus:ring-2 focus:ring-slate-900/10"
            />
          </div>
        </div>

        {mode === 'typed' ? (
          <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/80 px-4 py-3">
            <p className="text-[10px] uppercase tracking-wider font-semibold text-slate-500">
              Signature Preview
            </p>
            <p className="text-lg font-serif italic text-slate-900 mt-1 min-h-[28px]">
              {approverName.trim() || 'Your typed signature will appear here'}
            </p>
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-600">
                Draw your signature below
              </span>
              <button
                type="button"
                onClick={clearCanvas}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                <Eraser className="w-3 h-3" aria-hidden="true" />
                <span>Clear</span>
              </button>
            </div>
            <canvas
              ref={canvasRef}
              width={520}
              height={140}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className="w-full max-w-[520px] h-[140px] rounded-lg border border-slate-300 bg-slate-50 touch-none cursor-crosshair"
            />
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={submitting || (hasAgreement && !agreementChecked)}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[38px] bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-semibold rounded-lg transition-colors shadow-xs disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>Sign &amp; Approve {label}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
