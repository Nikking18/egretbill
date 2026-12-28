import type { Metadata } from 'next';
import Link from 'next/link';
import { AlertTriangle, ArrowLeft, Mail } from 'lucide-react';
import { SiteFooter } from '../../components/SiteFooter';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'DMCA Takedown & Acceptable Use | EgretBill',
  description:
    'Copyright/IP policy, DMCA notice and counter-notice procedures, repeat-infringer rules, and acceptable use policy for egretbill.com.',
  alternates: { canonical: 'https://www.egretbill.com/dmca' },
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

export default function DmcaAupPage() {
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
            <Link href="/security" className="hover:text-slate-900 transition-colors">
              Security
            </Link>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10">
        <article className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-10 space-y-8 shadow-2xs">
          <header className="space-y-3 border-b border-slate-100 pb-6">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold">
              <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Copyright, IP &amp; Acceptable Use</span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl font-normal tracking-tight text-slate-900">
              DMCA Takedown &amp; Acceptable Use Policy
            </h1>
            <p className="text-xs font-mono text-slate-500">Version: {VERSION_LABEL}</p>
            <p className="text-sm text-slate-700 leading-relaxed">
              EgretBill (<strong>egretbill.com</strong>, operated by sole proprietor <strong>Nikhil Khanpara</strong>{' '}
              in India) respects intellectual property rights and strictly prohibits fraudulent or abusive invoicing.
            </p>
            <p className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
              {ATTORNEY_NOTICE}
            </p>
          </header>

          <Section title="1. Acceptable Use Policy (prohibited conduct)">
            <p>You may not use EgretBill to create, host, upload, or send content involving:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>Fraud, scams, or deceptive invoices:</strong> Fake payment requests, advance-fee fraud, or
                unauthorized charges.
              </li>
              <li>
                <strong>Phishing or brand impersonation:</strong> Pretending to be banks, government agencies, PayPal,
                QuickBooks, FreshBooks, Xero, Wave, Square, Zoho, or any third party you are not authorized to represent.
              </li>
              <li>
                <strong>Malware, spam &amp; abuse:</strong> Uploading malicious attachments, sending unsolicited bulk
                email, bypassing fair-use PDF/trial quotas, or automated scraping and denial-of-service attempts.
              </li>
              <li>
                <strong>Unlawful goods or IP infringement:</strong> Using copyrighted logos, trademarks, or materials
                without authorization.
              </li>
            </ul>
            <p>
              We may suspend or terminate offending accounts immediately and preserve relevant evidence where required
              by law or abuse investigations.
            </p>
          </Section>

          <Section title="2. Submitting a DMCA / copyright takedown notice">
            <p>
              If you believe content hosted on <strong>egretbill.com</strong> (such as a shared invoice link or uploaded
              logo) infringes your copyright, send a written notice to{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=DMCA%20Takedown%20Notice`}
                className="text-emerald-700 underline font-semibold"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              containing all statutory elements (17 U.S.C. §512(c)(3)):
            </p>
            <ol className="list-decimal pl-5 space-y-1.5">
              <li>A physical or electronic signature of the copyright owner or authorized agent.</li>
              <li>Identification of the copyrighted work claimed to have been infringed.</li>
              <li>
                Identification of the infringing material and exact URL (e.g., hosted link) sufficient for us to locate
                it.
              </li>
              <li>Your contact details (name, mailing address, telephone number, and email address).</li>
              <li>
                A good-faith statement that the disputed use is not authorized by the copyright owner, its agent, or the
                law.
              </li>
              <li>
                A statement that the information in the notice is accurate, and under penalty of perjury, that you are
                authorized to act on behalf of the copyright owner.
              </li>
            </ol>
          </Section>

          <Section title="3. Counter-notice &amp; repeat-infringer policy">
            <p>
              <strong>Counter-notice:</strong> If your content was removed by mistake or misidentification, send a
              written counter-notice to{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=DMCA%20Counter-Notice`}
                className="text-emerald-700 underline font-semibold"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              with your signature, identification of the removed material and its prior URL, a good-faith statement
              under penalty of perjury that removal resulted from mistake or misidentification, your name, address,
              telephone number, and consent to applicable jurisdiction.
            </p>
            <p>
              <strong>Repeat infringers:</strong> In appropriate circumstances, EgretBill terminates accounts found to
              be repeat infringers of copyright or trademark rights.
            </p>
          </Section>

          <Section title="4. Report abuse or IP issues">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  DMCA &amp; Abuse Contact
                </p>
                <p className="text-sm font-semibold text-slate-900">
                  Nikhil Khanpara (EgretBill) ·{' '}
                  <a href={`mailto:${SUPPORT_EMAIL}`} className="text-emerald-700 underline">
                    {SUPPORT_EMAIL}
                  </a>
                </p>
                <p className="text-xs text-slate-600">Priority phishing/fraud &amp; DMCA review target: 24 hours.</p>
              </div>
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=DMCA%20or%20Abuse%20Report`}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-semibold transition-colors shrink-0"
              >
                <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Send Notice</span>
              </a>
            </div>
            <p className="text-xs text-slate-500">
              Related policies:{' '}
              <Link href="/terms" className="text-slate-700 underline font-medium">Terms</Link>
              {' · '}
              <Link href="/privacy" className="text-slate-700 underline font-medium">Privacy</Link>
              {' · '}
              <Link href="/security" className="text-slate-700 underline font-medium">Security</Link>
              {' · '}
              <Link href="/imprint" className="text-slate-700 underline font-medium">Imprint</Link>.
            </p>
          </Section>
        </article>
      </main>

      <SiteFooter />
    </div>
  );
}
