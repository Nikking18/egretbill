import type { Metadata } from 'next';
import { BookkeeperConsoleClient } from '../../components/BookkeeperConsoleClient';
import { SiteFooter } from '../../components/SiteFooter';
import { VoltAppNav } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'All Client Workspaces | EgretBill',
  description:
    'Cross-workspace overview for bookkeepers, accountants, and multi-entity owners tracking overdue balances, pending drafts, replies, and 2026 tax alerts.',
  robots: { index: false, follow: false },
};

export default function WorkspacesPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#F5F8F5] text-[#0D1912]">
      <VoltAppNav active="workspaces" newInvoiceHref="/builder" />
      <main
        id="main-content"
        className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8"
      >
        <BookkeeperConsoleClient />
      </main>
      <SiteFooter />
    </div>
  );
}
