import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PLAN_PRICING, BUSINESS_INCLUDED_SEATS } from '../billing/plans';
import { PRICING_FAQS } from '../pricingFaqs';
import { GET as getPricingMd } from '../../app/pricing.md/route';
import { GET as getLlmsTxt } from '../../app/llms.txt/route';
import { GET as getLlmsFullTxt } from '../../app/llms-full.txt/route';

const ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Release 0 — Value Leader Pricing & 3-Card /pricing Refresh', () => {
  it('defines exact Pro, Business, and extra seat pricing in PLAN_PRICING', () => {
    expect(BUSINESS_INCLUDED_SEATS).toBe(3);
    expect(PLAN_PRICING.pro).toEqual({
      monthlyCents: 1500,
      yearlyCents: 14400,
      includedSeats: 1,
    });
    expect(PLAN_PRICING.business).toEqual({
      monthlyCents: 3500,
      yearlyCents: 33600,
      includedSeats: 3,
      extraSeatMonthlyCents: 700,
      extraSeatYearlyCents: 6000,
    });

    // 5-person team yearly = $336 + 2 * $60 = $456/yr ($38/mo)
    const fiveSeatYearly =
      PLAN_PRICING.business.yearlyCents + 2 * (PLAN_PRICING.business.extraSeatYearlyCents ?? 0);
    expect(fiveSeatYearly).toBe(45600);
    expect(fiveSeatYearly / 12).toBe(3800);

    // EARLY25 (25% off) exact math
    expect(Math.round(PLAN_PRICING.pro.monthlyCents * 0.75)).toBe(1125);
    expect(Math.round(PLAN_PRICING.pro.yearlyCents * 0.75)).toBe(10800);
    expect(Math.round(PLAN_PRICING.business.monthlyCents * 0.75)).toBe(2625);
    expect(Math.round(PLAN_PRICING.business.yearlyCents * 0.75)).toBe(25200);
    expect(Math.round((PLAN_PRICING.business.extraSeatMonthlyCents ?? 0) * 0.75)).toBe(525);
    expect(Math.round((PLAN_PRICING.business.extraSeatYearlyCents ?? 0) * 0.75)).toBe(4500);
  });

  it('uses a 3-card pricing grid with a Guest Mode strip linking to /builder', () => {
    const src = readRepoFile('components/PricingPageClient.tsx');
    expect(src).toContain('lg:grid-cols-3');
    expect(src).toContain('max-w-5xl');
    expect(src).toContain('Use as Guest');
    expect(src).toContain('/builder');
    expect(src).toContain('Checking plan...');
    expect(src).toContain('Upgrade to Pro');
    expect(src).toContain('$456/yr');
    expect(src).toContain('Save $120+/yr');
    expect(src).toContain('Save $324–$732/yr');
  });

  it('keeps public pricing feeds, FAQs, and UI copy free of stale EgretBill prices', async () => {
    const pricingMd = await getPricingMd().text();
    const llmsTxt = await getLlmsTxt().text();
    const llmsFullTxt = await getLlmsFullTxt().text();
    const faqText = JSON.stringify(PRICING_FAQS);
    const homeSeo = readRepoFile('components/HomeSeoOverview.tsx');
    const arPanel = readRepoFile('components/ArDashboardPanel.tsx');

    const stalePatterns = [
      /\$19\.99(?!\s*USD)\b/,
      /\$96\/(?:yr|year)\b/i,
      /\$192\/(?:yr|year)\b/i,
      /\$4\.99\/seat/i,
      /\$10\/(?:mo|month)\b/i,
      /\$8\/(?:mo|month) billed yearly/i,
      /\$48\/(?:yr|year)/i,
      /\$7\.50\/(?:mo|month)/i,
    ];

    const targets: Array<[string, string]> = [
      ['app/pricing.md/route.ts', pricingMd],
      ['app/llms.txt/route.ts', llmsTxt],
      ['app/llms-full.txt/route.ts', llmsFullTxt],
      ['lib/pricingFaqs.ts', faqText],
      ['components/HomeSeoOverview.tsx', homeSeo],
      ['components/ArDashboardPanel.tsx', arPanel],
    ];

    for (const [label, body] of targets) {
      for (const re of stalePatterns) {
        expect(body, `${label} matched stale price ${re}`).not.toMatch(re);
      }
    }

    // Spot-check updated canonical figures
    expect(pricingMd).toContain('$15');
    expect(pricingMd).toContain('$144');
    expect(pricingMd).toContain('$35');
    expect(pricingMd).toContain('$336');
    expect(llmsTxt).toContain('$15');
    expect(llmsTxt).toContain('$35');
    expect(llmsFullTxt).toContain('$11.25');
    expect(llmsFullTxt).toContain('$26.25');
    expect(faqText).toContain('$35/month');
    expect(faqText).toContain('$336/year');
    expect(faqText).toContain('$7/seat/month');
    expect(faqText).toContain('$60/seat/year');
    expect(arPanel).toContain('$12/mo billed yearly');
  });

  it('contains zero Stripe mentions across pricing and public SEO surfaces', async () => {
    const publicBodies: Array<[string, string]> = [
      ['components/PricingPageClient.tsx', readRepoFile('components/PricingPageClient.tsx')],
      ['app/pricing.md/route.ts', await getPricingMd().text()],
      ['app/llms.txt/route.ts', await getLlmsTxt().text()],
      ['app/llms-full.txt/route.ts', await getLlmsFullTxt().text()],
      ['lib/pricingFaqs.ts', JSON.stringify(PRICING_FAQS)],
      ['components/HomeSeoOverview.tsx', readRepoFile('components/HomeSeoOverview.tsx')],
    ];

    for (const [label, body] of publicBodies) {
      expect(body, `${label} must not mention Stripe`).not.toMatch(/stripe/i);
    }
  });
});
