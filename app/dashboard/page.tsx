import type { Metadata } from 'next';
import { ArDashboardPanel } from '../../components/ArDashboardPanel';
import { SiteFooter } from '../../components/SiteFooter';
import { VoltAppShell } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'Overview | EgretBill',
  description: 'Track unpaid invoices, overdue balances, and recent payments across your workspace.',
  robots: { index: false, follow: false },
};

export default function DashboardPage() {
  return (
    <VoltAppShell active="dashboard" newInvoiceHref="/builder" footer={<SiteFooter />}>
      <main id="main-content" className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <ArDashboardPanel />
      </main>
    </VoltAppShell>
  );
}
