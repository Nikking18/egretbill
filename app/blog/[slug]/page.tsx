import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BLOG_POSTS, getBlogPostBySlug } from '../../../lib/blogs';
import { BlogPostClient } from '../../../components/BlogPostClient';
import { safeJsonLd } from '../../../lib/safeJsonLd';

interface PageProps {
  params: Promise<{ slug: string }>;
}

export const revalidate = 300;

export async function generateStaticParams() {
  return BLOG_POSTS.map((post) => ({
    slug: post.slug,
  }));
}

function toIsoDate(raw: string): string {
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? '2026-12-01T00:00:00.000Z' : parsed.toISOString();
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const post = getBlogPostBySlug(slug);

  if (!post) {
    return {
      title: 'Article Not Found - EgretBill',
    };
  }

  const publishedDate = toIsoDate(post.date);
  const pageTitle = post.metaTitle ?? `${post.title} | EgretBill`;
  const pageDescription = post.metaDescription ?? post.summary;

  return {
    title: pageTitle,
    description: pageDescription,
    keywords: [
      post.category,
      'invoice guide',
      'freelance billing',
      'payment terms',
      'pdf invoice generator',
      'tax invoice best practices',
      post.title.toLowerCase(),
    ],
    authors: [{ name: 'EgretBill Editorial Team', url: 'https://www.egretbill.com' }],
    openGraph: {
      title: pageTitle,
      description: pageDescription,
      url: `https://www.egretbill.com/blog/${post.slug}`,
      siteName: 'EgretBill',
      type: 'article',
      publishedTime: publishedDate,
      modifiedTime: publishedDate,
      authors: ['EgretBill Editorial Team'],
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
      title: pageTitle,
      description: pageDescription,
      images: ['https://www.egretbill.com/twitter-image'],
    },
    alternates: {
      canonical: `https://www.egretbill.com/blog/${post.slug}`,
    },
  };
}

export default async function BlogPostPage({ params }: PageProps) {
  const { slug } = await params;
  const post = getBlogPostBySlug(slug);

  if (!post) {
    notFound();
  }

  const publishedDate = toIsoDate(post.date);

  const blogPostingJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: post.title,
    description: post.summary,
    image: 'https://www.egretbill.com/opengraph-image',
    datePublished: publishedDate,
    dateModified: publishedDate,
    inLanguage: 'en-US',
    articleSection: post.category,
    author: {
      '@type': 'Organization',
      name: 'EgretBill Editorial Team',
      url: 'https://www.egretbill.com',
    },
    publisher: {
      '@type': 'Organization',
      name: 'EgretBill',
      logo: {
        '@type': 'ImageObject',
        url: 'https://www.egretbill.com/favicon.png',
      },
    },
    'mainEntityOfPage': {
      '@type': 'WebPage',
      '@id': `https://www.egretbill.com/blog/${post.slug}`,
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
      {
        '@type': 'ListItem',
        position: 3,
        name: post.title,
        item: `https://www.egretbill.com/blog/${post.slug}`,
      },
    ],
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(blogPostingJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: safeJsonLd(breadcrumbJsonLd) }}
      />
      <BlogPostClient slug={slug} />
    </>
  );
}
