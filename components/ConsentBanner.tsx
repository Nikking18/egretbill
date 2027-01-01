'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Cookie } from 'lucide-react';

const STORAGE_KEY = 'fi_cookie_consent';
const GEO_COOKIE_NAME = 'fi_geo_consent';
const EUROPE_TZ_PREFIXES = ['Europe/', 'Atlantic/Canary', 'Atlantic/Madeira', 'Atlantic/Azores', 'Atlantic/Reykjavik', 'Atlantic/Faroe'];

type ConsentChoice = 'granted' | 'denied';

function hasGeoConsentCookie(): boolean {
  try {
    if (typeof document === 'undefined' || !document.cookie) return false;
    return document.cookie
      .split(';')
      .some((part) => part.trim() === `${GEO_COOKIE_NAME}=eea`);
  } catch {
    return false;
  }
}

function isEuUkChTimezone(): boolean {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return EUROPE_TZ_PREFIXES.some((prefix) => tz.startsWith(prefix));
  } catch {
    return false;
  }
}

function applyGtagConsent(choice: ConsentChoice) {
  if (typeof window !== 'undefined' && typeof window.gtag === 'function') {
    window.gtag('consent', 'update', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: choice,
    });
  }
}

function persistAndApplyConsent(choice: ConsentChoice) {
  try {
    window.localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Ignore storage errors
  }
  applyGtagConsent(choice);
}

export function CookiePreferencesButton({
  label = 'Cookie preferences',
  className = '',
}: {
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('fi:open-cookie-consent'));
        }
      }}
      className={className}
    >
      {label}
    </button>
  );
}

export function ConsentBanner() {
  const pathname = usePathname();
  const isBuilderRoute = pathname === '/builder' || Boolean(pathname?.startsWith('/builder/'));
  const [open, setOpen] = useState(false);
  const [focusBump, setFocusBump] = useState(0);
  const bannerRef = useRef<HTMLElement>(null);
  const declineBtnRef = useRef<HTMLButtonElement>(null);
  const shouldFocusOnOpenRef = useRef(false);
  const reopenOpenerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'granted' || saved === 'denied') {
        applyGtagConsent(saved);
      } else if (hasGeoConsentCookie() || isEuUkChTimezone()) {
        queueMicrotask(() => setOpen(true));
      }
    } catch {
      // Ignore storage access errors in locked-down browsers
    }

    const handleReopen = () => {
      reopenOpenerRef.current =
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement
          ? document.activeElement
          : null;
      shouldFocusOnOpenRef.current = true;
      setOpen(true);
      setFocusBump((prev) => prev + 1);
    };
    window.addEventListener('fi:open-cookie-consent', handleReopen);
    return () => window.removeEventListener('fi:open-cookie-consent', handleReopen);
  }, []);

  useEffect(() => {
    if (!open || focusBump === 0) return;
    if (shouldFocusOnOpenRef.current) {
      shouldFocusOnOpenRef.current = false;
      declineBtnRef.current?.focus({ preventScroll: true });
    }
  }, [open, focusBump]);

  useEffect(() => {
    if (!open) return;
    if (shouldFocusOnOpenRef.current) {
      shouldFocusOnOpenRef.current = false;
      declineBtnRef.current?.focus({ preventScroll: true });
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        const hasOtherModal = Array.from(
          document.querySelectorAll('[role="dialog"][aria-modal="true"]')
        ).some((el) => el !== bannerRef.current && !bannerRef.current?.contains(el));
        if (hasOtherModal) return;
        const hasOpenMenu = Array.from(
          document.querySelectorAll(
            '[aria-haspopup="menu"][aria-expanded="true"], header [aria-expanded="true"], [role="menu"]'
          )
        ).some((el) => !bannerRef.current?.contains(el));
        if (hasOpenMenu) return;

        persistAndApplyConsent('denied');
        const opener = reopenOpenerRef.current;
        reopenOpenerRef.current = null;
        setOpen(false);
        if (
          opener &&
          opener.isConnected &&
          bannerRef.current?.contains(document.activeElement)
        ) {
          opener.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  function handleChoice(choice: ConsentChoice) {
    persistAndApplyConsent(choice);
    const opener = reopenOpenerRef.current;
    reopenOpenerRef.current = null;
    setOpen(false);
    if (
      opener &&
      opener.isConnected &&
      bannerRef.current?.contains(document.activeElement)
    ) {
      opener.focus({ preventScroll: true });
    }
  }

  if (!open) return null;

  return (
    <aside
      ref={bannerRef}
      role="dialog"
      aria-modal="false"
      aria-live="polite"
      aria-label="Cookie preferences"
      className={`no-print fixed ${
        isBuilderRoute ? 'bottom-24 lg:bottom-4' : 'bottom-4'
      } left-4 right-4 sm:right-auto sm:max-w-md z-50 rounded-2xl border border-slate-200 bg-white p-3.5 sm:p-4 shadow-xl text-slate-800`}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700">
          <Cookie className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="space-y-2.5 text-xs leading-relaxed">
          <p className="text-slate-700">
            <strong className="font-semibold text-slate-900">Your Privacy Choices:</strong> Core invoicing works
            with essential storage only. We do <strong>not</strong> sell or share your personal information for
            cross-context behavioral advertising (CCPA/CPRA). Optional aggregate analytics cookies help us improve
            EgretBill — we <strong>never</strong> send invoice contents or client data. Press{' '}
            <kbd className="font-mono text-[11px] font-semibold text-slate-900">Esc</kbd> to decline.{' '}
            <Link
              href="/cookies"
              className="text-emerald-700 underline underline-offset-2 hover:text-emerald-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2 rounded-xs"
            >
              Cookie Policy
            </Link>
            {' · '}
            <Link
              href="/privacy"
              className="text-emerald-700 underline underline-offset-2 hover:text-emerald-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2 rounded-xs"
            >
              Privacy Policy
            </Link>
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button
              ref={declineBtnRef}
              type="button"
              onClick={() => handleChoice('denied')}
              className="min-h-[38px] rounded-lg border border-slate-800 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 transition-colors cursor-pointer"
            >
              Decline optional
            </button>
            <button
              type="button"
              onClick={() => handleChoice('granted')}
              className="min-h-[38px] rounded-lg border border-slate-800 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 transition-colors cursor-pointer"
            >
              Accept analytics
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
