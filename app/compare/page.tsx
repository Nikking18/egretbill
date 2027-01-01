import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight, Scale } from 'lucide-react';
import {
  COMPARISON_GUIDES,
  MARKET_ALTERNATIVES_TABLE,
  PRICES_VERIFIED_DATE,
} from '../../lib/comparisons';
import { MarketingHeader } from '../../components/MarketingHeader';
import { SiteFooter } from '../../components/SiteFooter';
import { safeJsonLd } from '../../lib/safeJsonLd';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'EgretBill vs Top 10 Invoicing Apps (2026 Comparison)',
  description:
    'Compare EgretBill (0% fees, $0 free, $15/mo Pro / $12/mo yr) vs Wave, QuickBooks, FreshBooks, Xero, Zoho, PayPal, Square, Invoice Simple, BILL & Invoice2go.',
  keywords: [
    'compare invoice generators 2026',
    'egretbill vs wave',
    'egretbill vs quickbooks',
    'egretbill vs freshbooks',
    'egretbill vs zoho invoice',
    'egretbill vs xero',
    'invoice software comparison',
  ],
  openGraph: {
    title: 'Compare EgretBill vs Top Invoicing Tools (2026) | EgretBill',
    description:
      'Honest side-by-side 2026 comparisons across pricing, watermarks, no-signup Guest Mode, transaction fees, and team seats.',
    url: 'https://www.egretbill.com/compare',
    siteName: 'EgretBill',
    type: 'website',
    images: [
      {
        url: 'https://www.egretbill.com/opengraph-image',
        width: 1200,
        height: 630,
        alt: 'EgretBill — Private No-Signup PDF Invoice Generator & Cloud Billing',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Compare EgretBill vs Top Invoicing Tools (2026) | EgretBill',
    description:
      'Side-by-side 2026 invoicing comparisons across Wave, QuickBooks, FreshBooks, Xero, Zoho, PayPal, Square, Invoice Simple, BILL, and Invoice2go.',
    images: ['https://www.egretbill.com/twitter-image'],
  },
  alternates: {
    canonical: 'https://www.egretbill.com/compare',
  },
};

export default function CompareIndexPage() {
  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://www.egretbill.com' },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Compare Invoicing Tools',
        item: 'https://www.egretbill.com/compare',
      },
    ],
  };

  const itemListJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: '2026 Head-to-Head Invoice Generator Comparisons',
    itemListElement: COMPARISON_GUIDES.map((guide, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: guide.title,
      url: `https://www.egretbill.com/compare/${guide.slug}`,
    })),
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F5F8F5] text-[#0D1912]">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(itemListJsonLd) }}
      />

      <MarketingHeader active="compare" />

      <main
        id="main-content"
        className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-12 space-y-10"
      >
        <section className="space-y-4 max-w-3xl">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.08em] text-[#1A6E35] inline-flex items-center gap-1.5">
            <Scale className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Head-to-Head Comparisons · Prices current as of {PRICES_VERIFIED_DATE}</span>
          </p>
          <h1 className="font-display text-3xl sm:text-5xl font-extrabold text-[#0D1912] tracking-[-0.035em] leading-[1.05]">
            Compare EgretBill vs Top Invoicing Tools (2026)
          </h1>
          <p className="text-base text-[#4A5D52] leading-relaxed">
            Compare pricing, invoice caps, payment fees, and team seats across{' '}
            <strong>EgretBill (egretbill.com)</strong> and {COMPARISON_GUIDES.length}{' '}
            invoicing platforms — including when a competitor is the better fit.
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Link
              href="/builder"
              className="inline-flex items-center gap-1.5 min-h-[44px] px-5 py-2.5 rounded-full bg-[#112A1F] hover:bg-[#1B3E2E] text-xs font-bold text-[#9FE870] transition-colors"
            >
              <span>Open EgretBill Builder</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
            <Link
              href="/alternatives"
              className="inline-flex items-center gap-1.5 min-h-[44px] px-4 py-2.5 rounded-xl bg-white border border-slate-300 hover:border-emerald-400 text-xs font-semibold text-slate-900 transition-colors"
            >
              <span>View Full {MARKET_ALTERNATIVES_TABLE.length}-Tool Matrix</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>
        </section>

        <section aria-label="Head-to-head comparison guides" className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {COMPARISON_GUIDES.map((guide) => (
            <Link
              key={guide.slug}
              href={`/compare/${guide.slug}`}
              className="group bg-white border border-slate-200 hover:border-emerald-300 rounded-2xl p-6 space-y-2.5 shadow-2xs hover:shadow-md transition-[border-color,box-shadow] flex flex-col justify-between"
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                    EgretBill vs {guide.competitorName}
                  </span>
                  <ArrowRight
                    className="w-4 h-4 text-slate-400 group-hover:text-emerald-700 transition-colors shrink-0"
                    aria-hidden="true"
                  />
                </div>
                <h2 className="text-base font-bold text-slate-950 group-hover:text-emerald-900">
                  {guide.title}
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed line-clamp-3">{guide.directAnswer}</p>
              </div>
              <p className="pt-2 border-t border-slate-100 text-[11px] text-slate-500">
                Prices current as of {guide.priceCheckedDate}
              </p>
            </Link>
          ))}
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
