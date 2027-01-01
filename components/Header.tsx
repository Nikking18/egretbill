'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
import Link from 'next/link';
import {
  FileText,
  Receipt,
  Users,
  Package,
  Building2,
  Database,
  BookOpen,
  Cloud,
  ShieldCheck,
  ChevronRight,
  Compass,
  LayoutDashboard,
} from 'lucide-react';
import { useTranslation } from '../lib/i18n/LanguageContext';
import { AccountMenu } from './AccountMenu';
import { BrandMark } from './BrandMark';
import { GUEST_PLAN_INFO, WorkspaceMode, WorkspacePlanInfo } from '../lib/repo/types';

export type TabType = 'builder' | 'saved' | 'clients' | 'items' | 'settings' | 'backup';

const GUIDE_BUTTON_A11Y = {
  en: {
    ariaLabel: 'Start interactive product guide',
    title: 'Start interactive 30-second product guide',
  },
} as const;

export interface HeaderProps {
  activeTab: TabType;
  setActiveTab: (tab: TabType) => void;
  savedCount: number;
  mode?: WorkspaceMode;
  isSessionPending?: boolean;
  planInfo?: WorkspacePlanInfo;
  cloudUsage?: { invoices: number; clients: number; items: number };
  hasPendingLocalMigration?: boolean;
  pendingLocalCount?: number;
  onOpenMigrationWizard?: () => void;
  onSwitchWorkspace?: (organizationId: string) => Promise<void>;
  onSignOut?: () => Promise<void>;
  onNewInvoiceClick?: () => void;
  onShowPrivacyModal?: () => void;
  onStartTour?: () => void;
  hideDesktopTabs?: boolean;
  compactCloudDesktop?: boolean;
}

const COMPACT_SECTION_TITLES: Record<TabType, string> = {
  builder: 'New Invoice',
  saved: 'Invoices',
  clients: 'Clients',
  items: 'Saved Items',
  settings: 'Business Settings',
  backup: 'Backup & Restore',
};

export function Header({
  activeTab,
  setActiveTab,
  savedCount,
  mode = 'guest',
  isSessionPending = false,
  planInfo = GUEST_PLAN_INFO,
  cloudUsage,
  hasPendingLocalMigration = false,
  pendingLocalCount,
  onOpenMigrationWizard,
  onSwitchWorkspace,
  onSignOut,
  onShowPrivacyModal,
  onStartTour,
  hideDesktopTabs = false,
  compactCloudDesktop = false,
}: HeaderProps) {
  const { t } = useTranslation();
  const guideA11y = GUIDE_BUTTON_A11Y.en;
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const tabsNavRef = useRef<HTMLElement | null>(null);

  const navItems: {
    id: TabType;
    labelKey: string;
    customLabel?: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }[] = [
    { id: 'builder', labelKey: 'tabNewInvoice', icon: FileText },
    { id: 'saved', labelKey: 'tabSavedInvoices', icon: Receipt, badge: savedCount },
    { id: 'clients', labelKey: 'tabClients', icon: Users },
    { id: 'items', labelKey: 'tabItemLibrary', icon: Package },
    { id: 'settings', labelKey: 'tabSettings', icon: Building2 },
    { id: 'backup', labelKey: 'tabBackup', icon: Database },
  ];

  const isCloud = mode === 'cloud';

  const updateTabsScrollState = useCallback(() => {
    const el = tabsNavRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 8);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 8);
  }, []);

  useEffect(() => {
    const container = tabsNavRef.current;
    if (container) {
      const activeEl = container.querySelector<HTMLElement>('[aria-current="page"]');
      if (activeEl) {
        activeEl.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' });
      }
    }
    updateTabsScrollState();
  }, [activeTab, updateTabsScrollState]);

  useEffect(() => {
    updateTabsScrollState();
    window.addEventListener('resize', updateTabsScrollState);
    const el = tabsNavRef.current;
    const ro =
      el && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateTabsScrollState)
        : null;
    if (el && ro) {
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('resize', updateTabsScrollState);
      ro?.disconnect();
    };
  }, [savedCount, updateTabsScrollState]);

  const handleTabsScroll = () => {
    updateTabsScrollState();
  };

  return (
    <>
    {compactCloudDesktop && (
      <div className="flex no-print sticky top-14 lg:top-0 z-20 h-13 bg-white/95 backdrop-blur-xs border-b border-[#E3ECE6] text-[#0D1912] px-4 sm:px-6 lg:px-8 items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-display text-[15px] font-bold tracking-[-0.02em] text-[#0D1912] truncate">
            {COMPACT_SECTION_TITLES[activeTab]}
          </span>
          {onShowPrivacyModal ? (
            <button
              type="button"
              onClick={onShowPrivacyModal}
              className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#F5F8F5] border border-[#DCE6DF] hover:bg-[#EFF5F0] text-[11px] font-medium text-[#2F4338] cursor-pointer whitespace-nowrap"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[#1A6E35]" aria-hidden="true" />
              <span>Cloud synced</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#F5F8F5] border border-[#DCE6DF] text-[11px] font-medium text-[#2F4338] whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full bg-[#1A6E35]" aria-hidden="true" />
              <span>Cloud synced</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {planInfo.workspaces.length > 1 && onSwitchWorkspace && (
            <select
              aria-label="Switch active workspace"
              value={planInfo.orgId ?? ''}
              onChange={(e) => {
                if (e.target.value) void onSwitchWorkspace(e.target.value);
              }}
              className="h-8 max-w-[140px] sm:max-w-[200px] truncate rounded-lg border border-[#D4DFD7] bg-[#F5F8F5] px-2.5 text-xs font-semibold text-[#112A1F] cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#112A1F] focus:border-[#112A1F]"
            >
              {planInfo.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          )}
          {hasPendingLocalMigration && onOpenMigrationWizard && (
            <button
              type="button"
              onClick={onOpenMigrationWizard}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#EBF9E1] border border-[#CBE8BA] hover:bg-[#DCF3CE] text-xs font-semibold text-[#14532D] cursor-pointer whitespace-nowrap"
            >
              <span>Import local{pendingLocalCount ? ` (${pendingLocalCount})` : ''}</span>
            </button>
          )}
          {onStartTour && (
            <button
              type="button"
              onClick={onStartTour}
              aria-label={guideA11y.ariaLabel}
              title={guideA11y.title}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-[#D4DFD7] bg-[#F5F8F5] hover:bg-[#EFF5F0] text-xs font-semibold text-[#112A1F] cursor-pointer whitespace-nowrap"
            >
              <Compass className="w-3.5 h-3.5 text-[#1A6E35] shrink-0" aria-hidden="true" />
              <span>{t('btnGuide')}</span>
            </button>
          )}
        </div>
      </div>
    )}
    <header
      className={`no-print bg-[#112A1F] text-white border-b border-[rgba(203,224,210,0.14)] sticky top-0 z-30 ${
        compactCloudDesktop ? 'hidden' : ''
      }`}
    >
      <div className="max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-8">
        {/* Top Utility & Brand Bar */}
        <div className="flex items-center justify-between gap-2 h-13 sm:h-14">
          {/* Brand Mark & Clickable Privacy / Mode Pill */}
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <Link
              href="/"
              className={`${
                hideDesktopTabs ? 'flex lg:hidden' : 'flex'
              } items-center gap-2 sm:gap-2.5 hover:opacity-90 transition-opacity cursor-pointer min-w-0 focus-visible:outline-[#9FE870]`}
            >
              <BrandMark variant="dark" size={26} />
              <div className="min-w-0">
                <span className="block font-display text-sm sm:text-[17px] font-bold text-white leading-none tracking-[-0.03em] truncate">
                  {t('appName')}
                </span>
              </div>
            </Link>

            {onShowPrivacyModal ? (
              <button
                type="button"
                onClick={onShowPrivacyModal}
                title={t('privacyModalTitle')}
                className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-medium rounded-full whitespace-nowrap transition-colors cursor-pointer shrink-0 border border-[rgba(203,224,210,0.22)] bg-[rgba(255,255,255,0.06)] hover:bg-[rgba(159,232,112,0.14)] text-[#CBE0D2] focus-visible:outline-[#9FE870]"
              >
                {isCloud ? (
                  <Cloud className="w-3 h-3 shrink-0 text-[#9FE870]" />
                ) : (
                  <ShieldCheck className="w-3 h-3 shrink-0 text-[#9FE870]" />
                )}
                <span>{isCloud ? t('cloudSyncedNotice') : t('privacyStripDetails')}</span>
              </button>
            ) : isCloud ? (
              <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-medium bg-[rgba(255,255,255,0.06)] text-[#CBE0D2] border border-[rgba(203,224,210,0.22)] rounded-full whitespace-nowrap shrink-0">
                <Cloud className="w-3 h-3 shrink-0 text-[#9FE870]" />
                <span>{t('cloudSyncedNotice')}</span>
              </span>
            ) : (
              <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-medium bg-[rgba(255,255,255,0.06)] text-[#CBE0D2] border border-[rgba(203,224,210,0.22)] rounded-full whitespace-nowrap shrink-0">
                <ShieldCheck className="w-3 h-3 shrink-0 text-[#9FE870]" />
                <span>{t('clientSideNotice')}</span>
              </span>
            )}
          </div>

          {/* Right Utility Controls */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {onStartTour && (
              <button
                type="button"
                onClick={onStartTour}
                aria-label={guideA11y.ariaLabel}
                title={guideA11y.title}
                className="inline-flex items-center justify-center gap-1.5 border border-[rgba(159,232,112,0.45)] bg-[#1B3E2E] hover:bg-[#224C39] text-white font-semibold text-[11px] sm:text-xs rounded-full px-2.5 sm:px-3 py-1.5 min-h-[34px] sm:min-h-[32px] transition-colors shrink-0 whitespace-nowrap cursor-pointer focus-visible:outline-[#9FE870]"
              >
                <Compass className="w-3.5 h-3.5 text-[#9FE870] shrink-0" aria-hidden="true" />
                <span className="hidden md:inline">{t('btnGuide')}</span>
              </button>
            )}

            {isCloud && (
              <Link
                href="/dashboard"
                aria-label="Overview"
                title="Overview"
                className={`${
                  hideDesktopTabs ? 'inline-flex lg:hidden' : 'inline-flex'
                } items-center justify-center gap-1.5 text-[#CBE0D2] hover:text-[#9FE870] font-semibold text-[11px] sm:text-xs rounded-lg px-2 py-1.5 min-h-[34px] sm:min-h-[32px] transition-colors shrink-0 whitespace-nowrap focus-visible:outline-[#9FE870]`}
              >
                <LayoutDashboard className="w-3.5 h-3.5 text-[#9FE870] shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Overview</span>
              </Link>
            )}

            <Link
              href="/pricing"
              className="inline-flex items-center justify-center gap-1.5 text-[#CBE0D2] hover:text-white font-semibold text-[11px] sm:text-xs rounded-lg px-2 py-1.5 min-h-[34px] sm:min-h-[32px] transition-colors shrink-0 whitespace-nowrap focus-visible:outline-[#9FE870]"
            >
              <span>{t('btnPricing')}</span>
            </Link>

            <Link
              href="/blog"
              className="hidden sm:inline-flex items-center justify-center gap-1.5 text-[#CBE0D2] hover:text-white font-semibold text-[11px] sm:text-xs rounded-lg px-2 py-1.5 min-h-[34px] sm:min-h-[32px] transition-colors shrink-0 whitespace-nowrap focus-visible:outline-[#9FE870]"
            >
              <BookOpen className="w-3.5 h-3.5 text-[#8EB29C] shrink-0" aria-hidden="true" />
              <span>{t('btnBlogShort')}</span>
            </Link>

            <AccountMenu
              mode={mode}
              isSessionPending={isSessionPending}
              planInfo={planInfo}
              cloudUsage={cloudUsage}
              hasPendingLocalMigration={hasPendingLocalMigration}
              pendingLocalCount={pendingLocalCount}
              onOpenMigrationWizard={onOpenMigrationWizard}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onSwitchWorkspace={onSwitchWorkspace}
              onSignOut={onSignOut ?? (async () => {})}
            />
          </div>
        </div>

        {/* Workspace Tab Navigation with Mobile Horizontal Scroll Cue */}
        <div
          className={`relative border-t border-[rgba(203,224,210,0.12)] ${
            hideDesktopTabs ? 'lg:hidden' : ''
          }`}
        >
          <nav
            ref={tabsNavRef}
            aria-label="Workspace sections"
            data-tour="workspace-tabs"
            data-fade-left={canScrollLeft ? 'true' : undefined}
            data-fade-right={canScrollRight ? 'true' : undefined}
            onScroll={handleTabsScroll}
            className="flex items-center gap-0.5 sm:gap-2 overflow-x-auto h-10 scrollbar-none text-[11.5px] sm:text-[13px] pr-8 sm:pr-0"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative flex items-center gap-1.5 h-full px-2.5 sm:px-3.5 whitespace-nowrap transition-colors cursor-pointer shrink-0 focus-visible:outline-[#9FE870] ${
                    isActive
                      ? 'text-[#9FE870] font-bold'
                      : 'text-[#CBE0D2] font-medium hover:text-white'
                  }`}
                >
                  <Icon
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isActive ? 'text-[#9FE870]' : 'text-[#8EB29C]'
                    }`}
                  />
                  <span>{item.customLabel || t(item.labelKey)}</span>
                  {item.badge !== undefined && item.badge > 0 && (
                    <span
                      className={`ml-0.5 px-1.5 py-0.5 text-[10px] font-mono tabular-nums font-semibold rounded-full leading-none ${
                        isActive
                          ? 'bg-[#9FE870] text-[#0B1F16]'
                          : 'bg-[rgba(255,255,255,0.12)] text-[#CBE0D2]'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute left-2 right-2 bottom-0 h-[3px] rounded-t-[3px] bg-[#9FE870]"
                    />
                  )}
                </button>
              );
            })}
          </nav>
          {canScrollRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none sm:hidden absolute right-0 top-0 bottom-0 w-9 bg-gradient-to-l from-[#112A1F] via-[#112A1F]/90 to-transparent flex items-center justify-end pr-1 z-10"
            >
              <ChevronRight className="w-3.5 h-3.5 text-[#8EB29C]" />
            </div>
          )}
        </div>
      </div>
    </header>
    </>
  );
}
