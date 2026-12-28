import type { Metadata } from 'next';
import React from 'react';

export const metadata: Metadata = {
  title: 'Sign In | EgretBill',
  description:
    'Sign in to your EgretBill cloud workspace to access watermark-free PDF exports, synced invoices, saved clients, and Pro or Business team features.',
  alternates: { canonical: 'https://www.egretbill.com/login' },
  robots: { index: false, follow: true },
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
