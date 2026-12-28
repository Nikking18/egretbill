import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Building2, Mail } from 'lucide-react';
import { SiteFooter } from '../../components/SiteFooter';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Imprint & Operator Details | EgretBill',
  description:
    'Operator details for EgretBill (egretbill.com): sole proprietor Nikhil Khanpara (India), Merchant of Record Dodo Payments, and legal contact.',
  alternates: { canonical: 'https://www.egretbill.com/imprint' },
};

const VERSION_LABEL = 'v2.0 — December 28, 2026';
const SUPPORT_EMAIL = 'support@egretbill.com';
const ATTORNEY_NOTICE =
  'Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h2 className="text-base sm:text-lg font-bold text-slate-900">{title}</h2>
      <div className="space-y-2.5 text-sm text-slate-700 leading-relaxed">{children}</div>
    </section>
  );
}

export default function ImprintPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg-canvas)] text-slate-900">
      <header className="bg-white/95 backdrop-blur-xs border-b border-slate-200 sticky top-0 z-20">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <Link
            href="/"
            className="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-slate-800 hover:text-slate-950 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Invoice Generator</span>
          </Link>
          <div className="flex items-center gap-3 text-xs font-semibold text-slate-600">
            <Link href="/terms" className="hover:text-slate-900 transition-colors">
              Terms
            </Link>
            <Link href="/privacy" className="hover:text-slate-900 transition-colors">
              Privacy
            </Link>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10">
        <article className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-10 space-y-8 shadow-2xs">
          <header className="space-y-3 border-b border-slate-100 pb-6">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-700 text-xs font-semibold">
              <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Operator Details / Imprint</span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl font-normal tracking-tight text-slate-900">
              Imprint &amp; Operator Details
            </h1>
            <p className="text-xs font-mono text-slate-500">Version: {VERSION_LABEL}</p>
            <p className="text-sm text-slate-700 leading-relaxed">
              Transparent operator information for <strong>EgretBill (egretbill.com)</strong>. We publish accurate
              ownership details with no fake street address or invented corporate registration number.
            </p>
            <p className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
              {ATTORNEY_NOTICE}
            </p>
          </header>

          <Section title="1. Service Operator">
            <dl className="grid grid-cols-1 sm:grid-cols-3 gap-y-3 gap-x-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-sm">
              <dt className="font-semibold text-slate-900">Service Name</dt>
              <dd className="sm:col-span-2 text-slate-700">EgretBill (https://www.egretbill.com)</dd>

              <dt className="font-semibold text-slate-900">Legal Form</dt>
              <dd className="sm:col-span-2 text-slate-700">Sole proprietorship</dd>

              <dt className="font-semibold text-slate-900">Proprietor</dt>
              <dd className="sm:col-span-2 text-slate-700">Nikhil Khanpara</dd>

              <dt className="font-semibold text-slate-900">Country</dt>
              <dd className="sm:col-span-2 text-slate-700">India</dd>

              <dt className="font-semibold text-slate-900">Contact Email</dt>
              <dd className="sm:col-span-2">
                <a href={`mailto:${SUPPORT_EMAIL}`} className="text-emerald-700 underline font-semibold">
                  {SUPPORT_EMAIL}
                </a>
                <span className="block text-xs text-slate-500">
                  Support, legal, privacy/DSAR, DMCA, and security inquiries (target response: 1–2 business days)
                </span>
              </dd>

              <dt className="font-semibold text-slate-900">Merchant of Record</dt>
              <dd className="sm:col-span-2 text-slate-700">
                <strong>Dodo Payments</strong> (handles card processing, global VAT/GST/sales-tax, invoicing, and
                subscription billing). Direct client invoice transfers &amp; Payment Links carry a 0% EgretBill
                platform fee with zero custody of client funds.
              </dd>
            </dl>
          </Section>

          <Section title="2. German §5 DDG Impressum review notice">
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 space-y-1.5">
              <p className="font-semibold">Action required before Germany-targeted marketing</p>
              <p className="text-xs leading-relaxed">
                This page is not a full German §5 DDG (Digitale-Dienste-Gesetz) Impressum, because it intentionally
                omits a residential postal address and telephone number. Before running paid or targeted marketing aimed
                at Germany, consult a qualified attorney regarding mandatory statutory Impressum disclosures (such as a
                summonable postal address, direct rapid-contact channel, and applicable tax/VAT identifiers).
              </p>
            </div>
          </Section>

          <Section title="3. Legal links &amp; direct contact">
            <p>
              Formal legal notices or requests for verified operator particulars are handled directly via{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Operator%20%2F%20Imprint%20Inquiry`}
                className="text-emerald-700 underline font-semibold inline-flex items-center gap-1"
              >
                <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{SUPPORT_EMAIL}</span>
              </a>
              .
            </p>
            <p className="text-xs text-slate-500">
              Related policies:{' '}
              <Link href="/terms" className="text-slate-700 underline font-medium">Terms</Link>
              {' · '}
              <Link href="/privacy" className="text-slate-700 underline font-medium">Privacy</Link>
              {' · '}
              <Link href="/cookies" className="text-slate-700 underline font-medium">Cookies</Link>
              {' · '}
              <Link href="/refund-policy" className="text-slate-700 underline font-medium">Refund Policy</Link>
              {' · '}
              <Link href="/security" className="text-slate-700 underline font-medium">Security</Link>
              {' · '}
              <Link href="/dmca" className="text-slate-700 underline font-medium">DMCA &amp; AUP</Link>
              {' · '}
              <Link href="/dpa" className="text-slate-700 underline font-medium">DPA</Link>
              {' · '}
              <Link href="/accessibility" className="text-slate-700 underline font-medium">Accessibility</Link>.
            </p>
          </Section>
        </article>
      </main>

      <SiteFooter />
    </div>
  );
}
