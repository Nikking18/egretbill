import type { Metadata } from 'next';
import { SiteFooter } from '../../components/SiteFooter';
import { TaxPrepClient } from '../../components/TaxPrepClient';
import { VoltAppNav } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'Annual Tax Prep Center (US & Canada) | EgretBill',
  description:
    'Cash vs accrual tax totals, Q1–Q4 breakdowns, 2026 IRS $2,000 1099-NEC vendor-paid tracking, CRA $30,000 CAD single-quarter & rolling 4-quarter GST/HST cliff alerts, CPA PDF & ZIP exports.',
  robots: { index: false, follow: false },
};

export default function TaxPrepPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#F5F8F5] text-[#0D1912]">
      <VoltAppNav active="tax-prep" newInvoiceHref="/builder" />
      <main id="main-content" className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <TaxPrepClient />
      </main>
      <SiteFooter />
    </div>
  );
}
