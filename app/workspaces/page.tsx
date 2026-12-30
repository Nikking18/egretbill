import type { Metadata } from 'next';
import { BookkeeperConsoleClient } from '../../components/BookkeeperConsoleClient';
import { SiteFooter } from '../../components/SiteFooter';
import { VoltAppShell } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'All Client Workspaces | EgretBill',
  description:
    'Cross-workspace overview for bookkeepers, accountants, and multi-entity owners tracking overdue balances, pending drafts, replies, and 2026 tax alerts.',
  robots: { index: false, follow: false },
};

export default function WorkspacesPage() {
  return (
    <VoltAppShell
      active="workspaces"
      newInvoiceHref="/builder"
      workspaceCount={2}
      footer={<SiteFooter />}
    >
      <main
        id="main-content"
        className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8"
      >
        <BookkeeperConsoleClient />
      </main>
    </VoltAppShell>
  );
}
