import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  usePathname: () => '/builder',
}));

import BuilderPage from '../../app/builder/page';
import { BackupRestore } from '../../components/BackupRestore';
import { BusinessSettings } from '../../components/BusinessSettings';
import { HomeSeoOverview } from '../../components/HomeSeoOverview';
import { HomeWorkspaceClient } from '../../components/HomeWorkspaceClient';
import { InvoiceBuilder } from '../../components/InvoiceBuilder';
import { SavedInvoices } from '../../components/SavedInvoices';
import { TaxPrepClient } from '../../components/TaxPrepClient';
import { TimeTrackerClient } from '../../components/TimeTrackerClient';
import { clearCloudWorkspaceCache, warmCloudWorkspaceCache } from '../../hooks/useRepository';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import type { WorkspaceApiResponse, WorkspacePlanInfo } from '../repo/types';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { Client, Invoice } from '../types';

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

function makeWorkspaceResponse(userId: string, orgId: string): WorkspaceApiResponse {
  return {
    user: {
      id: userId,
      email: `${userId}@example.test`,
      name: `User ${userId}`,
      image: null,
      trialClaimed: false,
    },
    organization: {
      id: orgId,
      name: `Org ${orgId}`,
      type: 'personal',
      plan: 'pro',
      subscriptionStatus: 'active',
      seatsPurchased: 1,
      hasActiveSubscription: true,
      hasBillingCustomer: true,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: null,
    },
    role: 'owner',
    isAdmin: true,
    effectivePlan: 'pro',
    trial: {
      active: false,
      expired: false,
      endsAt: null,
      daysRemaining: 0,
    },
    counts: {
      invoices: 0,
      clients: 0,
      items: 0,
    },
    pdfQuota: null,
    cloudLimits: null,
    workspaces: [
      {
        id: orgId,
        name: `Org ${orgId}`,
        type: 'personal',
        plan: 'pro',
        effectivePlan: 'pro',
        role: 'owner',
        seatsPurchased: 1,
      },
    ],
  };
}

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

function createMemoryStorage() {
  const store = new Map<string, string>();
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

function installBrowserGlobals(fetchMock: typeof fetch) {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const origFetch = globalThis.fetch;

  const memStorage = createMemoryStorage();
  const fakeWindow = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: memStorage,
  };

  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: memStorage,
    configurable: true,
    writable: true,
  });
  globalThis.fetch = fetchMock;

  return () => {
    clearCloudWorkspaceCache();
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: origWindow,
        configurable: true,
        writable: true,
      });
    }
    if (origLocalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: origLocalStorage,
        configurable: true,
        writable: true,
      });
    }
    globalThis.fetch = origFetch;
  };
}

function makeJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('MiroFish Round 2 UX Polish — R2.1, R2.2, R2.3 & Code-Visible Fixes', () => {
  beforeEach(() => {
    clearCloudWorkspaceCache();
  });

  afterEach(() => {
    clearCloudWorkspaceCache();
    vi.restoreAllMocks();
  });

  describe('R2.1: Warm cloud workspace cache, tenant isolation & no loading flash', () => {
    it('exports warmCloudWorkspaceCache & clearCloudWorkspaceCache, deduplicates concurrent calls, and isolates tenants by userId + orgId', async () => {
      expect(typeof warmCloudWorkspaceCache).toBe('function');
      expect(typeof clearCloudWorkspaceCache).toBe('function');

      const workspaceCallsByUser: Record<string, number> = { usr_a: 0, usr_b: 0 };
      let activeUser = 'usr_a';

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/workspace') {
          workspaceCallsByUser[activeUser] = (workspaceCallsByUser[activeUser] ?? 0) + 1;
          const orgId = activeUser === 'usr_a' ? 'org_a' : 'org_b';
          return makeJsonResponse(makeWorkspaceResponse(activeUser, orgId));
        }
        if (url === '/api/v1/profile') {
          return makeJsonResponse({ profile: DEFAULT_BUSINESS_PROFILE });
        }
        if (url === '/api/v1/clients') {
          return makeJsonResponse({ clients: [] });
        }
        if (url === '/api/v1/items') {
          return makeJsonResponse({ items: [] });
        }
        if (url === '/api/v1/invoices/next-number') {
          return makeJsonResponse({ invoiceNumber: 'INV-0001' });
        }
        if (url.startsWith('/api/v1/invoices')) {
          return makeJsonResponse({ invoices: [] });
        }
        throw new Error(`Unexpected fetch URL in warm cache test: ${url}`);
      }) as unknown as typeof fetch;

      const restoreGlobals = installBrowserGlobals(fetchMock);
      try {
        // Concurrent warming for the same user deduplicates to a single fetch batch
        activeUser = 'usr_a';
        await Promise.all([
          warmCloudWorkspaceCache('usr_a'),
          warmCloudWorkspaceCache('usr_a'),
        ]);
        expect(workspaceCallsByUser.usr_a).toBe(1);

        // Repeat warm within TTL hits cache without re-fetching
        await warmCloudWorkspaceCache('usr_a');
        expect(workspaceCallsByUser.usr_a).toBe(1);

        // Warming a second tenant isolates its entry under (usr_b, org_b)
        activeUser = 'usr_b';
        await warmCloudWorkspaceCache('usr_b');
        expect(workspaceCallsByUser.usr_b).toBe(1);

        // Clearing usr_a invalidates only usr_a and preserves usr_b
        clearCloudWorkspaceCache('usr_a');
        await warmCloudWorkspaceCache('usr_b');
        expect(workspaceCallsByUser.usr_b).toBe(1);

        activeUser = 'usr_a';
        await warmCloudWorkspaceCache('usr_a');
        expect(workspaceCallsByUser.usr_a).toBe(2);

        // Clearing with no userId wipes all tenants
        clearCloudWorkspaceCache();
        activeUser = 'usr_b';
        await warmCloudWorkspaceCache('usr_b');
        expect(workspaceCallsByUser.usr_b).toBe(2);
      } finally {
        restoreGlobals();
      }
    });

    it('drops stale in-flight warm results when clearCloudWorkspaceCache(userId) runs mid-flight', async () => {
      let releaseWorkspace!: () => void;
      let workspaceCallCount = 0;

      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/workspace') {
          workspaceCallCount += 1;
          if (workspaceCallCount === 1) {
            await new Promise<void>((resolve) => {
              releaseWorkspace = resolve;
            });
          }
          return makeJsonResponse(makeWorkspaceResponse('usr_race', 'org_race'));
        }
        if (url === '/api/v1/profile') return makeJsonResponse({ profile: DEFAULT_BUSINESS_PROFILE });
        if (url === '/api/v1/clients') return makeJsonResponse({ clients: [] });
        if (url === '/api/v1/items') return makeJsonResponse({ items: [] });
        if (url === '/api/v1/invoices/next-number') return makeJsonResponse({ invoiceNumber: 'INV-0001' });
        if (url.startsWith('/api/v1/invoices')) return makeJsonResponse({ invoices: [] });
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as unknown as typeof fetch;

      const restoreGlobals = installBrowserGlobals(fetchMock);
      try {
        const firstWarm = warmCloudWorkspaceCache('usr_race');
        // Wait a microtask so getWorkspace() is in flight, then sign-out/switch clears cache
        await Promise.resolve();
        clearCloudWorkspaceCache('usr_race');
        releaseWorkspace();
        await firstWarm;

        // Because cache generation bumped mid-flight, stale result must NOT be cached
        await warmCloudWorkspaceCache('usr_race');
        expect(workspaceCallCount).toBe(2);
      } finally {
        restoreGlobals();
      }
    });

    it('invalidates warm cache on switchWorkspace & sign-out across useRepository, AuthBridgeProvider, and VoltAppNav', () => {
      const repoSrc = readRepoFile('hooks/useRepository.ts');
      expect(repoSrc).toMatch(/switchWorkspace[\s\S]*clearCloudWorkspaceCache\(sessionUserId \?\? undefined\)/);
      expect(repoSrc).toMatch(/switchWorkspace[\s\S]*forceRefresh:\s*true/);
      expect(repoSrc).toMatch(/handleSignOut[\s\S]*clearCloudWorkspaceCache\(sessionUserId \?\? undefined\)/);
      for (const mutationName of [
        'saveInvoice',
        'duplicateInvoice',
        'markInvoiceAsPaid',
        'deleteInvoice',
        'saveClient',
        'deleteClient',
        'saveItem',
        'deleteItem',
        'restorePresets',
        'saveProfile',
        'resetProfile',
        'uploadLogo',
        'removeLogo',
        'importBackup',
        'handleBuilderChange',
      ]) {
        expect(repoSrc, `${mutationName} should keep warm cache synced`).toContain(mutationName);
      }
      expect(repoSrc).toContain('patchWarmCloudWorkspaceEntry');

      const authSrc = readRepoFile('components/AuthBridgeProvider.tsx');
      // ClerkAuthBridge, BetterAuthBridge, and fallback useAuthBridge all clear warm cache on signOut
      expect(authSrc.match(/clearCloudWorkspaceCache\(/g)?.length).toBeGreaterThanOrEqual(3);

      const navSrc = readRepoFile('components/VoltAppNav.tsx');
      expect(navSrc).toContain('warmCloudWorkspaceCache(authData.user.id)');
      expect(navSrc).toContain('clearCloudWorkspaceCache(user?.id)');
      expect(navSrc).toContain('onPointerDown');
      expect(navSrc).toContain('onTouchStart');
      expect(navSrc).toContain('onMouseEnter');
      expect(navSrc).toContain('onFocus');
      expect(navSrc).toContain("item.href.startsWith('/builder')");
    });

    it('removes "Loading your cloud workspace..." flash, prevents Guest-chrome flash on session hint, and preserves BuilderPage({}) SSR 18 currencies', async () => {
      const clientSrc = readRepoFile('components/HomeWorkspaceClient.tsx');
      const repoSrc = readRepoFile('hooks/useRepository.ts');
      expect(clientSrc).not.toContain('Loading your cloud workspace');
      expect(clientSrc).not.toContain('Preparing invoice workspace');
      expect(repoSrc).toContain('egretbill_ws_meta_');
      expect(repoSrc).toContain('__client_uat');
      expect(clientSrc).toContain('hasClientSessionHint as getClientSessionHintSnapshot');
      expect(clientSrc).toContain('ws.isSessionPending && hasClientSessionHint');
      expect(clientSrc).toContain('aria-busy="true"');

      // app/builder/page.tsx must stay free of next/headers so BuilderPage({}) SSR stays static/cacheable
      const builderPageSrc = readRepoFile('app/builder/page.tsx');
      expect(builderPageSrc).not.toContain('next/headers');
      expect(builderPageSrc).toContain('<HomeSeoOverview headingLevel="h2" />');

      const builderElement = await BuilderPage({});
      const ssrHtml = renderToStaticMarkup(React.createElement(LanguageProvider, null, builderElement));
      expect(ssrHtml).toContain('18 currencies');
      expect(ssrHtml).toContain('aria-busy="true"');
      expect(ssrHtml).toContain('Loading workspace');
      expect(ssrHtml).not.toContain('Loading your cloud workspace');
      expect(ssrHtml).not.toMatch(/stripe/i);
    });
  });

  describe('R2.2: Semantic <h1> across /builder and /builder?tab=* without duplicate headings', () => {
    it('renders visible <h1> on both desktop and mobile in InvoiceBuilder (no hidden sm:block)', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(InvoiceBuilder, {
            initialInvoice: sampleInvoice(),
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            clients: [],
            items: [],
            mode: 'cloud',
            planInfo: PRO_PLAN_INFO,
            onSaveInvoice: vi.fn(async (inv: Invoice) => inv),
            onSaveClient: vi.fn(async (c: Client) => c),
            onNewInvoice: vi.fn(),
          })
        )
      );

      const h1Matches = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
      expect(h1Matches).toHaveLength(1);
      expect(h1Matches[0]).toContain('New Invoice');
      expect(h1Matches[0]).not.toContain('hidden sm:block');
      expect(h1Matches[0]).not.toContain('sr-only');
    });

    it('renders visible non-empty <h1> in SavedInvoices (no sr-only)', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(SavedInvoices, {
            invoices: [sampleInvoice()],
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            mode: 'cloud',
            planInfo: PRO_PLAN_INFO,
            onOpenInvoice: vi.fn(),
            onDuplicateInvoice: vi.fn(async () => ({})),
            onMarkAsPaid: vi.fn(async () => {}),
            onDeleteInvoice: vi.fn(async () => {}),
            onCreateNewClick: vi.fn(),
          })
        )
      );

      const h1Matches = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
      expect(h1Matches).toHaveLength(1);
      expect(h1Matches[0]).toContain('Saved Invoices');
      expect(h1Matches[0]).not.toContain('sr-only');
    });

    it('renders exactly one tab-appropriate visible <h1> in HomeWorkspaceClient skeleton for every builder tab', () => {
      const cases: Array<[tab: 'builder' | 'saved' | 'clients' | 'items' | 'settings' | 'backup', expected: string]> = [
        ['builder', 'New Invoice'],
        ['saved', 'Saved Invoices'],
        ['clients', 'Clients'],
        ['items', 'Item Library'],
        ['settings', 'Business Settings'],
        ['backup', 'Backup &amp; Restore'],
      ];

      for (const [tab, expectedHeading] of cases) {
        const html = renderToStaticMarkup(
          React.createElement(
            LanguageProvider,
            null,
            React.createElement(HomeWorkspaceClient, {
              initialTab: tab,
              seoOverview: HomeSeoOverview({ headingLevel: 'h2' }),
            })
          )
        );
        const h1Matches = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
        expect(h1Matches, `tab=${tab} must have exactly one <h1>`).toHaveLength(1);
        expect(h1Matches[0]).toContain(expectedHeading);
        expect(h1Matches[0]).not.toContain('sr-only');
      }
    });

    it('defaults HomeSeoOverview headingLevel to "h1" and switches to "h2" when headingLevel="h2" is passed', () => {
      const defaultHtml = renderToStaticMarkup(React.createElement(HomeSeoOverview));
      expect(defaultHtml.match(/<h1\b/g) ?? []).toHaveLength(1);
      expect(defaultHtml).toContain('<h1');

      const h2Html = renderToStaticMarkup(HomeSeoOverview({ headingLevel: 'h2' }));
      expect(h2Html.match(/<h1\b/g) ?? []).toHaveLength(0);
      expect(h2Html).toContain('<h2 class="text-2xl font-bold');
    });
  });

  describe('R2.3 & Code-Visible UX Polish: TaxPrepClient, TimeTrackerClient, BusinessSettings, BackupRestore', () => {
    it('prevents Refresh button and Calendar Year select wrapping in TaxPrepClient at 1440x900', () => {
      // Unauthenticated SSR fallback also renders a clean single <h1>
      const unauthHtml = renderToStaticMarkup(React.createElement(TaxPrepClient));
      expect(unauthHtml.match(/<h1\b/g) ?? []).toHaveLength(1);

      const taxSrc = readRepoFile('components/TaxPrepClient.tsx');
      // Header left block allows shrinking, right controls prevent desktop wrap
      expect(taxSrc).toContain('className="min-w-0 flex-1"');
      expect(taxSrc).toContain('max-w-xl');
      expect(taxSrc).toContain('className="flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0"');
      expect(taxSrc).toMatch(/United States \(IRS\)[\s\S]*whitespace-nowrap/);
      expect(taxSrc).toMatch(/Canada \(CRA\)[\s\S]*whitespace-nowrap/);
      expect(taxSrc).toMatch(/Refresh[\s\S]*whitespace-nowrap/);

      // Secondary controls card stacks vertically and <select> stays single-line
      expect(taxSrc).toContain('bg-white border border-[#D4DFD7] rounded-2xl p-4 flex flex-col gap-2.5');
      expect(taxSrc).toMatch(
        /aria-label="Tax year calendar regime"[\s\S]{0,160}whitespace-nowrap shrink-0 max-w-full/
      );
    });

    it('keeps TimeTrackerClient Start Timer / Save Hours and Billable checkbox on a single row on >= 640px', () => {
      const unauthHtml = renderToStaticMarkup(React.createElement(TimeTrackerClient));
      expect(unauthHtml.match(/<h1\b/g) ?? []).toHaveLength(1);

      const timeSrc = readRepoFile('components/TimeTrackerClient.tsx');
      expect(timeSrc).toContain(
        'className="sm:col-span-12 flex flex-col sm:flex-row sm:flex-nowrap sm:items-center justify-between gap-3 pt-1"'
      );
      expect(timeSrc).toContain(
        'className="flex flex-wrap sm:flex-nowrap items-center gap-3 flex-1 min-w-0"'
      );
      expect(timeSrc).toContain(
        'className="inline-flex items-center gap-1.5 font-semibold text-[#0D1912] cursor-pointer whitespace-nowrap shrink-0"'
      );
      expect(timeSrc).toContain("entryTab === 'timer' ? 'Start Timer' : 'Save Hours'");
      expect(timeSrc).toContain('whitespace-nowrap shrink-0 disabled:opacity-50 w-full sm:w-auto');
    });

    it('uses <h2> section headings directly under <h1> in BusinessSettings and BackupRestore (no h1 -> h3 skips)', () => {
      const bizHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(BusinessSettings, {
            profile: DEFAULT_BUSINESS_PROFILE,
            mode: 'cloud',
            planInfo: PRO_PLAN_INFO,
            onSaveProfile: vi.fn(async () => ({})),
            onClearProfile: vi.fn(async () => ({})),
          })
        )
      );
      expect(bizHtml.match(/<h1\b/g) ?? []).toHaveLength(1);
      expect(bizHtml).toContain('<h2 class="text-sm font-bold text-slate-900">Business Information &amp; Branding</h2>');
      expect(bizHtml).toContain('<h2 class="text-sm font-bold text-slate-900">Default Invoice Settings &amp; Preferences</h2>');
      const firstBizH2 = bizHtml.indexOf('<h2');
      const firstBizH3 = bizHtml.indexOf('<h3');
      expect(firstBizH2).toBeGreaterThan(-1);
      if (firstBizH3 !== -1) {
        expect(firstBizH2).toBeLessThan(firstBizH3);
      }

      const backupHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(BackupRestore, {
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            clients: [],
            items: [],
            invoices: [],
            mode: 'cloud',
            onImportBackup: vi.fn(async () => {}),
            onClearAllData: vi.fn(async () => {}),
          })
        )
      );
      expect(backupHtml.match(/<h1\b/g) ?? []).toHaveLength(1);
      expect(backupHtml).toContain('<h2 class="text-sm font-bold text-slate-900">Export JSON Backup &amp; CSV Ledger</h2>');
      expect(backupHtml).toContain('<h2 class="text-sm font-bold text-slate-900">Import &amp; Restore JSON</h2>');
      expect(backupHtml).toContain('1-Click Tax-Period &amp; Offboarding ZIP Bundle');
      const firstBackupH2 = backupHtml.indexOf('<h2');
      const firstBackupH3 = backupHtml.indexOf('<h3');
      expect(firstBackupH2).toBeGreaterThan(-1);
      if (firstBackupH3 !== -1) {
        expect(firstBackupH2).toBeLessThan(firstBackupH3);
      }
    });
  });
});
