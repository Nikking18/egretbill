import type { Metadata } from 'next';
import React from 'react';

export const metadata: Metadata = {
  title: 'Create Free Account | EgretBill',
  description:
    'Create a free EgretBill account for 10 watermark-free PDFs every month, cloud sync across devices, and 1-click browser draft import.',
  alternates: { canonical: 'https://www.egretbill.com/sign-up' },
  robots: { index: false, follow: true },
};

export default function SignUpLayout({ children }: { children: React.ReactNode }) {
  return children;
}
