# Content & Asset Clearance Register

> Draft template prepared for operational clarity — have a qualified attorney review before relying on it for regulated markets (including German §5 DDG Impressum before Germany-targeted marketing).

**Owner:** Nikhil Khanpara (Sole Proprietor, EgretBill — `egretbill.com`, India)  
**Version:** v2.0 — December 28, 2026

## 1. Typography & Bundled Fonts

All fonts are self-hosted via `next/font/google` build-time bundling or local `assets/fonts/` files (zero runtime requests to external Google Fonts CDN):

| Font Family | Source / Location | License | Commercial Use |
| --- | --- | --- | --- |
| **Bricolage Grotesque** | `next/font/google` (`app/layout.tsx`) | SIL Open Font License 1.1 (OFL) | Permitted |
| **Figtree** | `next/font/google` (`app/layout.tsx`) | SIL Open Font License 1.1 (OFL) | Permitted |
| **Instrument Serif** | `next/font/google` (`app/layout.tsx`) | SIL Open Font License 1.1 (OFL) | Permitted |
| **Martian Mono** | `next/font/google` (`app/layout.tsx`) | SIL Open Font License 1.1 (OFL) | Permitted |
| **Noto Sans** (Regular, Bold) | `assets/fonts/NotoSans-*.ttf` | SIL Open Font License 1.1 (OFL) | Permitted |
| **Noto Serif** (Regular, Bold) | `assets/fonts/NotoSerif-*.ttf` | SIL Open Font License 1.1 (OFL) | Permitted |

*Verify upstream license text periodically when upgrading font packages or adding new scripts.*

## 2. Icons & Brand Artwork

| Asset | Source / Location | License / Ownership | Clearance Notes |
| --- | --- | --- | --- |
| **UI Icons** | `lucide-react` (`^0.553.0`) | ISC License | Attribution-free commercial use allowed; keep license notice in dependencies. |
| **Split-Zero / Notched-Ledger Mark** | `components/BrandMark.tsx` (custom geometric SVG) | Original EgretBill artwork (Nikhil Khanpara) | Keep distinct from third-party fintech logos; review trademark availability before major paid brand campaigns. |
| **OpenGraph / Twitter Cards** | `app/opengraph-image.tsx`, `app/twitter-image.tsx` | Original programmatic JSX/CSS | Uses cleared fonts + Split-Zero mark only. |

## 3. Third-Party Trademarks & Competitor Mentions

- Competitor comparison pages (`/alternatives`, `/compare/*`) reference third-party names (PayPal, QuickBooks, FreshBooks, Xero, Wave, Square, Zoho, BILL, Invoice Simple, Invoice2go) strictly for factual nominative comparison with explicit non-affiliation disclaimers and dated HTTPS citations.
- Do **not** embed third-party brand logos without written permission.

## 4. AI-Assisted Code, Copy & Media Clearance Rules

1. **Human review before ship:** Verify AI-assisted legal, marketing, and product copy for factual truth (pricing, 0% fee qualifier, Dodo Payments MoR, no invented metrics/reviews/addresses).
2. **No copyrighted cloning:** Do not prompt image/video/UI generation to mimic specific copyrighted characters, competitor trademarks, or stock-watermarked photography.
3. **Real product screens for demos:** Prefer real `egretbill.com` captures over synthetic mock UIs.
4. **Dependency hygiene:** Check `package.json` licenses before introducing GPL/AGPL or non-commercial dependencies into the proprietary SaaS app.
