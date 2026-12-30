import { NextResponse } from 'next/server';

export const revalidate = 300;

export function GET() {
  const markdown = `# Pricing — EgretBill (www.egretbill.com)

> Last verified: December 28, 2026 · Currency: USD · Platform fee charged by EgretBill: 0%

EgretBill is an English-first online PDF invoice generator and lean cloud billing SaaS for small businesses, contractors, and freelancers across the US, Canada, UK, Australia, New Zealand, and Ireland.

## Entity Authority & Trust Summary
- Brand / Entity: EgretBill (sole proprietorship operated by Nikhil Khanpara, India)
- Canonical URL: https://www.egretbill.com
- Platform Fee: 0% platform fee on direct bank transfers and your own Payment Links (EgretBill never holds client funds; external payment processors or banks may charge their own fees)
- Currencies Supported: 18 ISO currencies (USD, EUR, GBP, CAD, AUD, JPY, INR, CNY, CHF, SGD, BRL, MXN, ZAR, NZD, AED, SEK, DKK, NOK)
- Installable App: Web App + Installable Desktop & Mobile PWA (https://www.egretbill.com)
- Support & Legal Email: support@egretbill.com
- Trust & Legal URLs: https://www.egretbill.com/privacy, https://www.egretbill.com/terms, https://www.egretbill.com/cookies, https://www.egretbill.com/security, https://www.egretbill.com/dmca, https://www.egretbill.com/imprint, https://www.egretbill.com/dpa, https://www.egretbill.com/refund-policy, https://www.egretbill.com/accessibility, https://www.egretbill.com/.well-known/security.txt

## Private Guest Mode
- Price: $0 forever (no account or signup required)
- PDF Downloads: 2 PDF downloads per day per network (includes subtle egretbill.com footer watermark)
- Storage: Local browser storage only (drafts never stored in cloud DB)
- Templates: 3 (Classic, Minimal, Compact)
- Currencies: 18 ISO currencies (USD, CAD, GBP, AUD, NZD, EUR, INR, JPY, CNY, CHF, SGD, BRL, MXN, ZAR, AED, SEK, DKK, NOK)
- Exports: 1-click 15-column CSV Ledger & full JSON backup
- Platform payment fees: 0% (paste your PayPal, Wise, Square, or bank checkout link in the Payment Link field — EgretBill never holds your funds)

## Free Cloud Account
- Price: $0/month (no credit card required)
- PDF Downloads: 10 watermark-free PDFs per month
- Cloud Limits: Up to 25 saved invoices, 5 clients, 10 reusable items
- Branding: Live logo preview in editor
- Templates: 3 (Classic, Minimal, Compact)
- Exports: 1-click CSV Ledger & JSON backup
- Platform payment fees: 0%

## Pro
- Price: $15/month billed monthly | $144/year billed annually ($12/month — save 20%)
- Early Adopter Promo (optional code EARLY25): $11.25/month | $108/year ($9/month)
- Free Trial: 7-day free trial for eligible first-time subscribers (card verified upfront, $0 charged before Day 7)
- PDF Downloads: Unlimited watermark-free PDFs
- Cloud Limits: Unlimited invoices, clients, and reusable items
- Branding: Custom business logo and brand accent color on exported PDFs
- Templates: All 5 (Classic, Minimal, Compact, Modern, Bold)
- Delivery & Automation: Direct Email with PDF attachment, WhatsApp sharing, Hosted Client Links with live Viewed tracking, No-Login Client Hub, optional auto late fees & estimate agreements, estimates & client e-signatures, deposits, partial payments (including 1-tap Interac e-Transfer, Zelle & Check), auto-emailed PDF receipts, automated reminders, recurring invoices, file attachments, credit notes, and payable client statements
- Autopilot & 2026 Tax Prep: Co-Pilot default Forward/Paste-to-Invoice drafts (Zero Data Retention AI — never trains on your invoices), 10-minute Cancel-Before-Send safety leash, deterministic AR reply auto-pause, Weekly Cash Digest, Simple Expense & Receipt Log (bundled into Tax Prep ZIP), optional Time Tracker → 1-click invoice, 2026 US IRS $2,000 1099-NEC & Canada CRA $30,000 CAD GST/HST cliff tracking, 1-click CPA ZIP & CSV packs, and Installable Desktop/Mobile PWA
- Platform payment fees: 0%

## Business
- Price: $35/month billed monthly | $336/year billed annually ($28/month — save 20%)
- Early Adopter Promo (optional code EARLY25): $26.25/month | $252/year ($21/month)
- Included Paid Seats: 3 paid team seats
- Extra Paid Seats: +$7/seat/month | +$60/seat/year ($5/seat/month), automatically prorated
- Free Collaboration Seats: Up to 5 free Accountant and Approver seats
- Roles (6 total): Owner, Admin, Member, Viewer, Accountant, Approver
- Governance: Multi-step invoice approval workflow, immutable workspace audit logs, soft-void protections, Autopilot Co-Pilot & Trust Dial controls, and 2026 Tax Prep packs
- Free Trial: 7-day free trial for eligible first-time subscribers
- Platform payment fees: 0%

## Billing, Taxes & Cancellation
- Merchant of Record: Dodo Payments (handles global VAT, GST, and sales tax receipts automatically; accepts cards, Apple Pay, Google Pay, PayPal, and UPI)
- Downgrade & Data Portability: EgretBill never deletes user records upon cancellation; all invoices remain viewable and exportable via 1-click CSV and JSON forever
- Support: support@egretbill.com
- Human-readable Pricing Page: https://www.egretbill.com/pricing
`;

  return new NextResponse(markdown, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=60',
    },
  });
}
