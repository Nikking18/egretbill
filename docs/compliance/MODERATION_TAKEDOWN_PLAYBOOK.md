# Moderation, Abuse & Takedown Playbook

> Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).

**Owner:** Nikhil Khanpara (Sole Proprietor, EgretBill — `egretbill.com`, India)  
**Intake Contact:** `support@egretbill.com`  
**Version:** v2.0 — December 28, 2026

## 1. Review Criteria (Prohibited Conduct)

Flagged accounts, hosted invoice links (`/i/[token]`), statement links (`/s/[token]`), uploaded logos, or outbound email reports are evaluated against our [DMCA & Acceptable Use Policy](/dmca):

- **Phishing / Fraud:** Fake bank/payment-provider demand notices, credential harvesting, advance-fee scams, or forged receipts.
- **Brand Impersonation:** Unauthorized PayPal, QuickBooks, FreshBooks, Xero, Wave, Square, Zoho, government, or bank branding/names on outbound invoices.
- **DMCA / Copyright / Trademark:** Complete notice meeting 17 U.S.C. §512(c)(3) statutory elements (signature, work ID, exact URL, contact info, good-faith statement, perjury declaration).
- **Malware / Quota Abuse / Scraping:** Malicious attachments, unsolicited bulk email, automated PDF quota bypass, or multi-account trial farming.

## 2. Target Triage SLAs

- Active phishing / malware / payment fraud: **Immediate hold (target <= 4–24 hours)**.
- Valid DMCA takedown notice: **24 hours initial review**, expeditious disablement of offending link/object.
- General AUP complaint or appeal: **1–2 business days**.

## 3. Enforcement Actions

1. **Preserve evidence first:** Record ticket ID, URL/token, `organizationId`, UTC timestamp, report copy, and relevant `audit_logs` / email delivery metadata.
2. **Proportional action:**
   - *First minor issue:* Warn owner + remove offending attachment/logo or disable share link.
   - *Confirmed phishing, fraud, malware, or repeat infringement:* Revoke hosted share tokens, suspend workspace/Clerk user, block outbound Resend sending for org, and notify Dodo Payments if fraudulent billing is involved.
3. **DMCA Counter-Notice workflow:**
   - Notify the affected user of removal and provide counter-notice instructions (`/dmca`).
   - Log any valid counter-notice and consult qualified counsel before restoring disputed content.
4. **Repeat-infringer tracking:** Maintain a minimal strike ledger (hashed/internal org ID, date, violation category, evidence ref, action taken). Three verified strikes (or one severe fraud/phishing strike) trigger permanent termination.

## 4. Appeals & Closure Log

Appeals submitted to `support@egretbill.com` are reviewed by the proprietor against preserved evidence within 3 business days. Record each decision (`ticketId`, `category`, `action`, `appealOutcome`, `reviewedAt`, `notes`) with no unnecessary PII or customer invoice bodies.
