import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/',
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
import { generateMetadata as generateBlogMetadata } from '../../app/blog/[slug]/page';
import { generateMetadata as generateGuideMetadata } from '../../app/answers/[slug]/page';
import { generateMetadata as generateToolMetadata } from '../../app/tools/[slug]/page';
import { generateMetadata as generateCompareMetadata } from '../../app/compare/[slug]/page';
import { SiteFooter } from '../../components/SiteFooter';
import { ConsentBanner } from '../../components/ConsentBanner';
import { HomeSeoOverview } from '../../components/HomeSeoOverview';
import { LanguageProvider } from '../i18n/LanguageContext';
import { BLOG_POSTS } from '../blogs';
import { BUYER_GUIDES } from '../buyerGuides';
import { TOOL_PRESETS } from '../toolPresets';
import { COMPARISON_GUIDES } from '../comparisons';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('Milestone M4: Privacy, Legal, GDPR Footer Consent, SEO & Copy Truth', () => {
  it('renders a Cookie preferences button in SiteFooter that dispatches fi:open-cookie-consent and ConsentBanner handles reopening & geo hint safely', () => {
    const footerHtml = renderToStaticMarkup(
      React.createElement(LanguageProvider, null, React.createElement(SiteFooter))
    );
    expect(footerHtml).toContain('Cookie preferences');
    expect(footerHtml).toMatch(/<button[^>]*type="button"[^>]*>[\s\S]*Cookie preferences/);

    const footerSrc = readRepoFile('components/SiteFooter.tsx');
    expect(footerSrc).toContain("window.dispatchEvent(new Event('fi:open-cookie-consent'))");

    const consentSrc = readRepoFile('components/ConsentBanner.tsx');
    expect(consentSrc).toContain("'fi:open-cookie-consent'");
    expect(consentSrc).toContain('fi_geo_consent');
    expect(consentSrc).toContain("ad_storage: 'denied'");
    expect(consentSrc).toContain("ad_user_data: 'denied'");
    expect(consentSrc).toContain("ad_personalization: 'denied'");

    // SSR renders null cleanly without throwing when window/document are absent
    const bannerHtml = renderToStaticMarkup(React.createElement(ConsentBanner));
    expect(bannerHtml).toBe('');
  });

  it('removes root alternates.canonical from app/layout.tsx while keeping homepage canonical on app/page.tsx', () => {
    expect(layoutMetadata.alternates?.canonical).toBeUndefined();
    expect(homeMetadata.alternates?.canonical).toBe('https://www.freeinvoice.live');
  });

  it('keeps /privacy and /dpa legally accurate with zero Google Ads, zero stale modal links, full storage/role inventory, and zero Stripe', () => {
    const privacySrc = readRepoFile('app/privacy/page.tsx');
    const dpaSrc = readRepoFile('app/dpa/page.tsx');

    for (const [label, src] of [
      ['app/privacy/page.tsx', privacySrc],
      ['app/dpa/page.tsx', dpaSrc],
    ] as const) {
      expect(src, `${label} must not mention Google Ads`).not.toMatch(/Google Ads/i);
      expect(src, `${label} must not claim paid-search conversion attribution`).not.toContain(
        'paid-search conversion attribution'
      );
      expect(src, `${label} must not contain stale header/footer privacy link`).not.toContain(
        'header/footer privacy link'
      );
      expect(src, `${label} must not mention Stripe`).not.toMatch(/stripe/i);
      expect(src, `${label} must reference /builder Clear Local Data`).toContain('/builder');
      expect(src, `${label} must reference Clear Local Data`).toContain('Clear Local Data');
    }

    // /dpa storage, RBAC, and GA4 inventory checks
    expect(dpaSrc).toContain('invoice_attachments');
    expect(dpaSrc).toContain('estimateSignatureData');
    expect(dpaSrc).toContain('payments');
    expect(dpaSrc).toContain('credit_notes');
    expect(dpaSrc).toContain('recurring_schedules');
    expect(dpaSrc).toContain('audit_logs');
    expect(dpaSrc).toContain('Google Analytics 4');
    for (const role of ['owner', 'admin', 'member', 'viewer', 'accountant', 'approver']) {
      expect(dpaSrc, `/dpa must document RBAC role ${role}`).toContain(role);
    }
  });

  it('qualifies 0% fees on Payment Links / bank transfers while preserving concise SEO titles', () => {
    for (const [label, meta] of [
      ['home', homeMetadata],
      ['pricing', pricingMetadata],
      ['builder', builderMetadata],
    ] as const) {
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `${label} title: ${title}`).toBeLessThanOrEqual(60);
      expect(desc.length, `${label} desc: ${desc}`).toBeLessThanOrEqual(160);
      expect(desc, `${label} desc must qualify 0% fees`).toMatch(/Payment Link|bank transfer/i);
    }

    const seoHtml = renderToStaticMarkup(React.createElement(HomeSeoOverview));
    expect(seoHtml).toContain('Payment Links');
    expect(seoHtml).toContain('no platform markup');
  });

  it('keeps all blog, buyer guide, tool preset, and comparison metadata within <= 60 title and <= 160 description limits', async () => {
    for (const post of BLOG_POSTS) {
      const meta = await generateBlogMetadata({ params: Promise.resolve({ slug: post.slug }) });
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `blog ${post.slug} title: ${title}`).toBeLessThanOrEqual(60);
      expect(desc.length, `blog ${post.slug} desc: ${desc}`).toBeLessThanOrEqual(160);
    }

    for (const guide of BUYER_GUIDES) {
      const meta = await generateGuideMetadata({ params: Promise.resolve({ slug: guide.slug }) });
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `guide ${guide.slug} title: ${title}`).toBeLessThanOrEqual(60);
      expect(desc.length, `guide ${guide.slug} desc: ${desc}`).toBeLessThanOrEqual(160);
    }

    for (const preset of TOOL_PRESETS) {
      const meta = await generateToolMetadata({ params: Promise.resolve({ slug: preset.slug }) });
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `tool ${preset.slug} title: ${title}`).toBeLessThanOrEqual(60);
      expect(desc.length, `tool ${preset.slug} desc: ${desc}`).toBeLessThanOrEqual(160);
    }

    for (const comp of COMPARISON_GUIDES) {
      const meta = await generateCompareMetadata({ params: Promise.resolve({ slug: comp.slug }) });
      const title = String(meta.title ?? '');
      const desc = String(meta.description ?? '');
      expect(title.length, `compare ${comp.slug} title: ${title}`).toBeLessThanOrEqual(60);
      expect(desc.length, `compare ${comp.slug} desc: ${desc}`).toBeLessThanOrEqual(160);
    }
  });

  it('includes nonAffiliationNote and official HTTPS sources on all 10 comparison guides without forbidden copy', () => {
    expect(COMPARISON_GUIDES).toHaveLength(10);
    for (const comp of COMPARISON_GUIDES) {
      expect(comp.nonAffiliationNote, `${comp.slug} missing nonAffiliationNote`).toBeTruthy();
      expect(comp.nonAffiliationNote).toMatch(/not affiliated with/i);
      expect(comp.sources && comp.sources.length, `${comp.slug} missing sources`).toBeGreaterThanOrEqual(1);
      for (const source of comp.sources ?? []) {
        expect(source.label.length).toBeGreaterThan(3);
        expect(source.url).toMatch(/^https:\/\//);
        expect(source.accessedDate).toBe('December 2026');
      }
    }
  });
});
