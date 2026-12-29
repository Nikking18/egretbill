import type { Metadata } from 'next';
import { AutopilotClient } from '../../components/AutopilotClient';
import { SiteFooter } from '../../components/SiteFooter';
import { VoltAppNav } from '../../components/VoltAppNav';

export const metadata: Metadata = {
  title: 'Autopilot Control Center | EgretBill',
  description:
    'Progressive Trust Dial, Forward/Paste-to-Invoice drafts, 10-minute Cancel-Before-Send queue, AR Inbox auto-pause, Weekly Cash Digest, and Agent Actions ledger.',
  robots: { index: false, follow: false },
};

export default function AutopilotPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#F5F8F5] text-[#0D1912]">
      <VoltAppNav active="autopilot" newInvoiceHref="/builder" />
      <main
        id="main-content"
        className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8"
      >
        <AutopilotClient />
      </main>
      <SiteFooter />
    </div>
  );
}
