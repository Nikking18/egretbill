# EgretBill

> **0% platform-fee invoicing, accounts receivable pipeline, and 2026 US/Canada tax-prep SaaS** for freelancers, contractors, and small businesses. Start in your browser with zero signup in Private Guest Mode, or sync across devices with a cloud account.

[![Live Demo](https://img.shields.io/badge/Live_Demo-egretbill.com-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://www.egretbill.com)
[![Built with Next.js](https://img.shields.io/badge/Next.js_15-000000?style=for-the-badge&logo=next.js&logoColor=white)](https://nextjs.org/)
[![React 19](https://img.shields.io/badge/React_19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS_v4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)

---

## Live Application

- **Website:** [https://www.egretbill.com/](https://www.egretbill.com/)
- **Pricing:** [https://www.egretbill.com/pricing](https://www.egretbill.com/pricing)
- **Free PDF Tools:** [https://www.egretbill.com/tools](https://www.egretbill.com/tools)

---

## Features

### Invoicing & Guest Privacy
- **Private Guest Mode:** No sign-up required. Business profile, clients, and invoice history stay in your browser (IndexedDB), and guest PDFs are generated on the server without being stored in the cloud database.
- **Crisp Vector PDFs:** Server-side rendering with `@react-pdf/renderer` and bundled Noto fonts for selectable text and multi-currency symbols (₹ € £ ¥ supported).
- **5 PDF Templates:** Classic, Minimal, and Compact on all plans; Modern and Bold unlocked on Pro and Business.
- **Fair-Use Protection:** Guest mode allows 2 watermarked PDFs/day per network, enforced server-side with Upstash Redis rate limiting and Cloudflare Turnstile bot protection.
- **0% Platform Fee:** Paste your own PayPal, Wise, Square, or bank checkout URL in the Payment Link field — EgretBill never holds client funds (external processors or banks may charge their own fees).
- **Multi-Currency & Exports:** 18 ISO currencies, 1-click 15-column CSV ledger export, JSON backup & restore with automatic background backups, and optional beta browser-local XRechnung 3.0 / EN 16931 XML export.
- **Client Directory & Item Library:** Save recurring clients and standard line items for 1-click invoice auto-fill.

### Shipped Workflows & SaaS Platform
- **Autopilot Co-Pilot (`/autopilot`):** Forward-to-Invoice and Paste-to-Invoice drafts using Zero Data Retention AI (does not train on your invoices), 10-minute Cancel-Before-Send safety window, deterministic AR reply auto-pause, Weekly Cash Digest, and Trust Dial controls.
- **2026 US & Canada Tax Prep Center (`/tax-prep`):** Cash vs accrual breakdowns, Q1–Q4 summaries, 2026 IRS `$2,000` 1099-NEC vendor-paid tracking, CRA `$30,000 CAD` single-quarter and rolling 4-quarter GST/HST small-supplier cliff alerts, and 1-click CPA CSV/ZIP export packs.
- **Time Tracker (`/time`):** Track billable hours and turn logged work into invoices.
- **Expense & Receipt Log (`/expenses`):** Log expenses and receipts tied into Tax Prep reporting.
- **Client Hub & Hosted Links:** Share hosted client links with live viewed tracking, no-login Client Hub, direct email (Resend) with PDF attachments, and WhatsApp sharing.
- **E-Signed Estimates & AR Pipeline:** Estimates with client e-signatures, deposits, partial payments (including 1-tap Interac e-Transfer, Zelle, and Check logging), auto late fees, recurring schedules, credit notes, and workspace audit logs.
- **6 Free Browser PDF Tools (+ Fee Calculator):**
  - Construction & Contractor Invoice Generator (`/tools/invoice-generator-construction`)
  - Freelance Invoice Generator (`/tools/invoice-generator-freelancer`)
  - Consulting Invoice Generator (`/tools/invoice-generator-consultant`)
  - Auto Repair Invoice Generator (`/tools/invoice-generator-auto-repair`)
  - Free Payment Receipt Generator (`/tools/receipt-generator`)
  - Free Purchase Order Generator (`/tools/purchase-order-generator`)
  - Payment Fee Calculator (`/tools/payment-fee-calculator`)

---

## Plans & Pricing (USD)

See [egretbill.com/pricing](https://www.egretbill.com/pricing) for full terms and current billing details.

| Plan | Price | PDF Allowance | Watermark | Logo on Export | Highlights |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Guest** | `$0` (no account) | 2 / day per network | Yes | No | Local browser storage, 3 templates, CSV/JSON export |
| **Free Cloud** | `$0/mo` (no card) | 10 / month | No | Preview only | Cloud sync up to 25 invoices, 5 clients, 10 items; 3 templates |
| **Pro** | `$15/mo` or `$144/yr` (`$12/mo`) | Unlimited | No | Yes | All 5 templates, email/WhatsApp delivery, Client Hub, e-signed estimates, Autopilot Co-Pilot, 2026 Tax Prep, Time & Expenses; 7-day free trial |
| **Business** | `$35/mo` or `$336/yr` (`$28/mo`) | Unlimited | No | Yes | Includes 3 paid seats (`+$7/seat/mo` or `+$60/seat/yr`) + up to 5 free Accountant/Approver seats (6 roles), approval workflows & immutable audit logs; 7-day free trial |

---

## Tech Stack

- **Framework:** [Next.js 15](https://nextjs.org/) (App Router) & [React 19](https://react.dev/)
- **Language & Styling:** [TypeScript](https://www.typescriptlang.org/) & [Tailwind CSS v4](https://tailwindcss.com/)
- **Database & ORM:** PostgreSQL with [Drizzle ORM](https://orm.drizzle.team/)
- **Rate Limiting & Bot Protection:** [Upstash Redis](https://upstash.com/) & [Cloudflare Turnstile](https://www.cloudflare.com/products/turnstile/)
- **Storage & Email:** [Vercel Blob](https://vercel.com/storage/blob) & [Resend](https://resend.com/)
- **Billing (Merchant of Record):** [Dodo Payments](https://dodopayments.com/)
- **PDF Rendering:** [@react-pdf/renderer](https://react-pdf.org/) (server-side Node.js route)
- **Icons, Testing & Hosting:** [Lucide React](https://lucide.dev/), [Vitest](https://vitest.dev/), and [Vercel](https://vercel.com/)

---

## Getting Started (Local Development)

### Prerequisites
- **Node.js:** v18.0.0 or higher
- **npm** or **bun**

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/Nikking18/egretbill.git
   cd egretbill
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Configure environment variables (optional for local guest mode):**
   ```bash
   cp .env.example .env.local
   ```
   See `.env.example` for database, Redis, Turnstile, email, blob storage, and billing variables.

4. **Start the local development server:**
   ```bash
   npm run dev
   ```

5. **Open in Browser:**
   Navigate to [http://localhost:3000](http://localhost:3000).

### Checks

```bash
npm run typecheck   # TypeScript
npm run lint        # ESLint
npm test            # Vitest unit tests
npm run build       # Production build
```

---

## Project Structure

```text
egretbill/
├── app/
│   ├── api/                # PDF rendering, billing, auth, webhooks, v1 & cron routes
│   ├── autopilot/          # Autopilot Co-Pilot workspace
│   ├── builder/            # Invoice builder route
│   ├── compare/            # Competitor comparisons
│   ├── dashboard/          # Cloud dashboard
│   ├── expenses/           # Expense & receipt log
│   ├── pricing/            # Live pricing page (+ /pricing.md)
│   ├── tax-prep/           # 2026 US & Canada Tax Prep Center
│   ├── time/               # Time tracker
│   ├── tools/              # 6 free PDF generators + payment fee calculator
│   └── ...
├── assets/fonts/           # Bundled Noto TTF fonts embedded in PDFs
├── components/
│   ├── templates/          # Classic, Minimal, Compact, Modern, Bold templates
│   └── ...
├── drizzle/                # Drizzle SQL migrations
├── hooks/
│   └── useAutoBackupScheduler.ts
└── lib/
    ├── billing/            # Dodo Payments pricing, promo & retention logic
    ├── entitlements.ts     # Plan rules (single source of truth)
    ├── pdf/                # Server PDF document, fonts, watermark
    ├── server/             # IP fingerprint, quota, Turnstile, validation
    ├── taxYear.ts          # Tax-year bounds helpers
    ├── toolPresets.ts      # 6 free PDF tool presets
    └── __tests__/          # Vitest test suite
```

---

## Support & Feedback

- **Share Suggestions:** [Submit Feedback Form](https://docs.google.com/forms/d/e/1FAIpQLScUP7c8Av1NXwCB5oKcO51P0cdisGfSnpc8kVa6osjpa37jZQ/viewform?usp=header)

---

## Author

Created by **Nikhil Khanpara**

- **Website:** [egretbill.com](https://www.egretbill.com)
- **GitHub:** [@Nikking18](https://github.com/Nikking18)
- **LinkedIn:** [Nikhil Khanpara](https://www.linkedin.com/in/nikhilkhanpara/)
- **X (Twitter):** [@nikhilkhanpara](https://x.com/nikhilkhanpara)

---

## License

This project is open-source and available under the [MIT License](LICENSE).
