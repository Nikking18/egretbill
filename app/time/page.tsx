import type { Metadata } from 'next';
import { VoltAppShell } from '../../components/VoltAppNav';
import { TimeTrackerClient } from '../../components/TimeTrackerClient';

export const metadata: Metadata = {
  title: 'Time Tracker | EgretBill',
  robots: {
    index: false,
    follow: false,
    googleBot: {
      index: false,
      follow: false,
    },
  },
};

export default function TimeTrackerPage() {
  return (
    <VoltAppShell active="time" newInvoiceHref="/builder">
      <main id="main-content" className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <TimeTrackerClient />
      </main>
    </VoltAppShell>
  );
}
