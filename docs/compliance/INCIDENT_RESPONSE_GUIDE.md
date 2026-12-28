# Security Incident Response Guide

> Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).

**Owner:** Nikhil Khanpara (Sole Proprietor, EgretBill — `egretbill.com`, India)  
**Security Contact:** `support@egretbill.com` (`/.well-known/security.txt`)  
**Version:** v2.0 — December 28, 2026

## 1. Severity Triage Matrix

| Severity | Examples | Initial Response |
| --- | --- | --- |
| **SEV-1 Critical** | Confirmed cross-tenant data exposure, database/API key leak, active account takeover, RCE | Immediate containment (< 1 hour) |
| **SEV-2 High** | Webhook signature bypass, mass phishing via hosted links, sub-processor breach affecting EgretBill users | Same-day containment (< 4 hours) |
| **SEV-3 Medium** | Rate-limit bypass, non-sensitive config exposure, isolated unauthorized spam | Within 24 hours |
| **SEV-4 Low** | Minor hardening gap, theoretical bug without exploit path | Triage within 5 business days |

## 2. Containment & Key Rotation

1. **Isolate:** Disable affected endpoint/feature flag, revoke compromised user sessions in Clerk, suspend abusive workspaces, or place maintenance guard if active exfiltration is occurring.
2. **Rotate secrets immediately** if exposed or suspected exposed:
   - `DATABASE_URL` (Neon Postgres credentials)
   - Clerk secret & publishable/webhook keys
   - `DODO_PAYMENTS_API_KEY` and `DODO_PAYMENTS_WEBHOOK_KEY`
   - Resend API key & webhook signing secret
   - Upstash Redis tokens & HMAC salt/IP hash secrets
   - Vercel Blob / Cloudflare R2 access keys & Turnstile secret
3. **Redeploy** on Vercel and confirm old credentials fail closed.

## 3. Evidence Preservation

- Export relevant Vercel runtime/edge logs, Neon `audit_logs`, Clerk auth events, Upstash anomaly counters, and Dodo/Resend webhook IDs **before** retention expires.
- Record UTC timestamps, affected `organizationId`s (never paste raw secrets or PANs into incident notes), root cause, and remediation commit hash.

## 4. Statutory & User Notification Checklist

- **EU/UK GDPR (Art. 33 & 34):** If a personal data breach is likely to result in a risk to rights/freedoms, assess supervisory-authority notification within **72 hours** of awareness and notify affected Workspace Owners without undue delay.
- **India CERT-In Directions (2022):** Review mandatory cyber-incident reporting obligations (6-hour window for specified categories of incidents in India — verify applicability with qualified counsel!).
- **Sub-processors / MoR:** Notify Clerk, Neon, Vercel, Dodo Payments, or Resend security teams if the vector involves their platform.
- **Affected users:** Send plain-English notice stating what happened, what data was/was not affected (note: card numbers are never stored by EgretBill), actions already taken, and steps users should take (e.g., rotate share links or API settings).

## 5. Post-Incident Review

Within 7 days of closure, write a brief blameless note: root cause, detection gap, regression test added, and control hardened.
