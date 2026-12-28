import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft, ArrowRight, CheckCircle2, Info, Scale } from 'lucide-react';
import {
  COMPARISON_GUIDES,
  MARKET_ALTERNATIVES_TABLE,
  getComparisonGuideBySlug,
} from '../../../lib/comparisons';
import { SiteFooter } from '../../../components/SiteFooter';
import { safeJsonLd } from '../../../lib/safeJsonLd';

interface PageProps {
  params: Promise<{ slug: string }>;
}

export const revalidate = 300;

export async function generateStaticParams() {
  return COMPARISON_GUIDES.map((guide) => ({ slug: guide.slug }));
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const guide = getComparisonGuideBySlug(slug);
  if (!guide) {
    return { title: 'Comparison Not Found | EgretBill' };
  }

  return {
    title: guide.metaTitle,
    description: guide.metaDescription,
    keywords: [
      `${guide.competitorName.toLowerCase()} alternative`,
      `egretbill vs ${guide.competitorName.toLowerCase()}`,
      `${guide.competitorName.toLowerCase()} pricing 2026`,
      'free invoice generator',
      'no signup invoice maker',
    ],
    openGraph: {
      title: guide.metaTitle,
      description: guide.metaDescription,
      url: `https://www.egretbill.com/compare/${guide.slug}`,
      siteName: 'EgretBill',
      type: 'article',
      publishedTime: `${guide.lastUpdatedIso}T00:00:00.000Z`,
      modifiedTime: `${guide.lastUpdatedIso}T00:00:00.000Z`,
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
      title: guide.metaTitle,
      description: guide.metaDescription,
      images: ['https://www.egretbill.com/twitter-image'],
    },
    alternates: {
      canonical: `https://www.egretbill.com/compare/${guide.slug}`,
    },
  };
}

export default async function ComparisonDetailPage({ params }: PageProps) {
  const { slug } = await params;
  const guide = getComparisonGuideBySlug(slug);
  if (!guide) {
    notFound();
  }

  const otherGuides = COMPARISON_GUIDES.filter((g) => g.slug !== guide.slug);

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://www.egretbill.com' },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Alternatives (2026)',
        item: 'https://www.egretbill.com/alternatives',
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: `EgretBill vs ${guide.competitorName}`,
        item: `https://www.egretbill.com/compare/${guide.slug}`,
      },
    ],
  };

  const faqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: guide.faqs.map((f) => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: { '@type': 'Answer', text: f.answer },
    })),
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg-canvas)] text-slate-900">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(faqJsonLd) }}
      />

      <header className="bg-white/95 backdrop-blur-xs border-b border-slate-200 sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          <Link
            href="/alternatives"
            className="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-slate-800 hover:text-slate-950 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>All 2026 Comparisons</span>
          </Link>
          <div className="flex items-center gap-3 text-xs font-semibold">
            <Link href="/pricing" className="text-slate-600 hover:text-slate-950">
              Pricing
            </Link>
            <Link
              href="/builder"
              className="px-3.5 py-2 rounded-lg bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] transition-colors"
            >
              Open Invoice Builder
            </Link>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-12 space-y-12">
        {/* Hero with Direct 2-Sentence Answer */}
        <section className="space-y-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
            Prices current as of {guide.priceCheckedDate}
          </p>
          <h1 className="text-3xl sm:text-4xl font-extrabold text-slate-950 tracking-tight leading-tight">
            {guide.title}
          </h1>
          <p className="text-base text-slate-700 leading-relaxed max-w-3xl">{guide.directAnswer}</p>
          <div className="flex items-start gap-2.5 rounded-xl bg-slate-50 border border-slate-200 p-3.5 text-xs text-slate-600 max-w-3xl">
            <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <div className="space-y-1.5">
              <p>
                <strong>Disclosure:</strong> Written by the team at EgretBill (egretbill.com).{' '}
                {guide.competitorPricingSummary}
              </p>
              {guide.nonAffiliationNote && <p>{guide.nonAffiliationNote}</p>}
              {guide.sources && guide.sources.length > 0 && (
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <strong>Official pages:</strong>
                  {guide.sources.map((source) => (
                    <span key={source.url}>
                      <a
                        href={source.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline font-medium text-slate-700 hover:text-slate-950"
                      >
                        {source.label}
                      </a>
                    </span>
                  ))}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Side-by-Side Comparison Table First */}
        <section className="space-y-4">
          <h2 className="text-xl font-bold text-slate-950 tracking-tight">
            EgretBill vs {guide.competitorName}: Feature &amp; Price Table ({guide.priceCheckedDate})
          </h2>
          <div className="bg-white border border-slate-200 rounded-2xl overflow-x-auto shadow-2xs">
            <table className="w-full text-left border-collapse min-w-[600px] text-xs sm:text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                  <th className="py-3.5 px-4 sm:px-5 w-1/4">Criterion</th>
                  <th className="py-3.5 px-4 sm:px-5 bg-emerald-50/50 text-emerald-900">
                    EgretBill (egretbill.com)
                  </th>
                  <th className="py-3.5 px-4 sm:px-5">{guide.competitorName}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {guide.rows.map((row) => (
                  <tr key={row.criterion}>
                    <td className="py-3.5 px-4 sm:px-5 font-semibold text-slate-900 align-top">
                      {row.criterion}
                    </td>
                    <td className="py-3.5 px-4 sm:px-5 bg-emerald-50/20 text-slate-800 align-top">
                      {row.egretBill}
                    </td>
                    <td className="py-3.5 px-4 sm:px-5 text-slate-700 align-top">
                      {row.competitor}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Honest Fit Comparison */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-white border border-emerald-200 rounded-2xl p-6 space-y-3">
            <h2 className="text-lg font-bold text-slate-950">Choose EgretBill when…</h2>
            <ul className="space-y-2.5 text-sm text-slate-700">
              {guide.chooseEgretBillWhen.map((point) => (
                <li key={point} className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-1" />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-3">
            <h2 className="text-lg font-bold text-slate-950">
              Choose {guide.competitorName} instead when…
            </h2>
            <ul className="space-y-2.5 text-sm text-slate-700">
              {guide.chooseCompetitorWhen.map((point) => (
                <li key={point} className="flex items-start gap-2.5">
                  <Scale className="w-4 h-4 text-slate-500 shrink-0 mt-1" />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Honest Limits of EgretBill */}
        <section className="bg-slate-50 border border-slate-200 rounded-2xl p-6 space-y-3">
          <h2 className="text-base font-bold text-slate-950">
            Honest limits of EgretBill to know before switching
          </h2>
          <ul className="list-disc pl-5 space-y-1.5 text-sm text-slate-700">
            {guide.honestLimitsOfEgretBill.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
        </section>

        {/* CTA Banner */}
        <section className="bg-[#112A1F] text-white rounded-2xl p-6 sm:p-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold">Test EgretBill right now — no account needed</h2>
            <p className="text-xs sm:text-sm text-slate-300">
              Download up to 2 PDFs/day in Private Guest Mode, or create a $0 Free Account for 10
              watermark-free PDFs/month.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <Link
              href="/tools/payment-fee-calculator"
              className="px-4 py-2.5 rounded-lg border border-emerald-500/50 text-xs font-semibold text-emerald-200 hover:bg-emerald-950 transition-colors"
            >
              Calculate 0%-Fee Savings
            </Link>
            <Link
              href="/pricing"
              className="px-4 py-2.5 rounded-lg border border-slate-600 text-xs font-semibold text-white hover:bg-slate-800 transition-colors"
            >
              View Pricing
            </Link>
            <Link
              href="/builder"
              className="px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
            >
              <span>Start Invoicing Free</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        </section>

        {/* FAQs */}
        <section className="space-y-4">
          <h2 className="text-xl font-bold text-slate-950 tracking-tight">
            Frequently Asked Questions
          </h2>
          <div className="space-y-3">
            {guide.faqs.map((faq) => (
              <div
                key={faq.question}
                className="bg-white border border-slate-200 rounded-xl p-5 space-y-1.5"
              >
                <h3 className="text-sm font-bold text-slate-950">{faq.question}</h3>
                <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">{faq.answer}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Other Comparisons */}
        <section className="space-y-3 pt-4 border-t border-slate-200">
          <h2 className="text-sm font-bold text-slate-900">More 2026 Invoicing Comparisons</h2>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/alternatives"
              className="px-3.5 py-2 rounded-lg bg-white border border-slate-200 hover:border-emerald-300 text-xs font-semibold text-slate-800"
            >
              All {MARKET_ALTERNATIVES_TABLE.length} Alternatives Compared
            </Link>
            <Link
              href="/answers"
              className="px-3.5 py-2 rounded-lg bg-white border border-slate-200 hover:border-emerald-300 text-xs font-semibold text-slate-800"
            >
              Buyer Answers &amp; FAQs
            </Link>
            {otherGuides.map((other) => (
              <Link
                key={other.slug}
                href={`/compare/${other.slug}`}
                className="px-3.5 py-2 rounded-lg bg-white border border-slate-200 hover:border-emerald-300 text-xs font-semibold text-slate-800"
              >
                EgretBill vs {other.competitorName}
              </Link>
            ))}
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
