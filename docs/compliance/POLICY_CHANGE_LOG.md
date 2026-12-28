# Policy Change Log & Proof of Acceptance

> Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).

**Operator:** Nikhil Khanpara (Sole Proprietor, EgretBill — `egretbill.com`, India)  
**Contact:** `support@egretbill.com`

## 1. Version History

| Version | Effective Date | Summary of Changes | Pages Affected | Notice Method |
| --- | --- | --- | --- | --- |
| **v1.0** | December 21–26, 2026 | Legacy initial policies following EgretBill rebrand (Terms, Privacy, Refund, Accessibility, DPA), Dodo Payments MoR, Google Consent Mode v2 banner, RFC 9116 `security.txt`. | `/terms`, `/privacy`, `/refund-policy`, `/accessibility`, `/dpa` | On-page last-updated date |
| **v2.0** | **December 28, 2026** | Full SaaS compliance update: sole proprietor **Nikhil Khanpara** (India) disclosure, governing law + mandatory local rights (GDPR/UK GDPR, CCPA/CPRA, LGPD, DPDP Act 2023), fixed `mailto` subject (`EgretBill%20Support`), ISR `revalidate = 300`, attorney-review notices, 4 new trust pages, clickwrap gates at `/sign-up` & paid checkout, CCPA "Your Privacy Choices" copy, and 5 internal SOPs. | `/terms`, `/privacy`, `/refund-policy`, `/accessibility`, `/dpa`, `/cookies`, `/security`, `/dmca`, `/imprint`, `/sign-up`, `/pricing`, `UpgradeModal`, `SiteFooter`, `ConsentBanner` | On-page `v2.0 — December 28, 2026`, footer links, clickwrap acceptance |

*Explicitly N/A (not created): Physical Shipping Policy, Multi-Vendor Marketplace Policy, Affiliate Disclosure Policy — EgretBill is a direct SaaS invoicing tool with zero physical goods, zero third-party vendor marketplace, and no active affiliate disclosure program.*

## 2. Proof-of-Acceptance Mapping

| Touchpoint | Storage / Audit Sink | Schema / Payload Fields |
| --- | --- | --- |
| **Account Sign-Up (`/sign-up`)** | Browser `localStorage` key `eb_terms_accepted_v2` | `{ version: "2026-12-28-v2", acceptedAt: "<ISO-8601 UTC>" }` (required checkbox gates Clerk `<SignUp />` / magic-link flow) |
| **Paid Checkout (`/pricing` & `UpgradeModal` -> `POST /api/billing/checkout`)** | Neon Postgres immutable `audit_logs` table (via `writeAuditLog`) | `action: "billing.terms_accepted"`, `entityType: "billing_checkout"`, `entityId: "<dodo checkout sessionId>"`, `actorUserId`, `actorRole`, `organizationId`, `ipHash` (daily rotating HMAC), `diffJson: { termsVersion, plan, interval, seats, acceptedAt }` |
| **Cookie / Privacy Choices (`ConsentBanner` / `/cookies`)** | Browser `localStorage` key `fi_cookie_consent` | `'granted'` or `'denied'` (Consent Mode v2 `ad_*` permanently denied) |

## 3. Attorney-Review Trigger Checklist

Before targeted marketing into regulated jurisdictions (especially **Germany** — §5 DDG Impressum, **EU/EEA** consumer withdrawal wording, **California** CPRA thresholds, or **India** DPDP Rules enforcement), review this change log and all draft templates with a qualified attorney and bump the version to `v2.1` or `v3.0`.
