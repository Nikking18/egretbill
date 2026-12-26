import Link from 'next/link';
import { FileText } from 'lucide-react';

export default function StatementNotFoundPage() {
  return (
    <main id="main-content" className="min-h-screen bg-studio-mat flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-4 shadow-sm">
        <div className="w-12 h-12 rounded-2xl bg-slate-100 border border-slate-200 flex items-center justify-center mx-auto">
          <FileText className="w-6 h-6 text-slate-500" aria-hidden="true" />
        </div>
        <h1 className="text-lg font-bold text-slate-900">Statement Link Not Found</h1>
        <p className="text-xs text-slate-600 leading-relaxed">
          This client statement link may be invalid or may have been revoked by the sender.
        </p>
        <Link
          href="/"
          className="inline-flex items-center justify-center px-5 py-2.5 bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-semibold rounded-xl transition-colors"
        >
          Visit FreeInvoice
        </Link>
      </div>
    </main>
  );
}
