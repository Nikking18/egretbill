import type { Metadata } from 'next';
import { VoltAppShell } from '../../components/VoltAppNav';
import { ExpensesClient } from '../../components/ExpensesClient';

export const metadata: Metadata = {
  title: 'Expenses & Receipts | EgretBill',
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
    },
  },
};

export default function ExpensesPage() {
  return (
    <VoltAppShell active="expenses" newInvoiceHref="/builder">
      <main id="main-content" className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <ExpensesClient />
      </main>
    </VoltAppShell>
  );
}
