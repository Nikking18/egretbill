import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { HOME_FAQS } from '../components/HomeSeoOverview';
import { LandingPage } from '../components/LandingPage';
import { safeJsonLd } from '../lib/safeJsonLd';

export const metadata: Metadata = {
  title: 'EgretBill — 0% Platform Fee Invoice & Billing Software',
  description:
    'Make crisp PDF invoices in 60s with 0% platform fee on Payment Links & bank transfers. 2/day free no signup, 10 clean/mo free, or $15/mo Pro ($12/mo yearly).',
  alternates: {
    canonical: 'https://www.egretbill.com',
  },
  openGraph: {
    title: 'EgretBill — 0% Platform Fee Invoice & Billing Software',
    description:
      'Create and download crisp PDF invoices in 60s with zero signup and 0% platform fee on Payment Links & bank transfers (no platform markup). $0 Free Account removes watermarks (10/mo); Pro ($15/mo, $12/mo yearly) unlocks unlimited PDFs, Email & WhatsApp.',
    url: 'https://www.egretbill.com',
    siteName: 'EgretBill',
    locale: 'en_US',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'EgretBill — 0% Platform Fee Invoice & Billing Software',
    description:
      'Build small-business PDF invoices in 60s with 0% platform fee on Payment Links & bank transfers. $0 Guest Mode, $0 Free Account (10 clean PDFs/mo), $15/mo Pro ($12/mo yr).',
  },
};

const WORKSPACE_QUERY_KEYS = [
  'tour',
  'edit',
  'tab',
  'email_verify',
  'invoice',
  'sp_source',
  'sp_client',
  'sp_desc',
  'sp_rate',
] as const;

interface HomePageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function HomePage({ searchParams }: HomePageProps) {
  const resolved = await searchParams;
  const hasWorkspaceParam = WORKSPACE_QUERY_KEYS.some((key) => {
    const val = resolved[key];
    if (Array.isArray(val)) return val.some((item) => item.trim().length > 0);
    return typeof val === 'string' && val.trim().length > 0;
  });

  if (hasWorkspaceParam) {
    const qs = new URLSearchParams();
    for (const [key, val] of Object.entries(resolved)) {
      if (Array.isArray(val)) {
        for (const item of val) {
          qs.append(key, item);
        }
      } else if (typeof val === 'string') {
        qs.set(key, val);
      }
    }
    const queryString = qs.toString();
    redirect(queryString ? `/builder?${queryString}` : '/builder');
  }

  const homeFaqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: HOME_FAQS.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.a,
      },
    })),
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(homeFaqJsonLd) }}
      />
      <LandingPage />
    </>
  );
}
