import type { Metadata } from 'next';
import { AutopilotClient } from '../../components/AutopilotClient';
import { SiteFooter } from '../../components/SiteFooter';
import { VoltAppShell } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'Autopilot | EgretBill',
  description:
    'Turn emails and job notes into invoice drafts, match bank payments, and pause reminders automatically when clients reply.',
  robots: { index: false, follow: false },
};

export default function AutopilotPage() {
  return (
    <VoltAppShell active="autopilot" newInvoiceHref="/builder" footer={<SiteFooter />}>
      <main
        id="main-content"
        className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8"
      >
        <AutopilotClient />
      </main>
    </VoltAppShell>
  );
}
