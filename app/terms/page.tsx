import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, FileText, Mail } from 'lucide-react';
import { SiteFooter } from '../../components/SiteFooter';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Terms of Service | EgretBill',
  description:
    'Terms of Service for EgretBill (egretbill.com): Guest Mode, Free accounts, Pro & Business plans, team seats, governing law, and support.',
  alternates: { canonical: 'https://www.egretbill.com/terms' },
};

const VERSION_LABEL = 'v2.0 — December 28, 2026';
const SUPPORT_EMAIL = 'support@egretbill.com';
const ATTORNEY_NOTICE =
  'Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).';
const FEEDBACK_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLScUP7c8Av1NXwCB5oKcO51P0cdisGfSnpc8kVa6osjpa37jZQ/viewform?usp=header';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h2 className="text-base sm:text-lg font-bold text-slate-900">{title}</h2>
      <div className="space-y-2.5 text-sm text-slate-700 leading-relaxed">{children}</div>
    </section>
  );
}

export default function TermsOfServicePage() {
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
            <Link href="/refund-policy" className="hover:text-slate-900 transition-colors">
              Refund Policy
            </Link>
          </div>
        </div>
      </header>

      <main id="main-content" className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10">
        <article className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-10 space-y-8 shadow-2xs">
          <header className="space-y-3 border-b border-slate-100 pb-6">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-700 text-xs font-semibold">
              <FileText className="w-3.5 h-3.5" />
              <span>Legal Agreement</span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl font-normal tracking-tight text-slate-900">
              Terms of Service
            </h1>
            <p className="text-xs font-mono text-slate-500">Version: {VERSION_LABEL}</p>
            <p className="text-sm text-slate-700 leading-relaxed">
              Welcome to EgretBill (<strong>egretbill.com</strong>, &quot;Service&quot;, &quot;we&quot;,
              &quot;us&quot;), operated by sole proprietor <strong>Nikhil Khanpara</strong> in India. By accessing or
              using our website, PDF invoice generator, cloud workspace, hosted client links, or paid subscriptions,
              you agree to these Terms of Service.
            </p>
            <p className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
              {ATTORNEY_NOTICE}
            </p>
          </header>

          <Section title="0. Clickwrap acceptance at sign-up &amp; paid checkout">
            <p>
              Creating a cloud account at <Link href="/sign-up" className="text-emerald-700 underline font-medium">/sign-up</Link>{' '}
              or starting a paid subscription checkout requires checking an explicit agreement box confirming acceptance
              of these Terms (<strong>{VERSION_LABEL}</strong>), our{' '}
              <Link href="/privacy" className="text-emerald-700 underline font-medium">Privacy Policy</Link>,{' '}
              <Link href="/cookies" className="text-emerald-700 underline font-medium">Cookie Policy</Link>, and{' '}
              <Link href="/refund-policy" className="text-emerald-700 underline font-medium">Refund Policy</Link>.
              We record acceptance version metadata in browser storage (<code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">eb_terms_accepted_v2</code>)
              at sign-up and append an immutable <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">billing.terms_accepted</code>{' '}
              event in workspace <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">audit_logs</code> when submitted at checkout.
            </p>
          </Section>

          <Section title="1. Service tiers &amp; fair use">
            <p>
              <strong>Guest Mode (No Account):</strong> Guests may generate up to <strong>2 watermarked PDFs/day</strong>{' '}
              (per UTC day per network) across 3 free templates (Classic, Minimal, Compact), with drafts saved locally in
              their browser and portable JSON backup export. Attempting to circumvent fair-use limits through automated
              bots or scripts is prohibited.
            </p>
            <p>
              <strong>Free Account ($0):</strong> Registered Free accounts include up to{' '}
              <strong>10 clean (watermark-free) PDFs/month</strong> and cloud workspace storage up to{' '}
              <strong>25 invoices, 5 clients, and 10 reusable items</strong>, plus cross-device cloud sync and 3 free
              templates. Custom logos may be uploaded and previewed live in-app, while custom logo &amp; brand-color
              rendering on exported PDFs requires a Pro or Business subscription.
            </p>
            <p>
              <strong>Pro Subscription ($10/mo or $96/yr):</strong> Unlocks unlimited clean PDF exports, unlimited cloud
              invoices, clients, and reusable items, custom logo &amp; brand-color PDF exports, all 5 editorial templates
              (Classic, Minimal, Compact, Modern, Bold), hosted client invoice links with automatic Viewed tracking, and
              direct Email &amp; WhatsApp invoice delivery.
            </p>
            <p>
              <strong>
                Business Subscription ($19.99/mo or $192/yr incl. 3 seats + $4.99/mo or $48/yr per extra seat):
              </strong>{' '}
              Includes everything in Pro plus multi-user team workspaces with role-based permissions (Owner, Admin,
              Member, Viewer, Accountant, and Approver — up to 5 free Accountant &amp; Approver seats) and self-serve
              team seat management.
            </p>
          </Section>

          <Section title="2. Billing, renewals &amp; cancellations">
            <p>
              Paid plans are billed in advance on a monthly or annual basis via our Merchant of Record, Dodo Payments,
              which handles global payment processing and applicable sales tax, VAT, or GST. Business subscriptions
              include 3 team seats in the base price ($19.99/mo or $192/yr); extra seats ($4.99/mo or $48/yr per seat)
              are prorated automatically by Dodo Payments when added or removed mid-cycle.
            </p>
            <p>
              Subscriptions renew automatically unless canceled before the end of the current billing period via the
              Dodo Billing Portal in your workspace settings. When you cancel, you retain paid access until the end of
              your paid period, after which your workspace returns to the Free plan. We never delete your invoices,
              clients, or items upon downgrade.
            </p>
            <p>
              If a renewal payment fails, your workspace enters a 7-day grace period so you can update your payment method
              without losing access. See our{' '}
              <Link href="/refund-policy" className="text-emerald-700 underline font-medium">
                Trial, Cancellation &amp; Refund Policy
              </Link>{' '}
              for details on our 7-day free trial and cancellation terms.
            </p>
            <p>
              <strong>EU / German Digital Services (§356(5) BGB notice):</strong> Where you purchase a paid subscription
              as an EU/EEA or German consumer via Dodo Payments (Merchant of Record), digital service access begins
              immediately after checkout consent. Under applicable statutory rules (including §356(5) BGB where
              applicable), the statutory right of withdrawal may expire once full performance starts after your express
              acknowledgment; eligible first-time subscribers may still test paid plans for $0 during the 7-day free
              trial and cancel anytime before Day 7. <em>(Informational summary only, not legal advice.)</em>
            </p>
          </Section>

          <Section title="3. Your content, eligibility &amp; not tax/legal advice">
            <p>
              You must be at least <strong>18 years old</strong> (or the age of majority in your jurisdiction) and
              using the Service for lawful personal, freelance, or business invoicing purposes. You retain full
              ownership of all business details, client records, logos, and invoices you create using egretbill.com.
            </p>
            <p>
              <strong>Not Tax, Legal, or Accounting Advice:</strong> EgretBill provides invoicing software and
              formatting tools only. Nothing in the Service constitutes tax, legal, financial, or CPA advice. You are
              solely responsible for verifying your tax rates, GST/VAT/sales-tax IDs, invoice numbering rules, and
              record-keeping compliance in your jurisdiction.
            </p>
          </Section>

          <Section title="4. Acceptable use &amp; abuse / phishing reporting">
            <p>
              You agree not to use the Service to generate fraudulent or deceptive invoices, conduct phishing,
              impersonate PayPal, QuickBooks, banks, or any third-party brand, send unsolicited bulk email, upload
              malicious files, or disrupt the platform&apos;s infrastructure. We reserve the right to immediately suspend
              or terminate offending accounts. To report suspected phishing, trademark misuse, or copyright/DMCA
              issues, email{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Abuse%20or%20DMCA%20Report`}
                className="text-emerald-700 underline font-semibold"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              for priority review within 24 hours.
            </p>
          </Section>

          <Section title="5. Team workspaces">
            <p>
              Workspace Owners on the Business plan are responsible for managing team members, assigning appropriate
              roles (Owner, Admin, Member, Viewer, Accountant, and Approver — up to 5 free Accountant &amp; Approver
              seats), and maintaining paid seat counts. Removing a team member revokes their access immediately.
            </p>
          </Section>

          <Section title="6. Disclaimers &amp; limitation of liability">
            <p>
              The Service is provided &quot;as is&quot; and &quot;as available&quot; without warranties of any kind. We
              recommend keeping periodic JSON backups of critical records. To the maximum extent permitted by law, our
              aggregate liability for any claim arising out of or relating to the Service is limited to the fees you paid
              us in the 12 months preceding the claim.
            </p>
          </Section>

          <Section title="7. Operator, governing law &amp; contact">
            <p>
              <strong>Operator:</strong> The Service is operated by sole proprietor <strong>Nikhil Khanpara</strong>,
              trading as <strong>EgretBill (egretbill.com)</strong>, based in <strong>India</strong> (no placeholder
              entity, fake registration number, or virtual street address). Formal legal, operator, DPA, or Imprint
              inquiries are answered at{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Operator%20%2F%20Legal%20Inquiry`}
                className="text-emerald-700 underline font-semibold"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              within <strong>24–48 hours</strong>. See our{' '}
              <Link href="/imprint" className="text-emerald-700 underline font-medium">
                Imprint / Operator Details
              </Link>{' '}
              for full disclosures. We are an independent SaaS tool and are not affiliated with, endorsed by, or
              collecting credentials for PayPal, QuickBooks, FreshBooks, Xero, Wave, Square, Zoho, or WhatsApp.
            </p>
            <p>
              <strong>0% Platform Fee Scope:</strong> EgretBill charges a <strong>0% platform fee</strong> on direct
              bank transfers and your own Payment Links with zero custody of client funds. Subscription
              billing is processed exclusively by our Merchant of Record, <strong>Dodo Payments</strong>.
            </p>
            <p>
              <strong>Informal Resolution &amp; Governing Law:</strong> Before pursuing any formal legal claim, please
              email{' '}
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Terms%20%2F%20Dispute%20Inquiry`}
                className="text-emerald-700 underline font-semibold"
              >
                {SUPPORT_EMAIL}
              </a>{' '}
              so we can work together in good faith to resolve the matter within 30 days. These Terms and any dispute
              arising out of or relating to the Service are governed by the laws of <strong>India</strong>, excluding
              conflict-of-law rules, while preserving mandatory non-waivable consumer and data-protection rights in
              your jurisdiction (including EU/UK GDPR, CCPA/CPRA, Brazil LGPD, and the India Digital Personal Data
              Protection Act, 2023). Nothing in these Terms waives non-waivable statutory rights you hold under local
              law. See our{' '}
              <Link href="/privacy#data-processing" className="text-emerald-700 underline font-medium">
                Privacy Policy
              </Link>
              ,{' '}
              <Link href="/cookies" className="text-emerald-700 underline font-medium">
                Cookie Policy
              </Link>
              ,{' '}
              <Link href="/security" className="text-emerald-700 underline font-medium">
                Security Policy
              </Link>
              ,{' '}
              <Link href="/dmca" className="text-emerald-700 underline font-medium">
                DMCA &amp; Acceptable Use
              </Link>
              ,{' '}
              <Link href="/imprint" className="text-emerald-700 underline font-medium">
                Imprint
              </Link>
              , and printable{' '}
              <Link href="/dpa" className="text-emerald-700 underline font-medium">
                DPA &amp; Security Overview
              </Link>
              .
            </p>
            <p>
              <strong>Updates to Terms:</strong> We may update these Terms from time to time. Material changes will be
              reflected by the &quot;Last updated&quot; date at the top of this page and highlighted in-app where
              appropriate.
            </p>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Official Legal &amp; Support Contact
                </p>
                <p className="text-sm font-semibold text-slate-900">
                  EgretBill (egretbill.com) ·{' '}
                  <a
                    href={`mailto:${SUPPORT_EMAIL}`}
                    className="text-emerald-700 underline underline-offset-2 hover:text-emerald-900"
                  >
                    {SUPPORT_EMAIL}
                  </a>
                </p>
                <p className="text-xs text-slate-600">Typical response time: 1–2 business days</p>
              </div>
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=EgretBill%20Support`}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-semibold transition-colors shrink-0"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>Email Support</span>
              </a>
            </div>
            <p className="text-xs text-slate-500">
              Looking to share optional product ideas or feature requests? You can also submit suggestions via our
              optional{' '}
              <a
                href={FEEDBACK_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-slate-700 underline font-medium hover:text-slate-900"
              >
                Product Feedback Form
              </a>
              .
            </p>
          </Section>
        </article>
      </main>

      <SiteFooter />
    </div>
  );
}
