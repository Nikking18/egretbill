# Data Subject Access Request (DSAR) SOP

> Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).

**Owner:** Nikhil Khanpara (Sole Proprietor, EgretBill — `egretbill.com`, India)  
**Intake Contact:** `support@egretbill.com`  
**Version:** v2.0 — December 28, 2026

## 1. Statutory & Target SLA Timelines

| Jurisdiction / Law | Target Internal SLA | Statutory Maximum |
| --- | --- | --- |
| Acknowledgment of request | 24–48 hours | Prompt acknowledgment |
| EU/UK GDPR (Art. 15–22) & Swiss FADP | 7 business days | **30 calendar days** (extendable only with documented notice) |
| California CCPA/CPRA | 7 business days | **45 calendar days** (one 45-day extension if notified) |
| Brazil LGPD | 7 business days | 15 days (full declaration under Art. 19) |
| India DPDP Act 2023 / IT Act | 7 business days | Prompt / statutory timeline as notified under rules |

## 2. Intake & Identity Verification

1. Log the request date, requester email, claimed jurisdiction, request type (`access`, `rectification`, `export`, `erasure`, `restriction`, `objection`, `consent_withdrawal`), and workspace ID.
2. **Verify ownership before disclosing or deleting cloud data:**
   - Require the email to match the verified Clerk account email, OR send a confirmation reply to that verified email address.
   - Do **not** ask for unnecessary government IDs unless a high-risk dispute cannot be verified by account email ownership.
   - For Guest Mode users, clarify that EgretBill stores **zero** invoice drafts on its servers; guide them to `Clear Local Data` and `Backup & Restore -> Export JSON` inside `/builder`.

## 3. Request Execution Checklist

- **Access / Portability (Art. 15 / 20):** Export user profile, workspace memberships, clients, reusable items, invoices, line items, payments, credit notes, recurring schedules, attachments metadata, and `audit_logs` scoped to their `organizationId` as JSON/CSV.
- **Rectification (Art. 16):** Direct user to self-serve editor, or update account metadata verified via Clerk.
- **Erasure (Art. 17):**
  1. Confirm workspace owner role (if multi-user Business org, clarify impact on shared team members).
  2. Delete workspace rows in Neon Postgres (`clients`, `items`, `invoices`, `payments`, `credit_notes`, `recurring_schedules`, `invoice_attachments`, `organization` / `member`) and objects in Vercel Blob / Cloudflare R2.
  3. Delete user record in Clerk.
  4. Note exceptions clearly in reply: immutable append-only `audit_logs` (no FK / redacted diffs) and statutory tax/billing receipts held by Merchant of Record **Dodo Payments** (typically 7–10 years).
- **Objection / Consent Withdrawal (Art. 21):** Point user to **"Your Privacy Choices / Cookie preferences"** in footer (`/cookies`) and confirm no marketing/ad-sharing profiles are maintained.

## 4. Closure & Logging

1. Send written completion confirmation summarizing actions taken, data excluded by legal obligation, and supervisory-authority complaint rights (e.g., EU DPA, UK ICO, India Data Protection Board when active).
2. Store only the minimal completion record (`ticketId`, `receivedAt`, `verifiedAt`, `completedAt`, `requestType`, `status`) — do not archive exported customer payloads.
