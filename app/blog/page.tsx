import type { Metadata } from 'next';
import { BLOG_POSTS } from '../../lib/blogs';
import { BlogPageClient } from '../../components/BlogPageClient';
import { safeJsonLd } from '../../lib/safeJsonLd';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Invoicing Guides & Tax Rules (2026) | EgretBill',
  description:
    'Practical guides on freelance invoicing, Net 15 vs Net 30 terms, late fees, VAT/GST rules, client privacy, and 5-year tax record retention.',
  keywords: [
    'freelance invoicing guide',
    'invoice payment terms',
    'late fee statutory interest',
    'international vat invoicing',
    'tax record retention 5 year rule',
    'client side invoice security',
    'invoicing best practices 2026',
  ],
  openGraph: {
    title: 'Invoicing Guides & Freelance Billing Masterclass | EgretBill',
    description:
      'Learn how to create professional PDF invoices, calculate statutory late fees, navigate cross-border VAT, and enforce payment terms.',
    url: 'https://www.egretbill.com/blog',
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
    title: 'Invoicing Guides & Freelance Billing Masterclass',
    description:
      'Learn how to create professional PDF invoices, calculate statutory late fees, navigate cross-border VAT, and enforce payment terms.',
    images: ['https://www.egretbill.com/twitter-image'],
  },
  alternates: {
    canonical: 'https://www.egretbill.com/blog',
  },
};

export default function BlogPage() {
  const collectionJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Invoicing Guides & Freelance Billing Articles',
    url: 'https://www.egretbill.com/blog',
    description:
      'Comprehensive guides on freelance invoicing, payment terms, statutory late fees, tax retention, and client privacy.',
    publisher: {
      '@type': 'Organization',
      name: 'EgretBill',
      logo: {
        '@type': 'ImageObject',
        url: 'https://www.egretbill.com/favicon.png',
      },
    },
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: BLOG_POSTS.map((post, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        url: `https://www.egretbill.com/blog/${post.slug}`,
        name: post.title,
      })),
    },
  };

  const breadcrumbJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: 'https://www.egretbill.com',
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Blog & Invoicing Guides',
        item: 'https://www.egretbill.com/blog',
      },
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(collectionJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }}
      />
      <BlogPageClient />
    </>
  );
}
