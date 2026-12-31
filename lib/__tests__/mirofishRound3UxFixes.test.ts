import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/',
}));

import { InvoiceBuilder } from '../../components/InvoiceBuilder';
import { ItemLibrary } from '../../components/ItemLibrary';
import { LandingPage } from '../../components/LandingPage';
import { PricingPageClient } from '../../components/PricingPageClient';
import { SampleOutputPreviewModal } from '../../components/SampleOutputPreviewModal';
import { hasClientSessionHint } from '../../hooks/useRepository';
import { LanguageProvider } from '../i18n/LanguageContext';
import { APP_TRANSLATIONS } from '../i18n/translations';
import { createBlankInvoice } from '../invoiceDefaults';
import { shouldAutoLaunchTour, TOUR_AUTO_LAUNCH_MIN_WIDTH } from '../productTour';
import { GUEST_PLAN_INFO, type WorkspacePlanInfo } from '../repo/types';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { Client, Invoice, ReusableItem } from '../types';

const ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(ROOT, relPath), 'utf8');
}

const PRO_PLAN_INFO: WorkspacePlanInfo = {
  mode: 'cloud',
  effectivePlan: 'pro',
  subscriptionStatus: 'active',
  isTrial: false,
  trialExpired: false,
  trialEndsAt: null,
  trialDaysLeft: 0,
  hasUsedTrial: true,
  orgId: 'org_1',
  orgName: 'Acme Studio',
  role: 'owner',
  isAdmin: true,
  seatsPurchased: 1,
  hasActiveSubscription: true,
  hasBillingCustomer: true,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
  workspaces: [
    {
      id: 'org_1',
      name: 'Acme Studio',
      type: 'personal',
      plan: 'pro',
      effectivePlan: 'pro',
      role: 'owner',
      seatsPurchased: 1,
    },
  ],
  cloudLimits: null,
  user: {
    id: 'usr_1',
    email: 'owner@acme.test',
    name: 'Alex Rivera',
    image: null,
  },
};

function sampleInvoice(over: Partial<Invoice> = {}): Invoice {
  const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-1001', {
    withSampleItem: true,
    now: new Date(2026, 11, 31),
  });
  return {
    ...base,
    id: '550e8400-e29b-41d4-a716-446655440000',
    clientName: 'Northwind Traders',
    clientEmail: 'ap@northwind.test',
    status: 'Sent',
    ...over,
  };
}

function createMemorySessionStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    key: (idx: number) => Array.from(store.keys())[idx] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
}

describe('MiroFish Round 3 UX Polish — Guest Tour, Instant Guest Hydration, Heading Hierarchy & Sample Preview', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('updates i18n copy for Backup & Restore tab, non-blocking tour tip, and guest template chip', () => {
    expect(APP_TRANSLATIONS.en.tabBackup).toBe('Backup & Restore');
    expect(APP_TRANSLATIONS.en.tourMandatoryNote).toBe(
      'Tip: You can close this guide anytime and reopen it from the Guide button.'
    );
    expect(APP_TRANSLATIONS.en.quotaGuestPrivacyChip).toBe(
      'Browser-private · 3 free templates, 2 Pro'
    );
  });

  it('gates auto-launch tour to desktop (>= 1024px) & builder tab while preserving ?tour=1 deep-links, and hydrates Guest Mode immediately', () => {
    expect(TOUR_AUTO_LAUNCH_MIN_WIDTH).toBe(1024);
    expect(shouldAutoLaunchTour(390)).toBe(false);
    expect(shouldAutoLaunchTour(768)).toBe(false);
    expect(shouldAutoLaunchTour(1023)).toBe(false);
    expect(shouldAutoLaunchTour(1024)).toBe(true);
    expect(shouldAutoLaunchTour(1440)).toBe(true);

    const homeClientSrc = readRepoFile('components/HomeWorkspaceClient.tsx');
    expect(homeClientSrc).toContain("const tabParam = params.get('tab')?.trim();");
    expect(homeClientSrc).toContain("const isBuilderTab = (!tabParam || tabParam === 'builder') && activeTab === 'builder';");
    expect(homeClientSrc).toContain('shouldAutoLaunchTour(window.innerWidth)');
    expect(homeClientSrc).toContain('if (isDeepLinkTour)');
    expect(homeClientSrc).toContain('(ws.isWorkspaceLoading || (ws.isSessionPending && hasClientSessionHint)) && !ws.currentInvoice');

    const repoSrc = readRepoFile('hooks/useRepository.ts');
    expect(repoSrc).toContain('if (isSessionPending && (sessionUserId || hasClientSessionHint())) return;');
    expect(repoSrc).toContain('if (!sessionUserId && guestLoadedRef.current && !isSessionPending) return;');
    expect(repoSrc).toContain('void fetchPdfQuota()');
    expect(repoSrc).toMatch(/setIsWorkspaceLoading\(false\);[\s\S]*void fetchPdfQuota\(\)/);

    // Behavioral checks for hasClientSessionHint()
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDocument = (globalThis as { document?: unknown }).document;
    try {
      const sessionStorage = createMemorySessionStorage();
      const doc = { cookie: '' };
      Object.defineProperty(globalThis, 'window', {
        value: { sessionStorage },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: doc,
        configurable: true,
        writable: true,
      });

      expect(hasClientSessionHint()).toBe(false);

      doc.cookie = '__client_uat=0; path=/';
      expect(hasClientSessionHint()).toBe(false);

      doc.cookie = '__client_uat=1735620000; path=/';
      expect(hasClientSessionHint()).toBe(true);

      doc.cookie = '';
      expect(hasClientSessionHint()).toBe(false);

      sessionStorage.setItem('egretbill_ws_meta_usr_1', '{"plan":"pro"}');
      expect(hasClientSessionHint()).toBe(true);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          value: origWindow,
          configurable: true,
          writable: true,
        });
      }
      if (origDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, 'document', {
          value: origDocument,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it('uses <h2> section headings under <h1> in InvoiceBuilder & ItemLibrary and renders concise mobile Guest watermark copy', () => {
    const builderHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(InvoiceBuilder, {
          initialInvoice: sampleInvoice(),
          businessProfile: DEFAULT_BUSINESS_PROFILE,
          clients: [],
          items: [],
          mode: 'guest',
          planInfo: GUEST_PLAN_INFO,
          onSaveInvoice: vi.fn(async (inv: Invoice) => inv),
          onSaveClient: vi.fn(async (c: Client) => c),
          onNewInvoice: vi.fn(),
        })
      )
    );

    expect(builderHtml.match(/<h1\b/g) ?? []).toHaveLength(1);
    const firstBuilderH2 = builderHtml.indexOf('<h2');
    const firstBuilderH3 = builderHtml.indexOf('<h3');
    expect(firstBuilderH2).toBeGreaterThan(-1);
    if (firstBuilderH3 !== -1) {
      expect(firstBuilderH2).toBeLessThan(firstBuilderH3);
    }
    expect(builderHtml).toContain('Guest PDF has watermark · Free account is clean');
    expect(builderHtml).toContain('Guest PDF includes small watermark · Free account removes it');

    const sampleItems: ReusableItem[] = [
      {
        id: 'itm_1',
        name: 'Brand Strategy Workshop',
        description: 'Half-day kickoff session',
        unitType: 'session',
        defaultUnitPrice: 650,
        taxable: true,
        createdAt: '2026-12-31T00:00:00.000Z',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
    ];
    const itemsHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(ItemLibrary, {
          items: sampleItems,
          currencySymbol: '$',
          currencyCode: 'USD',
          planInfo: PRO_PLAN_INFO,
          onSaveItem: vi.fn(async (i: ReusableItem) => i),
          onDeleteItem: vi.fn(async () => {}),
          onRestorePresets: vi.fn(async () => {}),
          onAddItemToInvoice: vi.fn(),
        })
      )
    );
    expect(itemsHtml.match(/<h1\b/g) ?? []).toHaveLength(1);
    expect(itemsHtml).toContain('<h2 class="text-sm font-bold text-slate-900 truncate">Brand Strategy Workshop</h2>');
    const firstItemsH2 = itemsHtml.indexOf('<h2');
    const firstItemsH3 = itemsHtml.indexOf('<h3');
    expect(firstItemsH2).toBeGreaterThan(-1);
    if (firstItemsH3 !== -1) {
      expect(firstItemsH2).toBeLessThan(firstItemsH3);
    }
  });

  it('keeps active mobile Header tab centered via aria-current scrollIntoView and softens right-edge ChevronRight gradient', () => {
    const headerSrc = readRepoFile('components/Header.tsx');
    expect(headerSrc).toContain("container.querySelector<HTMLElement>('[aria-current=\"page\"]')");
    expect(headerSrc).toContain("activeEl.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' })");
    expect(headerSrc).toContain('updateTabsScrollState();');
    expect(headerSrc).toContain('w-9 bg-gradient-to-l from-[#112A1F] via-[#112A1F]/90 to-transparent');
  });

  it('renders SampleOutputPreviewModal cleanly across all 3 tabs with zero /stripe/i or fabricated claims and wires it on LandingPage & PricingPageClient', () => {
    const closedHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: false,
        onClose: vi.fn(),
      })
    );
    expect(closedHtml).toBe('');

    const pdfTabHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'pdf',
      })
    );
    expect(pdfTabHtml).toContain('Preview Sample Output');
    expect(pdfTabHtml).toContain('Sample Invoice PDF');
    expect(pdfTabHtml).toContain('No-Login Client Hub');
    expect(pdfTabHtml).toContain('2026 Tax Prep Pack');
    expect(pdfTabHtml).toContain('INVOICE #INV-2026-042');
    expect(pdfTabHtml).toContain('0% EgretBill Fee');
    expect(pdfTabHtml).toContain('href="/builder"');
    expect(pdfTabHtml).not.toMatch(/stripe/i);

    const hubTabHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'hub',
      })
    );
    expect(hubTabHtml).toContain('No-Login Client Hub (/s/sample-link)');
    expect(hubTabHtml).toContain('Ask a Question / Request W-9');
    expect(hubTabHtml).not.toMatch(/stripe/i);

    const taxTabHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'tax',
      })
    );
    expect(taxTabHtml).toContain('Sample CPA ZIP Bundle (egretbill-cpa-pack-2026.zip)');
    expect(taxTabHtml).toContain('tax-summary-2026.pdf');
    expect(taxTabHtml).toContain('invoices-2026.csv');
    expect(taxTabHtml).toContain('expenses-2026.csv');
    expect(taxTabHtml).not.toMatch(/stripe/i);

    const modalSrc = readRepoFile('components/SampleOutputPreviewModal.tsx');
    expect(modalSrc).not.toMatch(/stripe/i);
    expect(modalSrc).not.toMatch(/trustpilot|g2|capterra|10,000\+ users|50,000\+/i);

    const landingHtml = renderToStaticMarkup(React.createElement(LandingPage));
    expect(landingHtml).toContain('Preview Sample Output');
    expect(landingHtml).not.toMatch(/stripe/i);

    const pricingHtml = renderToStaticMarkup(React.createElement(PricingPageClient));
    expect(pricingHtml).toContain('Preview Sample Output');
    expect(pricingHtml).not.toMatch(/stripe/i);
  });
});
