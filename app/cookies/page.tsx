import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Cookie, Mail } from 'lucide-react';
import { SiteFooter } from '../../components/SiteFooter';
import { CookiePreferencesButton } from '../../components/ConsentBanner';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Cookie Policy | EgretBill',
  description:
    'Essential browser storage vs optional GA4 analytics (Consent Mode v2) on egretbill.com, plus Your Privacy Choices controls.',
  alternates: { canonical: 'https://www.egretbill.com/cookies' },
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

const STORAGE_ROWS = [
  {
    name: 'Clerk session & __client_uat',
    category: 'Strictly Necessary',
    storage: 'Cookie (HttpOnly, Secure, SameSite=Lax)',
    purpose: 'Maintains signed-out guest marker or authenticated cloud session on clerk.egretbill.com.',
    duration: 'Session / until sign-out',
  },
  {
    name: 'fig_* (local drafts, backups & promo)',
    category: 'Strictly Necessary / Functional',
    storage: 'LocalStorage, IndexedDB & first-party cookie',
    purpose:
      'Stores Guest Mode invoices, clients, items, backup config (fig_fallback_*, fig_auto_backup_*, fig_autobackup_db), and optional promo codes (fig_promo_code, fig_promo_source, fig_promo_code_v1).',
    duration: 'Until cleared (promo cookie: 30 days)',
  },
  {
    name: 'eb_tour_state_v2',
    category: 'Strictly Necessary / Functional',
    storage: 'LocalStorage',
    purpose: 'Remembers whether you dismissed or completed the optional product tour.',
    duration: 'Until browser storage is cleared',
  },
  {
    name: 'eb_terms_accepted_v2',
    category: 'Strictly Necessary / Compliance',
    storage: 'LocalStorage',
    purpose: 'Records your Terms/Privacy/Cookie/Refund clickwrap version and timestamp at sign-up or checkout.',
    duration: 'Until browser storage is cleared',
  },
  {
    name: 'fi_cookie_consent & fi_geo_consent',
    category: 'Strictly Necessary / Compliance',
    storage: 'LocalStorage & Cookie',
    purpose: 'Remembers your Accept/Decline analytics preference and EEA/UK/CH consent-banner geo check.',
    duration: 'Until updated or cleared',
  },
  {
    name: '_ga / _ga_* (Google Analytics 4)',
    category: 'Optional Analytics (Consent Mode v2)',
    storage: 'First-party Cookie',
    purpose:
      'Aggregate traffic and funnel measurement only (never invoice contents, client names, or line items). ad_storage, ad_user_data, and ad_personalization remain permanently denied.',
    duration: 'Opt-in only in EEA/UK/CH; up to 24 months',
  },
] as const;

export default function CookiePolicyPage() {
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
            <Link href="/privacy" className="hover:text-slate-900 transition-colors">
              Privacy Policy
            </Link>
            <Link href="/terms" className="hover:text-slate-900 transition-colors">
              Terms
            </Link>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10">
        <article className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-10 space-y-8 shadow-2xs">
          <header className="space-y-3 border-b border-slate-100 pb-6">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">
              <Cookie className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Cookies &amp; Local Storage</span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl font-normal tracking-tight text-slate-900">
              Cookie Policy
            </h1>
            <p className="text-xs font-mono text-slate-500">Version: {VERSION_LABEL}</p>
            <p className="text-sm text-slate-700 leading-relaxed">
              This Cookie Policy explains what cookies, LocalStorage keys, and IndexedDB databases EgretBill (
              <strong>egretbill.com</strong>, operated by sole proprietor <strong>Nikhil Khanpara</strong> in India)
              uses, separating strictly necessary storage from optional aggregate analytics.
            </p>
            <p className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
              {ATTORNEY_NOTICE}
            </p>
          </header>

          <Section title="1. Manage Your Privacy Choices">
            <p>
              We do <strong>not</strong> run advertising cookies or sell/share personal information for cross-context
              behavioral advertising (CCPA/CPRA). In the EEA, United Kingdom, and Switzerland, optional GA4 analytics
              cookies stay denied via Google Consent Mode v2 until you opt in. Change your choice anytime below:
            </p>
            <div className="pt-1 flex flex-wrap items-center gap-3">
              <CookiePreferencesButton
                label="Open Cookie Preferences / Your Privacy Choices"
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#112A1F] hover:bg-[#1B3E2E] px-4 py-2.5 text-xs font-semibold text-[#9FE870] transition-colors cursor-pointer"
              />
              <span className="text-xs text-slate-500">
                Or use &quot;Clear Local Data&quot; in <Link href="/builder" className="text-emerald-700 underline">/builder</Link> to wipe Guest Mode drafts.
              </span>
            </div>
          </Section>

          <Section title="2. Essential storage vs optional analytics table">
            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-700">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Key / Cookie</th>
                    <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Category</th>
                    <th className="py-2.5 px-3 font-semibold">Storage &amp; Purpose</th>
                    <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Duration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700 align-top">
                  {STORAGE_ROWS.map((row) => (
                    <tr key={row.name}>
                      <td className="py-2.5 px-3 font-mono text-[11px] font-semibold text-slate-900">
                        {row.name}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap font-medium text-slate-800">
                        {row.category}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="block font-medium text-slate-900">{row.storage}</span>
                        <span>{row.purpose}</span>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">{row.duration}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <Section title="3. Google Consent Mode v2 (advertising permanently denied)">
            <p>
              All advertising consent signals (<code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">ad_storage</code>,{' '}
              <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">ad_user_data</code>, and{' '}
              <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">ad_personalization</code>) are
              permanently set to <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">denied</code>.
              While <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">analytics_storage</code>{' '}
              is denied, no <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">_ga</code> cookie
              is set, though <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">gtag.js</code> may
              send cookieless, non-identifying consent-state pings.
            </p>
          </Section>

          <Section title="4. Contact &amp; related policies">
            <p>
              Questions about browser storage or privacy rights? Email{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Cookie%20Policy%20Inquiry`}
                className="text-emerald-700 underline font-semibold inline-flex items-center gap-1"
              >
                <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{SUPPORT_EMAIL}</span>
              </a>
              . Related:{' '}
              <Link href="/privacy" className="text-emerald-700 underline font-medium">Privacy Policy</Link>
              {' · '}
              <Link href="/dpa" className="text-emerald-700 underline font-medium">DPA</Link>
              {' · '}
              <Link href="/security" className="text-emerald-700 underline font-medium">Security</Link>
              {' · '}
              <Link href="/imprint" className="text-emerald-700 underline font-medium">Imprint</Link>.
            </p>
          </Section>
        </article>
      </main>

      <SiteFooter />
    </div>
  );
}
