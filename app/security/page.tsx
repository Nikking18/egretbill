import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft, Lock, Mail, ShieldCheck } from 'lucide-react';
import { SiteFooter } from '../../components/SiteFooter';

export const revalidate = 300;

export const metadata: Metadata = {
  title: 'Security Policy & Trust | EgretBill',
  description:
    'EgretBill security architecture: TLS 1.2+/HSTS preload, tenant isolation, 6-role RBAC, immutable audit logs, Dodo MoR PCI offloading, and RFC 9116 disclosure.',
  alternates: { canonical: 'https://www.egretbill.com/security' },
};

const VERSION_LABEL = 'v2.1 — December 31, 2026';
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

export default function SecurityPolicyPage() {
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
            <Link href="/dpa" className="hover:text-slate-900 transition-colors">
              DPA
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
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold">
              <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Security &amp; Trust</span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl font-normal tracking-tight text-slate-900">
              Security Policy &amp; Trust Overview
            </h1>
            <p className="text-xs font-mono text-slate-500">Version: {VERSION_LABEL}</p>
            <p className="text-sm text-slate-700 leading-relaxed">
              EgretBill (<strong>egretbill.com</strong>, operated by sole proprietor <strong>Nikhil Khanpara</strong>{' '}
              in India) is engineered for minimal data exposure, strict tenant isolation, and zero custody of your
              clients&apos; funds.
            </p>
            <p className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
              {ATTORNEY_NOTICE}
            </p>
          </header>

          <Section title="1. Transport, browser headers &amp; edge protection">
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>TLS 1.2+ &amp; HSTS Preload:</strong> Encrypted HTTPS everywhere with{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">
                  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
                </code>
                .
              </li>
              <li>
                <strong>Strict Content-Security-Policy (CSP):</strong> Clickjacking protection via{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">X-Frame-Options: DENY</code>{' '}
                and <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">frame-ancestors &apos;none&apos;</code>,
                plus <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">X-Content-Type-Options: nosniff</code>.
              </li>
              <li>
                <strong>Bot &amp; abuse defense:</strong> Cloudflare Turnstile protects anonymous guest PDF exports
                and sign-in flows; Upstash Redis enforces rate limits using daily-rotating keyed HMAC-SHA256 IP hashes.
              </li>
            </ul>
          </Section>

          <Section title="2. Tenant isolation, RBAC &amp; immutable audit logs">
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>Neon Postgres tenant isolation:</strong> Every workspace query and mutation is scoped by{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">organizationId</code>.
              </li>
              <li>
                <strong>6-role RBAC:</strong> Business workspaces enforce least-privilege access across{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">owner</code>,{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">admin</code>,{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">member</code>,{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">viewer</code>,{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">accountant</code>, and{' '}
                <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">approver</code>.
              </li>
              <li>
                <strong>Immutable <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded-xs">audit_logs</code>:</strong>{' '}
                Security-sensitive actions (including role changes, approvals, and checkout terms acceptance) write
                append-only rows with automatic sensitive-key redaction (secrets, tokens, signatures, PANs, account numbers).
              </li>
              <li>
                <strong>Sanitized uploads:</strong> Business logos are re-encoded server-side to strip EXIF metadata,
                and magic-byte-validated expense receipts (5 MB cap) and invoice attachments are stored privately with
                workspace-scoped access.
              </li>
            </ul>
          </Section>

          <Section title="3. Payments, zero custody &amp; email authentication">
            <ul className="list-disc pl-5 space-y-1.5">
              <li>
                <strong>PCI-offloaded Merchant of Record:</strong> Subscription card processing, VAT/GST/sales-tax
                collection, and billing receipts are handled by <strong>Dodo Payments</strong>. Card numbers never
                touch EgretBill servers.
              </li>
              <li>
                <strong>0% platform fee, zero custody:</strong> Direct bank transfers and Payment Links you paste onto
                invoices flow straight between you and your client — EgretBill never holds, routes, or takes a
                percentage of client invoice funds.
              </li>
              <li>
                <strong>Transactional email hygiene:</strong> Outbound invoice and invite emails send through Resend
                with domain-level <strong>SPF, DKIM, and DMARC</strong> authentication records.
              </li>
              <li>
                <strong>Verified webhooks:</strong> Billing, email, and Upstash QStash Autopilot worker webhooks verify
                cryptographic signatures with replay protection and idempotency tracking.
              </li>
            </ul>
          </Section>

          <Section title="4. Coordinated vulnerability disclosure">
            <p>
              Security researchers can review our RFC 9116 disclosure file at{' '}
              <a
                href="/.well-known/security.txt"
                className="font-mono text-xs text-emerald-700 font-semibold underline underline-offset-2"
              >
                /.well-known/security.txt
              </a>
              . Report suspected vulnerabilities confidentially — without accessing other users&apos; data or
              disrupting service — to:
            </p>
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-emerald-900 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Security Reporting Desk</span>
                </p>
                <p className="text-sm font-semibold text-slate-900">
                  <a
                    href={`mailto:${SUPPORT_EMAIL}?subject=Security%20Vulnerability%20Report`}
                    className="text-emerald-800 underline underline-offset-2"
                  >
                    {SUPPORT_EMAIL}
                  </a>
                </p>
                <p className="text-xs text-slate-600">Target acknowledgment within 24–48 hours (en, de).</p>
              </div>
              <a
                href={`mailto:${SUPPORT_EMAIL}?subject=Security%20Vulnerability%20Report`}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#047857] hover:bg-[#065F46] text-white text-xs font-semibold transition-colors shrink-0"
              >
                <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Report Security Issue</span>
              </a>
            </div>
            <p className="text-xs text-slate-500">
              Related policies:{' '}
              <Link href="/dpa" className="text-slate-700 underline font-medium">DPA &amp; Sub-processors</Link>
              {' · '}
              <Link href="/privacy" className="text-slate-700 underline font-medium">Privacy Policy</Link>
              {' · '}
              <Link href="/cookies" className="text-slate-700 underline font-medium">Cookie Policy</Link>
              {' · '}
              <Link href="/dmca" className="text-slate-700 underline font-medium">DMCA &amp; AUP</Link>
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
