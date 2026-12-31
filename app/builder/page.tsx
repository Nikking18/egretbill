import type { Metadata } from 'next';
import { HomeWorkspaceClient } from '../../components/HomeWorkspaceClient';
import { HomeSeoOverview } from '../../components/HomeSeoOverview';

export const metadata: Metadata = {
  title: 'Free PDF Invoice Builder — No Signup, 0% Fees | EgretBill',
  description:
    'Create PDF invoices in 60s with zero signup. 2 PDFs/day free locally, 10 clean PDFs/mo free in cloud, and 0% EgretBill fee on Payment Links.',
  openGraph: {
    title: 'EgretBill Builder — Create & Download PDF Invoices | EgretBill',
    description:
      'Build and download small-business PDF invoices in 60s with zero signup. 18 ISO currencies, 5 templates, Email & WhatsApp, and 0% platform fee on Payment Links & bank transfers.',
    url: 'https://www.egretbill.com/builder',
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
    title: 'EgretBill Builder — Create & Download PDF Invoices | EgretBill',
    description:
      'Create and download crisp PDF invoices in 60s with no login required. 0% EgretBill platform fee on Payment Links & bank transfers (no platform markup).',
    images: ['https://www.egretbill.com/twitter-image'],
  },
  alternates: {
    canonical: 'https://www.egretbill.com/builder',
  },
};

const VALID_BUILDER_TABS = new Set(['builder', 'saved', 'clients', 'items', 'settings', 'backup']);

export default async function BuilderPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string }>;
}) {
  const sp = searchParams ? await searchParams : undefined;
  const rawTab = sp?.tab?.trim();
  const initialTab =
    rawTab && VALID_BUILDER_TABS.has(rawTab)
      ? (rawTab as 'builder' | 'saved' | 'clients' | 'items' | 'settings' | 'backup')
      : 'builder';
  return <HomeWorkspaceClient initialTab={initialTab} seoOverview={<HomeSeoOverview headingLevel="h2" />} />;
}
