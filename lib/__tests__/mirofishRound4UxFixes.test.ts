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

import { ClientManagement } from '../../components/ClientManagement';
import { SampleOutputPreviewModal } from '../../components/SampleOutputPreviewModal';
import { clearCloudWorkspaceCache, hasClientSessionHint } from '../../hooks/useRepository';
import { LanguageProvider } from '../i18n/LanguageContext';
import type { WorkspacePlanInfo } from '../repo/types';
import type { Client } from '../types';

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

function createMemoryStorage(initial: Record<string, string> = {}) {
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

describe('MiroFish Round 4 UX Polish — Modal Mobile Layout, Cache Session Cleanup & Heading Hierarchy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clears egretbill_ws_meta_* from sessionStorage in clearCloudWorkspaceCache so hasClientSessionHint flips to false', () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDocument = (globalThis as { document?: unknown }).document;
    try {
      const sessionStorage = createMemoryStorage({
        egretbill_ws_meta_usr_1: '{"plan":"pro"}',
        egretbill_ws_meta_usr_2: '{"plan":"free"}',
        unrelated_key: 'keep-me',
      });
      Object.defineProperty(globalThis, 'window', {
        value: { sessionStorage },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'document', {
        value: { cookie: '' },
        configurable: true,
        writable: true,
      });

      expect(hasClientSessionHint()).toBe(true);

      // Clearing usr_1 removes only usr_1's metadata and preserves usr_2 and unrelated keys
      clearCloudWorkspaceCache('usr_1');
      expect(sessionStorage.getItem('egretbill_ws_meta_usr_1')).toBeNull();
      expect(sessionStorage.getItem('egretbill_ws_meta_usr_2')).toBe('{"plan":"free"}');
      expect(sessionStorage.getItem('unrelated_key')).toBe('keep-me');
      expect(hasClientSessionHint()).toBe(true);

      // Calling clearCloudWorkspaceCache() without userId clears all remaining egretbill_ws_meta_* keys
      clearCloudWorkspaceCache();
      expect(sessionStorage.getItem('egretbill_ws_meta_usr_2')).toBeNull();
      expect(sessionStorage.getItem('unrelated_key')).toBe('keep-me');
      expect(hasClientSessionHint()).toBe(false);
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

  it('uses strict storedTs > cachedTs reconciliation and skips redundant builderSessionKey bumps in hooks/useRepository.ts', () => {
    const repoSrc = readRepoFile('hooks/useRepository.ts');
    expect(repoSrc).toContain('if (Number.isFinite(storedTs) && (!Number.isFinite(cachedTs) || storedTs > cachedTs))');
    expect(repoSrc).not.toContain('storedTs >= cachedTs');
    expect(repoSrc).toContain('draftRef.current.id === reconciled.id');
    expect(repoSrc).toContain('draftRef.current.updatedAt === reconciled.updatedAt');
    expect(repoSrc).toContain('if (!isSameInvoice)');
    expect(repoSrc).toContain('preserveCurrentBuilder: opts?.preserveCurrentBuilder || Boolean(draftRef.current)');
  });

  it('invalidates warm cloud cache after /api/v1/workspace/switch in billing, team, and BookkeeperConsoleClient', () => {
    const billingSrc = readRepoFile('app/settings/billing/page.tsx');
    expect(billingSrc).toMatch(
      /\/api\/v1\/workspace\/switch[\s\S]*clearCloudWorkspaceCache\(session\?\.user\?\.id\)/
    );

    const teamSrc = readRepoFile('app/settings/team/page.tsx');
    expect(teamSrc).toMatch(
      /\/api\/v1\/workspace\/switch[\s\S]*clearCloudWorkspaceCache\(session\?\.user\?\.id\)/
    );

    const bookkeeperSrc = readRepoFile('components/BookkeeperConsoleClient.tsx');
    expect(bookkeeperSrc).toMatch(
      /\/api\/v1\/workspace\/switch[\s\S]*clearCloudWorkspaceCache\(\)/
    );
  });

  it('uses <h1> in HomeWorkspaceClient error fallback and <h2> for ClientManagement client cards (no h1 -> h3 skips)', () => {
    const homeClientSrc = readRepoFile('components/HomeWorkspaceClient.tsx');
    expect(homeClientSrc).toMatch(
      /<h1 className="text-base font-bold text-slate-900">[\s\S]*?Session Expired[\s\S]*?Could Not Load Cloud Workspace[\s\S]*?<\/h1>/
    );

    const sampleClients: Client[] = [
      {
        id: 'cli_1',
        name: 'Pinecrest Architecture LLC',
        company: 'Pinecrest Architecture',
        email: 'ap@pinecrest.example',
        phone: '555-0101',
        taxId: '12-3456789',
        address: '100 Main St',
        notes: '',
        createdAt: '2026-12-31T00:00:00.000Z',
        updatedAt: '2026-12-31T00:00:00.000Z',
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(ClientManagement, {
          clients: sampleClients,
          mode: 'cloud',
          planInfo: PRO_PLAN_INFO,
          onSaveClient: vi.fn(async (c: Client) => c),
          onDeleteClient: vi.fn(async () => {}),
          onCreateInvoiceForClient: vi.fn(),
        })
      )
    );

    expect(html.match(/<h1\b/g) ?? []).toHaveLength(1);
    expect(html).toContain('<h2 class="text-sm font-bold text-slate-900 truncate">Pinecrest Architecture LLC</h2>');
    const firstH2 = html.indexOf('<h2');
    const firstH3 = html.indexOf('<h3');
    expect(firstH2).toBeGreaterThan(-1);
    if (firstH3 !== -1) {
      expect(firstH2).toBeLessThan(firstH3);
    }
  });

  it('renders responsive mobile SampleOutputPreviewModal layouts across all 3 tabs', () => {
    const pdfHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'pdf',
      })
    );
    expect(pdfHtml).toContain('flex flex-nowrap items-center gap-1 sm:gap-1.5 overflow-x-auto scrollbar-none');
    expect(pdfHtml).toContain('sm:hidden divide-y divide-[#EFF5F0]');
    expect(pdfHtml).toContain('hidden sm:block overflow-x-auto');
    expect(pdfHtml).toContain('1 × $1,800.00');
    expect(pdfHtml).toContain('12 hrs × $150.00');

    const hubHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'hub',
      })
    );
    expect(hubHtml).toContain('whitespace-nowrap shrink-0');
    expect(hubHtml).toContain('Year: 2026');

    const taxHtml = renderToStaticMarkup(
      React.createElement(SampleOutputPreviewModal, {
        open: true,
        onClose: vi.fn(),
        initialTab: 'tax',
      })
    );
    expect(taxHtml).toContain('flex-col sm:flex-row sm:items-center justify-between');
    expect(taxHtml).toContain('inline-flex items-center gap-2 whitespace-nowrap shrink-0');
    expect(taxHtml).toContain('tax-summary-2026.pdf');
    expect(taxHtml).toContain('invoices-2026.csv');
    expect(taxHtml).toContain('expenses-2026.csv');
    expect(taxHtml).toContain('receipts/');
  });
});
