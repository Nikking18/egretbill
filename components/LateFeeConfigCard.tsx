'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertCircle, Loader2, Lock, Percent, RefreshCw, Save } from 'lucide-react';
import { formatCurrency } from '../lib/calculations';
import { hasPermission } from '../lib/roles';
import { currencyFactor, currencyMinorDigits } from '../lib/server/money';
import { CURRENCIES } from '../lib/types';

interface LateFeePolicyDto {
  enabled: boolean;
  mode: 'flat' | 'percent';
  value: number;
  graceDays: number;
  label: string;
  currencyCode?: string;
}

export function LateFeeConfigCard() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [allowed, setAllowed] = useState(false);
  const [canWriteProfile, setCanWriteProfile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<'flat' | 'percent'>('percent');
  const [displayValue, setDisplayValue] = useState('2');
  const [graceDaysInput, setGraceDaysInput] = useState('7');
  const [label, setLabel] = useState('Late fee');
  const [currencyCode, setCurrencyCode] = useState('USD');
  const [profileDefaultCurrency, setProfileDefaultCurrency] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [res, wsRes, profileRes] = await Promise.all([
          fetch('/api/v1/late-fees/config', {
            cache: 'no-store',
            credentials: 'same-origin',
          }),
          fetch('/api/v1/workspace', {
            cache: 'no-store',
            credentials: 'same-origin',
          }).catch(() => null),
          fetch('/api/v1/profile', {
            cache: 'no-store',
            credentials: 'same-origin',
          }).catch(() => null),
        ]);
        if (!active) return;
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as { message?: string };
          if (!active) return;
          setLoadError(
            errJson.message || `Could not load late fee settings (HTTP ${res.status}).`
          );
          return;
        }
        const json = (await res.json()) as { allowed?: boolean; policy?: LateFeePolicyDto };
        const wsJson =
          wsRes && wsRes.ok
            ? ((await wsRes.json().catch(() => null)) as { role?: string } | null)
            : null;
        const profileJson =
          profileRes && profileRes.ok
            ? ((await profileRes.json().catch(() => null)) as {
                profile?: { defaultCurrency?: string };
              } | null)
            : null;
        if (!active) return;

        const defaultCur = profileJson?.profile?.defaultCurrency?.trim().toUpperCase() || null;
        setProfileDefaultCurrency(defaultCur);
        setAllowed(Boolean(json.allowed));
        setCanWriteProfile(
          typeof wsJson?.role === 'string' && hasPermission(wsJson.role, 'profile:write')
        );
        if (json.policy) {
          const policyCur = (json.policy.currencyCode || defaultCur || 'USD').trim().toUpperCase();
          const isZeroDec = currencyMinorDigits(policyCur) === 0;
          const nextMode =
            json.policy.mode === 'flat' && !isZeroDec ? 'flat' : 'percent';
          setEnabled(Boolean(json.policy.enabled));
          setMode(nextMode);
          setDisplayValue(
            nextMode === 'flat'
              ? String((json.policy.value || 0) / currencyFactor(policyCur))
              : String((json.policy.value || 200) / 100)
          );
          const clampedGrace = Math.max(
            1,
            Math.min(90, Math.round(json.policy.graceDays ?? 7))
          );
          setGraceDaysInput(String(clampedGrace));
          setLabel(json.policy.label || 'Late fee');
          setCurrencyCode(policyCur);
        }
      } catch {
        if (active) {
          setLoadError('Network error while loading late fee settings. Please try again.');
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [reloadTick]);

  const handleRetryLoad = () => {
    setLoading(true);
    setLoadError(null);
    setReloadTick((t) => t + 1);
  };

  const sym = CURRENCIES.find((c) => c.code === currencyCode)?.symbol || '$';
  const isZeroDecimalCurrency = currencyMinorDigits(currencyCode) === 0;
  const flatFactor = currencyFactor(currencyCode);
  const effectiveMode: 'flat' | 'percent' =
    isZeroDecimalCurrency && mode === 'flat' ? 'percent' : mode;
  const parsedNum = Number(displayValue);
  const previewAmount =
    Number.isFinite(parsedNum) && parsedNum > 0
      ? effectiveMode === 'percent'
        ? `${Math.min(25, parsedNum)}%`
        : formatCurrency(parsedNum, currencyCode, sym)
      : effectiveMode === 'percent'
        ? '2%'
        : formatCurrency(25, currencyCode, sym);
  const parsedGrace = graceDaysInput.trim() === '' ? NaN : Number(graceDaysInput);
  const safeDays = Number.isFinite(parsedGrace)
    ? Math.max(1, Math.min(90, Math.round(parsedGrace)))
    : 7;
  const previewText = `${(label || 'Late fee').trim()}: ${previewAmount} applies to unpaid balances ${safeDays}+ days past due.`;

  const handleCurrencyChange = (nextCurrency: string) => {
    const normalized = nextCurrency.trim().toUpperCase();
    setCurrencyCode(normalized);
    if (currencyMinorDigits(normalized) === 0 && mode === 'flat') {
      setMode('percent');
      setDisplayValue('2');
    }
  };

  const handleSave = async () => {
    setError(null);
    setSavedMsg(null);
    if (isZeroDecimalCurrency && effectiveMode === 'flat') {
      setError(`Flat late fees are unavailable for zero-decimal currencies like ${currencyCode}. Choose Percentage (%) instead.`);
      return;
    }
    const num = Number(displayValue);
    if (!Number.isFinite(num) || num <= 0) {
      setError(effectiveMode === 'percent' ? 'Enter a percentage between 0.01% and 25%.' : 'Enter a valid flat late fee amount.');
      return;
    }
    if (graceDaysInput.trim() === '' || !Number.isFinite(parsedGrace)) {
      setError('Enter a grace period between 1 and 90 days.');
      return;
    }
    setGraceDaysInput(String(safeDays));

    const valueInt = effectiveMode === 'percent' ? Math.round(num * 100) : Math.round(num * flatFactor);
    if (effectiveMode === 'percent' && (valueInt < 1 || valueInt > 2500)) {
      setError('Percentage late fee must be between 0.01% and 25%.');
      return;
    }
    if (effectiveMode === 'flat' && valueInt < 1) {
      setError('Enter a valid flat late fee amount.');
      return;
    }

    setSaving(true);
    try {
      const res = await fetch('/api/v1/late-fees/config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          mode: effectiveMode,
          value: valueInt,
          graceDays: safeDays,
          label: (label || 'Late fee').trim().slice(0, 80),
          currencyCode,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        throw new Error(json.message || 'Could not save late fee settings.');
      }
      setSavedMsg(
        enabled
          ? 'Saved. New invoices created from now on will include this late fee rule (existing invoices stay untouched).'
          : 'Saved. Automatic late fees are turned off for new invoices.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save late fee settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-label="Automatic late fee settings"
      className="bg-white border border-[#D4DFD7] rounded-2xl p-5 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <span className="w-8 h-8 rounded-xl bg-[#EFF5F0] border border-[#D4DFD7] inline-flex items-center justify-center shrink-0">
            <Percent className="w-4 h-4 text-[#112A1F]" aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-sm font-bold text-[#0D1912]">Automatic Late Fees</h3>
            <p className="text-xs text-[#4C6255] mt-0.5">
              Off by default. Applies only to newly created invoices (never existing ones) and pauses during snoozes or client disputes.
            </p>
          </div>
        </div>
        {!loading && !loadError && allowed && (
          <label className={`inline-flex items-center gap-2 text-xs font-semibold text-[#0D1912] ${canWriteProfile ? 'cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}>
            <input
              type="checkbox"
              disabled={!canWriteProfile}
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="rounded border-[#D4DFD7] text-[#112A1F] focus:ring-[#112A1F]"
            />
            <span>{enabled ? 'Enabled for new invoices' : 'Off'}</span>
          </label>
        )}
      </div>

      {loading ? (
        <div className="text-xs text-[#4C6255] flex items-center gap-2">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          <span>Loading late fee rule...</span>
        </div>
      ) : loadError ? (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-900"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" aria-hidden="true" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={handleRetryLoad}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#112A1F] text-[#9FE870] font-semibold hover:bg-[#1B3E2E] cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      ) : !allowed ? (
        <div className="p-3.5 rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-[#4C6255]">
            <Lock className="w-3.5 h-3.5 text-amber-700 shrink-0" aria-hidden="true" />
            <span>Optional automatic late fees are included on Pro and Business plans.</span>
          </div>
          <Link
            href="/pricing"
            className="inline-flex items-center px-3 py-1.5 rounded-full bg-[#112A1F] text-[#9FE870] font-semibold hover:bg-[#1B3E2E]"
          >
            Upgrade to Pro
          </Link>
        </div>
      ) : (
        <div className="space-y-3.5">
          {error && (
            <div role="alert" className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs">
              {error}
            </div>
          )}
          {savedMsg && (
            <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs">
              {savedMsg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <div className="space-y-1">
              <label htmlFor="late-fee-mode" className="block font-semibold text-[#0D1912]">
                Fee Type
              </label>
              <select
                id="late-fee-mode"
                disabled={!canWriteProfile}
                value={effectiveMode}
                onChange={(e) => setMode(e.target.value as 'flat' | 'percent')}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912] disabled:bg-slate-50 disabled:text-slate-500"
              >
                <option value="percent">Percentage (%)</option>
                <option value="flat" disabled={isZeroDecimalCurrency}>
                  Flat Amount ({currencyCode}){isZeroDecimalCurrency ? ' — unavailable' : ''}
                </option>
              </select>
              {isZeroDecimalCurrency && (
                <p className="text-[11px] text-[#4C6255]">
                  Flat late fees are unavailable for zero-decimal currencies ({currencyCode}).
                </p>
              )}
            </div>
            <div className="space-y-1">
              <label htmlFor="late-fee-value" className="block font-semibold text-[#0D1912]">
                {effectiveMode === 'percent' ? 'Rate (max 25%)' : `Amount (${sym})`}
              </label>
              <input
                id="late-fee-value"
                type="number"
                disabled={!canWriteProfile}
                step={effectiveMode === 'percent' ? '0.01' : String(1 / flatFactor)}
                min={effectiveMode === 'percent' ? '0.01' : String(1 / flatFactor)}
                max={effectiveMode === 'percent' ? 25 : 100000}
                value={displayValue}
                onChange={(e) => setDisplayValue(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912] disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="late-fee-grace" className="block font-semibold text-[#0D1912]">
                Grace Period (days)
              </label>
              <input
                id="late-fee-grace"
                type="number"
                disabled={!canWriteProfile}
                min={1}
                max={90}
                value={graceDaysInput}
                onChange={(e) => setGraceDaysInput(e.target.value)}
                onBlur={() => {
                  if (graceDaysInput.trim() !== '' && Number.isFinite(parsedGrace)) {
                    setGraceDaysInput(String(safeDays));
                  }
                }}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912] disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="late-fee-label" className="block font-semibold text-[#0D1912]">
                Line Item Label
              </label>
              <input
                id="late-fee-label"
                type="text"
                disabled={!canWriteProfile}
                maxLength={80}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                className="w-full rounded-lg border border-[#D4DFD7] bg-white px-3 py-2 text-xs text-[#0D1912] disabled:bg-slate-50 disabled:text-slate-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="late-fee-currency" className="font-semibold text-[#0D1912]">
                Policy Currency:
              </label>
              <select
                id="late-fee-currency"
                disabled={!canWriteProfile}
                value={currencyCode}
                onChange={(e) => handleCurrencyChange(e.target.value)}
                className="rounded-lg border border-[#D4DFD7] bg-white px-2.5 py-1 text-xs text-[#0D1912] disabled:bg-slate-50 disabled:text-slate-500"
              >
                {CURRENCIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} ({c.symbol})
                  </option>
                ))}
              </select>
              {profileDefaultCurrency && profileDefaultCurrency !== currencyCode && canWriteProfile && (
                <button
                  type="button"
                  onClick={() => handleCurrencyChange(profileDefaultCurrency)}
                  className="px-2.5 py-1 rounded-full bg-amber-100 hover:bg-amber-200 text-amber-950 font-semibold cursor-pointer transition-colors"
                >
                  Sync to workspace default ({profileDefaultCurrency})
                </button>
              )}
            </div>
            <span className="text-[11px] text-[#4C6255]">
              Flat fees apply only to invoices matching {currencyCode}; percentage fees apply to all currencies.
            </span>
          </div>

          <div className="rounded-xl bg-[#F5F8F5] border border-[#DCE6DF] px-3.5 py-2.5 text-xs text-[#112A1F]">
            <span className="font-semibold">Terms preview: </span>
            <span>{previewText}</span>
          </div>

          {canWriteProfile ? (
            <div className="flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-5 h-9 rounded-full text-xs font-bold text-[#0B1F16] bg-[#9FE870] hover:bg-[#B1F087] transition-colors cursor-pointer disabled:opacity-50"
              >
                {saving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Save Late Fee Rule</span>
              </button>
            </div>
          ) : (
            <p className="text-[11px] text-[#4C6255]">
              View-only: only Workspace Owners and Admins can edit automatic late fee rules.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
