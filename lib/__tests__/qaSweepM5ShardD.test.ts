import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as ADMIN_WORKSPACES_GET } from '../../app/api/admin/workspaces/route';
import { POST as SAVE_OFFER_POST } from '../../app/api/billing/save-offer/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { getAuth } from '../auth';
import { DodoBillingProvider, setBillingProviderForTests } from '../billing/dodo';
import type { BillingProvider, NormalizedSubscriptionSnapshot } from '../billing/provider';
import { processBillingEvent } from '../billing/sync';
import { SUPER_ADMIN_EMAIL } from '../server/admin';
import * as schema from '../server/db/schema';
import { withOrgScope } from '../server/db/orgScope';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('M5 Shard D QA Sweep Regression Tests (V16–V20)', () => {
  let handle: TestDbHandle;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    handle = await createTestDb();
  });

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setBillingProviderForTests(null);
  });

  afterAll(async () => {
    setBillingProviderForTests(null);
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    await handle.close();
  });

  describe('D-V16: Trial conversion & Save Offer eligibility parity', () => {
    it('clears trialEndsAt when payment_succeeded transitions a trialing org to active', async () => {
      const ws = await seedWorkspace(handle.db, {
        email: 'trial-convert@example.com',
        plan: 'pro',
      });
      const now = new Date('2026-12-20T12:00:00.000Z');
      const futureTrialEnd = new Date('2026-12-27T12:00:00.000Z');

      await handle.db
        .update(schema.organization)
        .set({
          subscriptionStatus: 'trialing',
          trialEndsAt: futureTrialEnd,
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingCustomerId: 'cus_trial_conv_1',
          billingSubscriptionId: 'sub_trial_conv_1',
        })
        .where(eq(schema.organization.id, ws.organization.id));

      const res = await processBillingEvent(
        {
          id: 'evt_trial_convert_paid_1',
          provider: 'dodo',
          type: 'payment.succeeded',
          kind: 'payment_succeeded',
          organizationId: ws.organization.id,
          customerId: 'cus_trial_conv_1',
          subscriptionId: 'sub_trial_conv_1',
        },
        now
      );

      expect(res).toEqual({
        processed: true,
        duplicate: false,
        organizationId: ws.organization.id,
      });

      const [updated] = await handle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ws.organization.id));

      expect(updated.subscriptionStatus).toBe('active');
      expect(updated.gracePeriodEndsAt).toBeNull();
      expect(updated.trialEndsAt).toBeNull();
    });

    it('preserves trialing state and trialEndsAt on $0 trial-setup Dodo payment.succeeded, and converts to active on 1500-cent charge', async () => {
      const prevKey = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
      const rawSecretBytes = Buffer.from('test-dodo-trial-payment-secret!!');
      process.env.DODO_PAYMENTS_WEBHOOK_KEY = `whsec_${rawSecretBytes.toString('base64')}`;

      try {
        const ws = await seedWorkspace(handle.db, {
          email: 'dodo-zero-trial@example.com',
          plan: 'pro',
        });
        const now = new Date();
        const futureTrialEnd = new Date(now.getTime() + 7 * 86_400_000);

        await handle.db
          .update(schema.organization)
          .set({
            subscriptionStatus: 'trialing',
            trialEndsAt: futureTrialEnd,
            billingProvider: 'dodo',
            billingInterval: 'month',
            billingCustomerId: 'cus_zero_trial_1',
            billingSubscriptionId: 'sub_zero_trial_1',
          })
          .where(eq(schema.organization.id, ws.organization.id));

        const appliedDiscounts: Array<{ subscriptionId: string; discountCode: string }> = [];
        setBillingProviderForTests({
          providerName: 'dodo',
          isConfigured: () => true,
          createCheckoutSession: async () => ({ url: 'https://checkout.example', sessionId: 'cks_1' }),
          createPortalSession: async () => ({ url: 'https://portal.example' }),
          updateSubscriptionSeats: async ({ totalSeats }) => ({
            seatsPurchased: totalSeats,
            seatItemId: null,
          }),
          cancelSubscriptionAtPeriodEnd: async () => {
            throw new Error('not called');
          },
          applySubscriptionDiscount: async (input) => {
            appliedDiscounts.push(input);
          },
          retrieveCheckoutSession: async () => null,
          verifyAndParseWebhook: async () => {
            throw new Error('not called');
          },
        });

        vi.spyOn(sessionMod, 'requireOrgContext').mockImplementation(async () => {
          const [curOrg] = await handle.db
            .select()
            .from(schema.organization)
            .where(eq(schema.organization.id, ws.organization.id));
          return {
            user: {
              id: ws.user.id,
              email: ws.user.email,
              emailVerified: true,
              name: ws.user.name,
              image: null,
              trialClaimedAt: null,
            },
            sessionId: 'sess_zero_trial_1',
            organization: curOrg,
            role: 'owner',
            effectivePlan: 'pro',
            trial: { active: false, expired: false, daysRemaining: 0, endsAt: null },
            scoped: withOrgScope(ws.organization.id, handle.db),
          };
        });

        const dodoProvider = new DodoBillingProvider();
        const signAndParse = async (msgId: string, totalAmount: number, tsOffsetMs: number) => {
          const eventTs = new Date(now.getTime() + tsOffsetMs).toISOString();
          const payload = JSON.stringify({
            business_id: 'bus_123',
            timestamp: eventTs,
            type: 'payment.succeeded',
            data: {
              payment_id: `pay_${msgId}`,
              subscription_id: 'sub_zero_trial_1',
              status: 'succeeded',
              currency: 'USD',
              total_amount: totalAmount,
              settlement_amount: totalAmount,
              settlement_currency: 'USD',
              created_at: eventTs,
              customer: {
                customer_id: 'cus_zero_trial_1',
                email: ws.user.email,
                name: ws.user.name,
              },
              metadata: { organizationId: ws.organization.id },
            },
          });
          const tsSec = String(Math.floor(Date.now() / 1000));
          const sig = createHmac('sha256', rawSecretBytes)
            .update(`${msgId}.${tsSec}.${payload}`)
            .digest('base64');
          return dodoProvider.verifyAndParseWebhook(payload, {
            'webhook-id': msgId,
            'webhook-timestamp': tsSec,
            'webhook-signature': `v1,${sig}`,
          });
        };

        // 1. $0 Day-0 trial-setup payment.succeeded must NOT wipe trial or unlock Save Offer
        const zeroEvent = await signAndParse('msg_zero_trial_0', 0, 0);
        expect(zeroEvent.kind).toBe('payment_succeeded');
        if (zeroEvent.kind === 'payment_succeeded') {
          expect(zeroEvent.amountCents).toBe(0);
        }

        const zeroRes = await processBillingEvent(zeroEvent, now);
        expect(zeroRes.processed).toBe(true);

        const [afterZero] = await handle.db
          .select()
          .from(schema.organization)
          .where(eq(schema.organization.id, ws.organization.id));
        expect(afterZero.subscriptionStatus).toBe('trialing');
        expect(afterZero.trialEndsAt?.toISOString()).toBe(futureTrialEnd.toISOString());

        const blockedOffer = await SAVE_OFFER_POST(
          new Request('http://localhost:3000/api/billing/save-offer', {
            method: 'POST',
            headers: { origin: 'http://localhost:3000' },
          })
        );
        expect(blockedOffer.status).toBe(409);

        // 2. Real 1500-cent charge flips to active, clears trialEndsAt, and makes Save Offer eligible
        const paidEvent = await signAndParse('msg_paid_1500', 1500, 60_000);
        expect(paidEvent.kind).toBe('payment_succeeded');
        if (paidEvent.kind === 'payment_succeeded') {
          expect(paidEvent.amountCents).toBe(1500);
        }

        const paidRes = await processBillingEvent(paidEvent, new Date(now.getTime() + 60_000));
        expect(paidRes.processed).toBe(true);

        const [afterPaid] = await handle.db
          .select()
          .from(schema.organization)
          .where(eq(schema.organization.id, ws.organization.id));
        expect(afterPaid.subscriptionStatus).toBe('active');
        expect(afterPaid.trialEndsAt).toBeNull();

        const allowedOffer = await SAVE_OFFER_POST(
          new Request('http://localhost:3000/api/billing/save-offer', {
            method: 'POST',
            headers: { origin: 'http://localhost:3000' },
          })
        );
        expect(allowedOffer.status).toBe(200);
        expect(appliedDiscounts).toEqual([
          { subscriptionId: 'sub_zero_trial_1', discountCode: 'STAY50M' },
        ]);
      } finally {
        if (prevKey === undefined) delete process.env.DODO_PAYMENTS_WEBHOOK_KEY;
        else process.env.DODO_PAYMENTS_WEBHOOK_KEY = prevKey;
      }
    });

    it('treats converted active subscribers as save-offer eligible even if trialEndsAt is non-null, while still blocking trialing subscribers', async () => {
      const appliedDiscounts: Array<{ subscriptionId: string; discountCode: string }> = [];
      const mockProvider: BillingProvider = {
        providerName: 'dodo',
        isConfigured: () => true,
        createCheckoutSession: async () => ({ url: 'https://checkout.example', sessionId: 'cks_1' }),
        createPortalSession: async () => ({ url: 'https://portal.example' }),
        updateSubscriptionSeats: async ({ totalSeats }) => ({
          seatsPurchased: totalSeats,
          seatItemId: null,
        }),
        cancelSubscriptionAtPeriodEnd: async () => {
          throw new Error('not called');
        },
        applySubscriptionDiscount: async (input) => {
          appliedDiscounts.push(input);
        },
        retrieveCheckoutSession: async (): Promise<NormalizedSubscriptionSnapshot | null> => null,
        verifyAndParseWebhook: async () => {
          throw new Error('not called');
        },
      };
      setBillingProviderForTests(mockProvider);

      const ws = await seedWorkspace(handle.db, {
        email: 'save-offer-active-stale-trial@example.com',
        plan: 'pro',
      });
      const futureTrialEnd = new Date(Date.now() + 5 * 86_400_000);

      // 1. While still trialing -> workspace saveOffer.eligible = false & POST /api/billing/save-offer -> 409
      await handle.db
        .update(schema.organization)
        .set({
          subscriptionStatus: 'trialing',
          trialEndsAt: futureTrialEnd,
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingCustomerId: 'cus_save_1',
          billingSubscriptionId: 'sub_save_stale_trial',
        })
        .where(eq(schema.organization.id, ws.organization.id));

      vi.spyOn(sessionMod, 'requireOrgContext').mockImplementation(async () => {
        const [curOrg] = await handle.db
          .select()
          .from(schema.organization)
          .where(eq(schema.organization.id, ws.organization.id));
        return {
          user: {
            id: ws.user.id,
            email: ws.user.email,
            emailVerified: true,
            name: ws.user.name,
            image: null,
            trialClaimedAt: null,
          },
          sessionId: 'sess_save_1',
          organization: curOrg,
          role: 'owner',
          effectivePlan: 'pro',
          trial: { active: false, expired: false, daysRemaining: 0, endsAt: null },
          scoped: withOrgScope(ws.organization.id, handle.db),
        };
      });

      const wsTrialRes = await WORKSPACE_GET(
        new Request('http://localhost:3000/api/v1/workspace', {
          headers: { origin: 'http://localhost:3000' },
        })
      );
      expect(wsTrialRes.status).toBe(200);
      const wsTrialBody = (await wsTrialRes.json()) as {
        saveOffer: { eligible: boolean };
      };
      expect(wsTrialBody.saveOffer.eligible).toBe(false);

      const blockedRes = await SAVE_OFFER_POST(
        new Request('http://localhost:3000/api/billing/save-offer', {
          method: 'POST',
          headers: { origin: 'http://localhost:3000' },
        })
      );
      expect(blockedRes.status).toBe(409);

      // 2. Converted active org even with stale non-null future trialEndsAt -> eligible & claim succeeds
      await handle.db
        .update(schema.organization)
        .set({
          subscriptionStatus: 'active',
          trialEndsAt: futureTrialEnd,
        })
        .where(eq(schema.organization.id, ws.organization.id));

      const wsActiveRes = await WORKSPACE_GET(
        new Request('http://localhost:3000/api/v1/workspace', {
          headers: { origin: 'http://localhost:3000' },
        })
      );
      expect(wsActiveRes.status).toBe(200);
      const wsActiveBody = (await wsActiveRes.json()) as {
        saveOffer: { eligible: boolean; code: string };
      };
      expect(wsActiveBody.saveOffer.eligible).toBe(true);

      const claimRes = await SAVE_OFFER_POST(
        new Request('http://localhost:3000/api/billing/save-offer', {
          method: 'POST',
          headers: { origin: 'http://localhost:3000' },
        })
      );
      expect(claimRes.status).toBe(200);
      const claimBody = (await claimRes.json()) as { ok: boolean; code: string };
      expect(claimBody.ok).toBe(true);
      expect(claimBody.code).toBe('STAY50M');
      expect(appliedDiscounts).toEqual([
        { subscriptionId: 'sub_save_stale_trial', discountCode: 'STAY50M' },
      ]);
    });
  });

  describe('D-V17-1: sanitizeNextPath open-redirect hardening', () => {
    it('rejects ASCII control chars and validates same-origin via URL parser in /login and /sign-up', () => {
      const loginSrc = readRepoFile('app/login/[[...login]]/page.tsx');
      const signUpSrc = readRepoFile('app/sign-up/[[...sign-up]]/page.tsx');

      for (const src of [loginSrc, signUpSrc]) {
        expect(src).toContain('hasAsciiControlChars');
        expect(src).toContain("new URL(trimmed, 'https://egretbill.local')");
        expect(src).toContain("parsed.origin !== 'https://egretbill.local'");

        // Extract, transpile, and execute the exact sanitizeNextPath implementation from each page
        const match = src.match(
          /function hasAsciiControlChars[\s\S]*?function sanitizeNextPath[\s\S]*?\n\}/
        );
        expect(match).not.toBeNull();
        const js = ts.transpileModule(match![0], {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
        }).outputText;
        const sanitizeNextPath = new Function(
          `${js}; return sanitizeNextPath;`
        )() as (raw: string | null) => string;

        expect(sanitizeNextPath('/\t/evil.com')).toBe('/builder');
        expect(sanitizeNextPath('/\n/evil.com')).toBe('/builder');
        expect(sanitizeNextPath('/\r/evil.com')).toBe('/builder');
        expect(sanitizeNextPath('/\x00/evil.com')).toBe('/builder');
        expect(sanitizeNextPath('/\x7f/evil.com')).toBe('/builder');
        expect(sanitizeNextPath('//evil.com')).toBe('/builder');
        expect(sanitizeNextPath('/\\evil.com')).toBe('/builder');
        expect(sanitizeNextPath('https://evil.com/builder')).toBe('/builder');
        expect(sanitizeNextPath('javascript:alert(1)')).toBe('/builder');
        expect(sanitizeNextPath('   ')).toBe('/builder');
        expect(sanitizeNextPath(null)).toBe('/builder');

        expect(sanitizeNextPath('/builder')).toBe('/builder');
        expect(sanitizeNextPath('/pricing?plan=pro&interval=year')).toBe(
          '/pricing?plan=pro&interval=year'
        );
        expect(sanitizeNextPath('/builder?tab=clients#top')).toBe('/builder?tab=clients#top');
      }
    });
  });

  describe('D-V17-2: Admin workspaces filter=pro includes active Pro trials', () => {
    it('returns trialing Pro workspaces with future trialEndsAt under filter=pro and excludes them from filter=free', async () => {
      process.env.ADMIN_EMAILS = SUPER_ADMIN_EMAIL;
      vi.spyOn(sessionMod, 'getAuthenticatedIdentity').mockResolvedValue({
        user: {
          id: 'usr_super_admin_d',
          email: SUPER_ADMIN_EMAIL,
          emailVerified: true,
          name: 'Founder',
          image: null,
          trialClaimedAt: null,
          activeOrganizationId: null,
        },
        sessionId: null,
        provider: 'clerk',
      });

      const future = new Date(Date.now() + 5 * 86_400_000);
      const past = new Date(Date.now() - 5 * 86_400_000);

      await handle.db.insert(schema.organization).values([
        {
          id: 'org_d_pro_trial_active',
          name: 'Pro Trial Active',
          slug: 'd-pro-trial-active',
          plan: 'pro',
          subscriptionStatus: 'trialing',
          trialEndsAt: future,
          seatsPurchased: 1,
        },
        {
          id: 'org_d_pro_trial_expired',
          name: 'Pro Trial Expired',
          slug: 'd-pro-trial-expired',
          plan: 'pro',
          subscriptionStatus: 'trialing',
          trialEndsAt: past,
          seatsPurchased: 1,
        },
        {
          id: 'org_d_pro_active',
          name: 'Pro Paid Active',
          slug: 'd-pro-paid-active',
          plan: 'pro',
          subscriptionStatus: 'active',
          seatsPurchased: 1,
        },
        {
          id: 'org_d_biz_trial_active',
          name: 'Biz Trial Active',
          slug: 'd-biz-trial-active',
          plan: 'business',
          subscriptionStatus: 'trialing',
          trialEndsAt: future,
          seatsPurchased: 3,
        },
      ]);

      const proRes = await ADMIN_WORKSPACES_GET(
        new Request('http://localhost:3000/api/admin/workspaces?filter=pro&q=d-')
      );
      expect(proRes.status).toBe(200);
      const proBody = (await proRes.json()) as {
        workspaces: Array<{ id: string; effectivePlan: string }>;
      };
      const proIds = proBody.workspaces.map((w) => w.id);
      expect(proIds).toContain('org_d_pro_trial_active');
      expect(proIds).toContain('org_d_pro_active');
      expect(proIds).not.toContain('org_d_pro_trial_expired');
      expect(proIds).not.toContain('org_d_biz_trial_active');

      const freeRes = await ADMIN_WORKSPACES_GET(
        new Request('http://localhost:3000/api/admin/workspaces?filter=free&q=d-')
      );
      expect(freeRes.status).toBe(200);
      const freeBody = (await freeRes.json()) as {
        workspaces: Array<{ id: string }>;
      };
      const freeIds = freeBody.workspaces.map((w) => w.id);
      expect(freeIds).toContain('org_d_pro_trial_expired');
      expect(freeIds).not.toContain('org_d_pro_trial_active');
    });
  });

  describe('E2E BUG-07: Better Auth /get-session exempt from 30/min global rate limit', () => {
    it('allows >30 rapid GET /api/auth/get-session calls without returning 429', async () => {
      const auth = getAuth();
      const statuses: number[] = [];
      for (let i = 0; i < 36; i += 1) {
        const res = await auth.handler(
          new Request('http://localhost:3000/api/auth/get-session', {
            method: 'GET',
            headers: {
              'x-forwarded-for': '198.51.100.200',
            },
          })
        );
        statuses.push(res.status);
      }
      expect(statuses.every((s) => s === 200)).toBe(true);
      expect(statuses).not.toContain(429);
    });
  });

  describe('E2E BUG-01, BUG-06, BUG-05 & D-V19: Responsive layout, dialog a11y, and dark-surface focus', () => {
    it('uses lg:flex-row, flex-wrap, min-w-0, and sm:w-56 in ClientManagement and ItemLibrary headers', () => {
      for (const file of ['components/ClientManagement.tsx', 'components/ItemLibrary.tsx']) {
        const src = readRepoFile(file);
        expect(src).toContain('lg:flex-row lg:items-center lg:flex-wrap');
        expect(src).toContain('sm:flex-row sm:flex-wrap');
        expect(src).toContain('min-w-0');
        expect(src).toContain('w-full sm:w-56');
        expect(src).not.toContain('md:flex-row md:items-center justify-between');
      }
    });

    it('wires useDialogA11y onto all remaining Shard D modals/drawers and hardens WebKit Tab & focus capture', () => {
      const hookSrc = readRepoFile('hooks/useDialogA11y.ts');
      expect(hookSrc).toContain('lastPointerTrigger');
      expect(hookSrc).toContain('focusFirstAccepting');
      expect(hookSrc).toContain('document.activeElement === candidate');
      expect(hookSrc).toContain('isTopmostModalDialog');

      const wiredFiles = [
        'components/VoltAppNav.tsx',
        'components/BusinessSettings.tsx',
        'components/PrivacyBanner.tsx',
        'components/admin/AdminConsoleClient.tsx',
        'app/settings/billing/page.tsx',
        'app/settings/team/page.tsx',
      ];
      for (const file of wiredFiles) {
        const src = readRepoFile(file);
        expect(src).toContain('useDialogA11y(');
      }
    });

    it('adds visible focus-visible:outline-[#9FE870] on dark #0B1F16 links/buttons in SiteFooter and MarketingHeader', () => {
      const footerSrc = readRepoFile('components/SiteFooter.tsx');
      const linkMatches = footerSrc.match(/<(Link|a|button)\b/g) ?? [];
      const outlineMatches = footerSrc.match(/focus-visible:outline-\[#9FE870\]/g) ?? [];
      expect(outlineMatches.length).toBeGreaterThanOrEqual(linkMatches.length);

      const headerSrc = readRepoFile('components/MarketingHeader.tsx');
      const mobileNavSlice = headerSrc.slice(headerSrc.indexOf('aria-label="Mobile navigation"'));
      const mobileLinks = mobileNavSlice.match(/<Link\b/g) ?? [];
      const mobileOutlines = mobileNavSlice.match(/focus-visible:outline-\[#9FE870\]/g) ?? [];
      expect(mobileLinks.length).toBeGreaterThan(0);
      expect(mobileOutlines.length).toBe(mobileLinks.length);

      const teamPageSrc = readRepoFile('app/settings/team/page.tsx');
      expect(teamPageSrc).toContain('currencyMinorDigits');
      expect(teamPageSrc).not.toContain('thresholdMu / 100');
    });
  });
});
