import type { Metadata } from 'next';
import { PricingPageClient } from '../../components/PricingPageClient';
import { PRICING_FAQS } from '../../lib/pricingFaqs';
import { safeJsonLd } from '../../lib/safeJsonLd';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'EgretBill Pricing — $0 Free, $15/mo Pro ($12/mo Yr)',
  description:
    'Compare $0 Guest, $0 Free Cloud (10 clean PDFs/mo), $15/mo Pro ($12/mo yr), and $35/mo Business ($28/mo yr) with 0% fee on Payment Links & bank transfers.',
  keywords: [
    'free invoice generator pricing',
    'cheap invoice software for freelancers',
    'unlimited pdf invoice maker pricing',
    'team invoice software per seat pricing',
    'invoice generator without watermark free',
  ],
  openGraph: {
    title: 'EgretBill Pricing — $0 Free, $15/mo Pro, $35/mo Business (3 Seats)',
    description:
      'Compare Private Guest Mode ($0), Free Cloud Account ($0, 10 clean PDFs/mo), Pro ($15/mo or $12/mo yearly + Email & WhatsApp), and Business ($35/mo or $28/mo yearly, 3 seats).',
    url: 'https://www.egretbill.com/pricing',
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
    title: 'EgretBill Pricing — $0 Free, $15/mo Pro, $35/mo Business',
    description:
      'Transparent invoicing plans with 0% platform fee on Payment Links & bank transfers (no platform markup), 7-day free trial, and JSON export.',
    images: ['https://www.egretbill.com/twitter-image'],
  },
  alternates: {
    canonical: 'https://www.egretbill.com/pricing',
  },
};

export default function PricingPage() {
  const pricingFaqJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: PRICING_FAQS.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.a,
      },
    })),
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://www.egretbill.com' },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Pricing & Plans',
        item: 'https://www.egretbill.com/pricing',
      },
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(pricingFaqJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }}
      />
      <PricingPageClient />
    </>
  );
}
