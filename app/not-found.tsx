import Link from 'next/link';
import { ArrowLeft, FileText } from 'lucide-react';
import { BrandMark } from '../components/BrandMark';

export default function NotFoundPage() {
  return (
    <main
      id="main-content"
      className="min-h-screen bg-[#F5F8F5] text-[#0D1912] flex items-center justify-center p-6"
    >
      <div className="max-w-md w-full bg-white border border-[#D4DFD7] rounded-2xl p-8 text-center space-y-5 shadow-sm">
        <div className="flex items-center justify-center gap-2.5">
          <BrandMark variant="light" size={30} />
          <span className="font-display text-lg font-extrabold tracking-[-0.02em] text-[#112A1F]">
            EgretBill
          </span>
        </div>

        <div className="space-y-2">
          <p className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-[#1A6E35]">
            404 · Page Not Found
          </p>
          <h1 className="font-display text-2xl font-extrabold tracking-[-0.03em] text-[#0D1912]">
            We couldn&apos;t find that page
          </h1>
          <p className="text-xs sm:text-sm text-[#4A5D52] leading-relaxed">
            The link may have moved, expired, or been mistyped. Head back home or open the invoice builder to get started.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 pt-1">
          <Link
            href="/"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-full border border-[#D4DFD7] bg-white hover:bg-[#EFF5F0] text-[#0D1912] text-xs font-semibold transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to Home</span>
          </Link>
          <Link
            href="/builder"
            className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-full bg-[#112A1F] hover:bg-[#1B3E2E] text-[#9FE870] text-xs font-bold transition-colors"
          >
            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Open Invoice Builder</span>
          </Link>
        </div>
      </div>
    </main>
  );
}
