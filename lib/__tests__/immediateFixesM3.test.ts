import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/pricing',
}));

vi.mock('next/font/google', () => ({
  Bricolage_Grotesque: () => ({ variable: '--font-display' }),
  Figtree: () => ({ variable: '--font-sans' }),
  Instrument_Serif: () => ({ variable: '--font-serif' }),
  Martian_Mono: () => ({ variable: '--font-mono' }),
}));

import { metadata as layoutMetadata } from '../../app/layout';
import { metadata as homeMetadata } from '../../app/page';
import { metadata as pricingMetadata } from '../../app/pricing/page';
import { metadata as builderMetadata } from '../../app/builder/page';
import { metadata as compareMetadata } from '../../app/compare/page';
import { GET as getPricingMd } from '../../app/pricing.md/route';
import { GET as getLlmsTxt } from '../../app/llms.txt/route';
import { GET as getLlmsFullTxt } from '../../app/llms-full.txt/route';
import { LandingPage } from '../../components/LandingPage';
import { HomeSeoOverview, HOME_FAQS } from '../../components/HomeSeoOverview';
import { PricingPageClient } from '../../components/PricingPageClient';
import { INVOICE_CSV_HEADERS } from '../csvExport';
import { PRICING_FAQS } from '../pricingFaqs';
import { COMPARISON_GUIDES } from '../comparisons';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

const PUBLIC_FILES_FOR_20_COL = [
  'app/page.tsx',
  'app/pricing/page.tsx',
  'app/pricing.md/route.ts',
  'app/llms.txt/route.ts',
  'app/llms-full.txt/route.ts',
  'app/layout.tsx',
  'app/alternatives/page.tsx',
  'app/answers/page.tsx',
  'app/compare/page.tsx',
  'components/LandingPage.tsx',
  'components/HomeSeoOverview.tsx',
  'components/PricingPageClient.tsx',
  'components/SiteFooter.tsx',
  'lib/pricingFaqs.ts',
  'lib/blogs.ts',
  'lib/buyerGuides.ts',
  'lib/comparisons.ts',
] as const;

const LEGAL_SLUGS = [
  'accessibility',
  'cookies',
  'dmca',
  'dpa',
  'imprint',
  'privacy',
  'refund-policy',
  'security',
  'terms',
] as const;

describe('Milestone M3: Public Site Copy, Pricing Parity, 20-Column & Legal Audit (R6)', () => {
  it('aligns monthly ($15/$35) and yearly ($12/$28) pricing parity across metadata, landing, SEO overview, FAQs, and 5-Person Teams card', () => {
    // Metadata guardrails
    for (const [label, meta] of [
      ['layout', layoutMetadata],
      ['home', homeMetadata],
      ['pricing', pricingMetadata],
      ['builder', builderMetadata],
      ['compare', compareMetadata],
    ] as const) {
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `${label} title <= 60`).toBeLessThanOrEqual(60);
      expect(desc.length, `${label} desc <= 160`).toBeLessThanOrEqual(160);
    }

    expect(String(homeMetadata.description)).toContain('$15/mo Pro ($12/mo yearly)');
    expect(String(pricingMetadata.title)).toContain('$15/mo Pro ($12/mo Yr)');
    expect(String(pricingMetadata.description)).toContain('$15/mo Pro ($12/mo yr)');
    expect(String(pricingMetadata.description)).toContain('$35/mo Business ($28/mo yr)');
    expect(String(compareMetadata.description)).toContain('$15/mo Pro / $12/mo yr');

    expect(String(layoutMetadata.title)).toContain('0% Platform Fee');
    expect(readRepoFile('app/layout.tsx')).not.toMatch(/0% fees/i);

    const landingHtml = renderToStaticMarkup(React.createElement(LandingPage));
    expect(landingHtml).toContain('$15/mo');
    expect(landingHtml).toContain('($12/mo yr) Pro');
    expect(landingHtml).toContain('$35/mo');
    expect(landingHtml).toContain('($28/mo yr) Business');
    expect(landingHtml).toContain('20-Col CSV Export');

    const seoHtml = renderToStaticMarkup(React.createElement(HomeSeoOverview));
    expect(seoHtml).toContain('$35/mo ($28/mo yearly · 3 seats)');
    expect(HOME_FAQS[2].a).toContain('Pro ($15/month or $12/month yearly)');
    expect(HOME_FAQS[2].a).toContain('Business ($35/month or $28/month yearly)');

    expect(PRICING_FAQS[3].a).toContain('$35/month (or $336/year = $28/month, 20% off)');
    expect(PRICING_FAQS[3].a).toContain('$7/seat/month (or $60/seat/year = $5/seat/month)');

    const pricingHtml = renderToStaticMarkup(React.createElement(PricingPageClient));
    expect(pricingHtml).toContain('5-Person Teams');
    expect(pricingHtml).toContain('$456/yr');
    expect(pricingHtml).toContain('$28/mo (3 seats) + 2 × $5/mo extra seats (or $49/mo billed monthly)');
  });

  it('replaces all 15-column / 15-Col references with 20-column / 20-Col matching INVOICE_CSV_HEADERS', async () => {
    expect(INVOICE_CSV_HEADERS).toHaveLength(20);

    for (const rel of PUBLIC_FILES_FOR_20_COL) {
      const src = readRepoFile(rel);
      expect(src, `${rel} must not contain stale 15-column`).not.toMatch(
        /15[- ]col|15\s+(?:accounting|ledger|csv|spreadsheet)?\s*col/i
      );
    }

    const pricingMd = await getPricingMd().text();
    const llmsTxt = await getLlmsTxt().text();
    const llmsFullTxt = await getLlmsFullTxt().text();

    expect(pricingMd).toContain('20-column CSV Ledger');
    expect(llmsTxt).toContain('20-column CSV Invoice Ledger Export');
    expect(llmsFullTxt).toContain('20 accounting columns');
    expect(llmsFullTxt).toContain('Tax Exempt / Reverse Charge');
    expect(pricingMd).not.toMatch(/15[- ]col/i);
    expect(llmsTxt).not.toMatch(/15[- ]col/i);
    expect(llmsFullTxt).not.toMatch(/15[- ]col|15 accounting columns/i);

    expect(readRepoFile('lib/buyerGuides.ts')).toContain('All 20 ledger columns');
    expect(readRepoFile('lib/comparisons.ts')).toContain('20-column CSV spreadsheet');
  });

  it('preserves comparison accessedDate December 2026 while cleaning stale year-only labels', () => {
    for (const comp of COMPARISON_GUIDES) {
      for (const source of comp.sources ?? []) {
        expect(source.accessedDate).toBe('December 2026');
      }
    }
    const footerSrc = readRepoFile('components/SiteFooter.tsx');
    expect(footerSrc).not.toContain('Compare Alternatives (2026)');
  });

  it('preserves Draft template attorney-review notices and German §5 DDG Impressum warning across all 9 legal pages and updates privacy/dpa expense disclosures', () => {
    for (const slug of LEGAL_SLUGS) {
      const src = readRepoFile(`app/${slug}/page.tsx`);
      expect(src, `app/${slug}/page.tsx must retain Draft template notice`).toContain(
        'Draft template prepared for operational clarity'
      );
      expect(src, `app/${slug}/page.tsx must retain §5 DDG warning`).toContain('§5 DDG');
      expect(src, `app/${slug}/page.tsx must not claim attorney review was completed`).not.toMatch(
        /attorney[- ]reviewed|reviewed by counsel/i
      );
    }

    const imprintSrc = readRepoFile('app/imprint/page.tsx');
    expect(imprintSrc).toContain('2. German §5 DDG Impressum review notice');
    expect(imprintSrc).toContain('Action required before Germany-targeted marketing');

    const privacySrc = readRepoFile('app/privacy/page.tsx');
    const dpaSrc = readRepoFile('app/dpa/page.tsx');
    expect(privacySrc).toContain('1099-NEC');
    expect(privacySrc).toContain('tax-deductibility');
    expect(privacySrc).toContain('default_payment_instructions');
    expect(dpaSrc).toContain('1099-NEC');
    expect(dpaSrc).toContain('tax-deductibility');
    expect(dpaSrc).toContain('statement payment instructions');
  });
});
