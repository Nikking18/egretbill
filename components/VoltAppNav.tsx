'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download, Menu, Plus, X } from 'lucide-react';
import { BrandMark } from './BrandMark';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type VoltAppNavSection =
  | 'dashboard'
  | 'autopilot'
  | 'tax-prep'
  | 'workspaces'
  | 'builder'
  | 'saved'
  | 'clients'
  | 'billing'
  | 'team'
  | 'admin';

export interface VoltAppNavProps {
  active: VoltAppNavSection;
  newInvoiceHref?: string;
}

const APP_LINKS: { key: VoltAppNavSection; href: string; label: string }[] = [
  { key: 'dashboard', href: '/dashboard', label: 'Pipeline' },
  { key: 'autopilot', href: '/autopilot', label: 'Autopilot' },
  { key: 'tax-prep', href: '/tax-prep', label: 'Tax Prep' },
  { key: 'builder', href: '/builder', label: 'Builder' },
  { key: 'saved', href: '/builder?tab=saved', label: 'Saved' },
  { key: 'clients', href: '/builder?tab=clients', label: 'Clients' },
  { key: 'billing', href: '/settings/billing', label: 'Billing' },
  { key: 'team', href: '/settings/team', label: 'Team' },
];

export function VoltAppNav({ active, newInvoiceHref = '/builder' }: VoltAppNavProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installDismissed, setInstallDismissed] = useState(false);

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setInstallPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const handleInstallClick = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      setInstallPrompt(null);
    } else {
      setInstallDismissed(true);
    }
  };

  return (
    <header className="no-print sticky top-0 z-30 bg-[#112A1F] border-b border-[rgba(203,224,210,0.14)]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-14 flex items-center justify-between gap-3">
        <div className="flex items-center gap-6 lg:gap-8 min-w-0 h-full">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 text-white hover:opacity-90 transition-opacity shrink-0 focus-visible:outline-[#9FE870]"
          >
            <BrandMark variant="dark" size={26} />
            <span className="font-display text-[17px] font-bold tracking-[-0.03em] leading-none truncate">
              EgretBill
            </span>
          </Link>

          <nav className="hidden md:flex items-center gap-1 h-full" aria-label="Workspace navigation">
            {APP_LINKS.map((item) => {
              const isActive = item.key === active;
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative h-full px-3.5 inline-flex items-center text-[13.5px] transition-colors whitespace-nowrap focus-visible:outline-[#9FE870] ${
                    isActive
                      ? 'text-[#9FE870] font-bold'
                      : 'text-[#CBE0D2] font-medium hover:text-white'
                  }`}
                >
                  {item.label}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute left-2.5 right-2.5 bottom-0 h-[3px] rounded-t-[3px] bg-[#9FE870]"
                    />
                  )}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {installPrompt && !installDismissed && (
            <div className="hidden sm:inline-flex items-center rounded-full border border-white/20 bg-white/10 text-[#CBE0D2] text-[12px] font-semibold overflow-hidden">
              <button
                type="button"
                onClick={() => void handleInstallClick()}
                className="inline-flex items-center gap-1.5 pl-3 pr-2 h-8 hover:text-white cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Install App
              </button>
              <button
                type="button"
                aria-label="Dismiss install prompt"
                onClick={() => setInstallDismissed(true)}
                className="px-2 h-8 hover:text-white hover:bg-white/10 cursor-pointer"
              >
                <X className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>
          )}
          <Link
            href={newInvoiceHref}
            className="inline-flex items-center justify-center gap-1.5 h-9 min-h-[44px] sm:min-h-[36px] px-4 rounded-full bg-[#9FE870] hover:bg-[#B1F087] text-[#0B1F16] text-[13px] font-bold tracking-[-0.01em] transition-colors whitespace-nowrap focus-visible:outline-[#9FE870]"
          >
            <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            <span>New Invoice</span>
          </Link>
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={menuOpen ? 'Close workspace menu' : 'Open workspace menu'}
            aria-expanded={menuOpen}
            className="md:hidden inline-flex items-center justify-center w-11 h-11 rounded-lg text-[#CBE0D2] hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-[#9FE870]"
          >
            {menuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>
      </div>

      {menuOpen && (
        <nav
          aria-label="Mobile workspace navigation"
          className="md:hidden border-t border-[rgba(203,224,210,0.14)] bg-[#0B1F16] px-4 py-2.5 space-y-1"
        >
          {APP_LINKS.map((item) => {
            const isActive = item.key === active;
            return (
              <Link
                key={item.key}
                href={item.href}
                onClick={() => setMenuOpen(false)}
                className={`flex items-center min-h-[44px] px-3 rounded-lg text-sm transition-colors ${
                  isActive
                    ? 'bg-[rgba(159,232,112,0.14)] text-[#9FE870] font-bold'
                    : 'text-[#CBE0D2] font-medium hover:text-white hover:bg-white/5'
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
}
