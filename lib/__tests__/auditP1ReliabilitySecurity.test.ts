import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as BILLING_SAVE_OFFER_POST } from '../../app/api/billing/save-offer/route';
import { POST as BILLING_SEATS_POST } from '../../app/api/billing/seats/route';
import { POST as BILLING_WEBHOOK_POST } from '../../app/api/billing/webhook/route';
import { POST as PUBLIC_APPROVE_POST } from '../../app/api/i/[token]/approve/route';
import { POST as PUBLIC_CHECKOUT_POST } from '../../app/api/i/[token]/checkout/route';
import { GET as AR_AGING_GET } from '../../app/api/v1/dashboard/ar-aging/route';
import { maxDuration as EXPORT_PACK_MAX_DURATION } from '../../app/api/v1/exports/pack/route';
import { GET as CLIENTS_GET } from '../../app/api/v1/clients/route';
import { GET as CLIENT_GET } from '../../app/api/v1/clients/[id]/route';
import { GET as INVOICES_GET } from '../../app/api/v1/invoices/route';
import {
  GET as INVOICE_GET,
  PUT as INVOICE_PUT,
} from '../../app/api/v1/invoices/[id]/route';
import { GET as INVOICE_DELIVERIES_GET } from '../../app/api/v1/invoices/[id]/deliveries/route';
import { GET as INVOICE_PDF_GET } from '../../app/api/v1/invoices/[id]/pdf/route';
import { GET as INVOICE_NEXT_NUM_GET } from '../../app/api/v1/invoices/next-number/route';
import {
  maxDuration as BATCH_MAX_DURATION,
  POST as INVOICES_BATCH_POST,
} from '../../app/api/v1/invoices/batch/route';
import {
  maxDuration as SEND_EMAIL_MAX_DURATION,
  POST as SEND_EMAIL_POST,
} from '../../app/api/v1/invoices/[id]/send-email/route';
import { GET as ITEMS_GET } from '../../app/api/v1/items/route';
import { GET as ITEM_GET } from '../../app/api/v1/items/[id]/route';
import { GET as LOGO_GET } from '../../app/api/v1/logo/route';
import { GET as PROFILE_GET } from '../../app/api/v1/profile/route';
import { GET as TEAM_GET } from '../../app/api/v1/team/route';
import { DELETE as INVITE_DELETE } from '../../app/api/v1/team/invitations/[id]/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as RESEND_WEBHOOK_POST } from '../../app/api/webhooks/resend/route';
import { setBillingProviderForTests } from '../billing/dodo';
import type { BillingProvider } from '../billing/provider';
import {
  getSaveOfferStatus,
  PENDING_SAVE_OFFER_PREFIX,
  SAVE_OFFER_GLOBAL_CAP,
} from '../billing/retention';
import * as pdfRenderMod from '../pdf/render';
import { PDF_RENDER_TIMEOUT_MS } from '../pdf/render';
import * as auditMod from '../server/audit';
import {
  MAX_AR_RECURRING_PER_RUN,
  MAX_AR_REMINDERS_PER_RUN,
  runArAutomation,
} from '../server/arAutomation';
import { DEFAULT_ORG_LIST_LIMIT } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import * as emailMod from '../server/email';
import { sendInvoiceEmail, setResendClientForTests } from '../server/email';
import { dailyIpHash, trialIpHash } from '../server/ip';
import { utcMonth } from '../server/monthlyQuota';
import {
  getQuotaFallbackStats,
  peekGuestQuota,
  setQuotaStore,
} from '../server/quota';
import {
  enforceRateLimit,
  getRateLimitFallbackStats,
  MemoryRateLimitStore,
  resetRateLimitStoreForTests,
  setRateLimitStoreForTests,
} from '../server/rateLimit';
import * as remindersEmailMod from '../server/remindersEmail';
import { MAX_RENDER_BODY_BYTES } from '../server/renderRequest';
import * as sessionMod from '../server/session';
import type { OrgContext, OrgRole } from '../server/session';
import { loadPublicStatementByToken } from '../server/statements';
import { setStripeFetchForTests, stripeRequest } from '../server/stripeConnect';
import { buildWorkspaceTaxSummary } from '../server/taxSummary';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function makeReq(
  url: string,
  method: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
): Request {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined
      ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
      : {}),
  });
}

function signSvix(params: {
  svixId: string;
  timestampSec: number;
  rawBody: string;
  secretBase64: string;
}): string {
  const key = Buffer.from(params.secretBase64, 'base64');
  const payload = `${params.svixId}.${params.timestampSec}.${params.rawBody}`;
  const sig = createHmac('sha256', key).update(payload).digest('base64');
  return `v1,${sig}`;
}

function makeMockProvider(overrides: Partial<BillingProvider> = {}): BillingProvider {
  return {
    providerName: 'dodo',
    isConfigured: () => true,
    createCheckoutSession: async () => ({ url: 'https://checkout.example', sessionId: 'cks_1' }),
    createPortalSession: async () => ({ url: 'https://portal.example' }),
    updateSubscriptionSeats: async ({ totalSeats }) => ({
      seatsPurchased: totalSeats,
      seatItemId: 'adn_seat',
    }),
    cancelSubscriptionAtPeriodEnd: async ({ subscriptionId, cancelAtPeriodEnd }) => ({
      provider: 'dodo',
      organizationId: null,
      customerId: 'cus_1',
      subscriptionId,
      plan: 'pro',
      subscriptionStatus: 'active',
      billingInterval: 'month',
      seatsPurchased: 1,
      seatItemId: null,
      currentPeriodEnd: new Date('2027-01-01T00:00:00.000Z'),
      cancelAtPeriodEnd,
    }),
    applySubscriptionDiscount: async () => {},
    retrieveCheckoutSession: async () => null,
    verifyAndParseWebhook: async () => ({
      id: 'evt_noop',
      provider: 'dodo',
      type: 'noop',
      kind: 'ignored',
    }),
    ...overrides,
  };
}

describe('Milestone M1 — P1 Reliability, Security, Cron, Billing & DB Migration Regression Suite', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setBillingProviderForTests(null);
    setStripeFetchForTests(null);
    setQuotaStore(null);
    process.env = { ...origEnv };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    setBillingProviderForTests(null);
    setStripeFetchForTests(null);
    setResendClientForTests(null);
    setQuotaStore(null);
    process.env = { ...origEnv };
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  // =========================================================================
  // P1-1 + Gap-4: 2-phase Dodo save-offer & seats (zero HTTP inside DB locks)
  // =========================================================================
  describe('P1-1 & Gap-4: 2-phase Dodo save-offer & seats', () => {
    it('executes Dodo save-offer outside DB locks, cleans up reservation on Dodo failure, expires stale PENDING: >5m, and reconciles partial failure', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'save-2phase@test.local',
        plan: 'pro',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingCustomerId: 'cus_save_2p',
          billingSubscriptionId: 'sub_save_2p',
          subscriptionStatus: 'active',
          cancelAtPeriodEnd: true,
        })
        .where(eq(schema.organization.id, ws.organization.id));

      const refreshCtx = async () => {
        const [org] = await dbHandle!.db
          .select()
          .from(schema.organization)
          .where(eq(schema.organization.id, ws.organization.id));
        return { ...ws, organization: org };
      };

      // 1. If applySubscriptionDiscount fails, PENDING: reservation is released (0 spots leaked)
      let txDepthDuringDodo = -1;
      const origTx = dbHandle.db.transaction.bind(dbHandle.db);
      let activeTxDepth = 0;
      vi.spyOn(dbHandle.db, 'transaction').mockImplementation(((fn: never, cfg?: never) => {
        activeTxDepth += 1;
        return origTx(fn, cfg).finally(() => {
          activeTxDepth -= 1;
        });
      }) as typeof dbHandle.db.transaction);

      setBillingProviderForTests(
        makeMockProvider({
          async applySubscriptionDiscount() {
            txDepthDuringDodo = activeTxDepth;
            // While Phase 2 runs, DB already committed the PENDING: row
            const rows = await dbHandle!.db
              .select()
              .from(schema.billingSaveOffers)
              .where(eq(schema.billingSaveOffers.organizationId, ws.organization.id));
            expect(rows).toHaveLength(1);
            expect(rows[0].code).toBe(`${PENDING_SAVE_OFFER_PREFIX}STAY50M`);
            throw new Error('Dodo 504 timeout');
          },
        })
      );

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(await refreshCtx());
      const failRes = await BILLING_SAVE_OFFER_POST(
        makeReq('http://localhost:3000/api/billing/save-offer', 'POST')
      );
      expect(failRes.status).toBe(500);
      expect(txDepthDuringDodo).toBe(0); // Zero DB locks held during Dodo HTTP!

      const afterFailRows = await dbHandle.db.select().from(schema.billingSaveOffers);
      expect(afterFailRows).toHaveLength(0);

      // 2. Stale PENDING: row (> 5 min old) is excluded by getSaveOfferStatus and pruned on next claim
      const staleTime = new Date(Date.now() - 6 * 60_000);
      await dbHandle.db.insert(schema.billingSaveOffers).values({
        organizationId: ws.organization.id,
        userId: ws.user.id,
        subscriptionId: 'sub_crashed',
        code: `${PENDING_SAVE_OFFER_PREFIX}STAY50M`,
        discountPercent: 50,
        cycles: 3,
        claimedAt: staleTime,
      });

      const statusWithStale = await getSaveOfferStatus(
        dbHandle.db,
        ws.organization.id,
        'month',
        true,
        false
      );
      expect(statusWithStale.claimed).toBe(false);
      expect(statusWithStale.spotsRemaining).toBe(SAVE_OFFER_GLOBAL_CAP);

      // 3. Partial failure: applySubscriptionDiscount succeeds, cancelSubscriptionAtPeriodEnd fails
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setBillingProviderForTests(
        makeMockProvider({
          async applySubscriptionDiscount() {
            txDepthDuringDodo = activeTxDepth;
          },
          async cancelSubscriptionAtPeriodEnd() {
            throw new Error('Resume call failed');
          },
        })
      );

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(await refreshCtx());
      const partialRes = await BILLING_SAVE_OFFER_POST(
        makeReq('http://localhost:3000/api/billing/save-offer', 'POST')
      );
      expect(partialRes.status).toBe(200);
      expect(txDepthDuringDodo).toBe(0);

      // Spot is finalized (not leaked), saveOfferCode persisted, cancelAtPeriodEnd stayed true, reconciliation logged
      const [finalOffer] = await dbHandle.db
        .select()
        .from(schema.billingSaveOffers)
        .where(eq(schema.billingSaveOffers.organizationId, ws.organization.id));
      expect(finalOffer.code).toBe('STAY50M');

      const [finalOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ws.organization.id));
      expect(finalOrg.saveOfferCode).toBe('STAY50M');
      expect(finalOrg.cancelAtPeriodEnd).toBe(true);
      expect(
        errSpy.mock.calls.some((args) => String(args[0]).includes('reconciliation_needed'))
      ).toBe(true);
    });

    it('runs Dodo updateSubscriptionSeats outside DB locks and triggers compensating rollback on concurrent seat race', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'seats-2phase@test.local',
        plan: 'business',
      });
      const [orgRow] = await dbHandle.db
        .update(schema.organization)
        .set({
          type: 'team',
          seatsPurchased: 5,
          billingProvider: 'dodo',
          billingCustomerId: 'cus_s2p',
          billingSubscriptionId: 'sub_s2p',
          billingInterval: 'month',
          billingSeatItemId: 'adn_old',
        })
        .where(eq(schema.organization.id, ws.organization.id))
        .returning();

      // Seed 3 more paid members -> total 4 active paid members
      await dbHandle.db.insert(schema.user).values([
        { id: 'u_s2', name: 'M2', email: 's2@test.local', emailVerified: true },
        { id: 'u_s3', name: 'M3', email: 's3@test.local', emailVerified: true },
        { id: 'u_s4', name: 'M4', email: 's4@test.local', emailVerified: true },
      ]);
      await dbHandle.db.insert(schema.member).values([
        { id: 'm_s2', organizationId: orgRow.id, userId: 'u_s2', role: 'admin' },
        { id: 'm_s3', organizationId: orgRow.id, userId: 'u_s3', role: 'member' },
        { id: 'm_s4', organizationId: orgRow.id, userId: 'u_s4', role: 'member' },
      ]);

      const origTx = dbHandle.db.transaction.bind(dbHandle.db);
      let activeTxDepth = 0;
      vi.spyOn(dbHandle.db, 'transaction').mockImplementation(((fn: never, cfg?: never) => {
        activeTxDepth += 1;
        return origTx(fn, cfg).finally(() => {
          activeTxDepth -= 1;
        });
      }) as typeof dbHandle.db.transaction);

      const seatCalls: Array<{ totalSeats: number; txDepth: number }> = [];
      setBillingProviderForTests(
        makeMockProvider({
          async updateSubscriptionSeats(input) {
            seatCalls.push({ totalSeats: input.totalSeats, txDepth: activeTxDepth });
            if (seatCalls.length === 1) {
              // Simulate a concurrent invitation arriving while Dodo HTTP is in flight!
              await dbHandle!.db.insert(schema.invitation).values({
                id: 'inv_concurrent_race',
                organizationId: orgRow.id,
                email: 'race@test.local',
                role: 'member',
                status: 'pending',
                inviterId: ws.user.id,
                expiresAt: new Date(Date.now() + 86_400_000),
              });
            }
            return { seatsPurchased: input.totalSeats, seatItemId: 'adn_new' };
          },
        })
      );

      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
        ...ws,
        organization: orgRow,
      });

      const res = await BILLING_SEATS_POST(
        makeReq('http://localhost:3000/api/billing/seats', 'POST', { seats: 4 })
      );
      expect(res.status).toBe(409);
      // Both initial call (4) and compensating rollback (5) executed OUTSIDE DB transactions!
      expect(seatCalls).toEqual([
        { totalSeats: 4, txDepth: 0 },
        { totalSeats: 5, txDepth: 0 },
      ]);

      const [afterOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, orgRow.id));
      expect(afterOrg.seatsPurchased).toBe(5);
    });
  });

  // =========================================================================
  // P1-2: AR Automation Lease, Batching, Bounded Retry & usageMonthly
  // =========================================================================
  describe('P1-2: AR Cron Lease, Batching, Bounded Retry & Email Counter', () => {
    it('enforces webhook_events lease row, reclaims stale >90s lease, retries failed emails up to 3 attempts, and increments usageMonthly.emailsSentCount', async () => {
      expect(MAX_AR_REMINDERS_PER_RUN).toBe(100);
      expect(MAX_AR_RECURRING_PER_RUN).toBe(50);

      dbHandle = await createTestDb();
      const now = new Date('2026-12-23T13:00:00Z');
      const oldCreated = new Date('2026-10-01T00:00:00Z');
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'cron-p1@test.local',
        plan: 'pro',
        now: oldCreated,
      });
      await dbHandle.db
        .update(schema.organization)
        .set({ createdAt: oldCreated })
        .where(eq(schema.organization.id, ws.organization.id));

      // 1. Active non-stale lease row blocks concurrent run
      await dbHandle.db.insert(schema.webhookEvents).values({
        provider: 'internal_cron',
        providerEventId: 'ar_automation_lease',
        eventType: 'cron.ar_automation',
        status: 'received',
        receivedAt: new Date(now.getTime() - 30_000),
      });

      const heldRes = await runArAutomation(now);
      expect(heldRes.skipped).toBe(true);
      expect(heldRes.reason).toBe('lease_held');

      // 2. Stale lease (> 90s old) is reclaimed, run executes, and lease row is deleted in finally
      await dbHandle.db
        .update(schema.webhookEvents)
        .set({ receivedAt: new Date(now.getTime() - 120_000) })
        .where(eq(schema.webhookEvents.providerEventId, 'ar_automation_lease'));

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-RETRY-1',
          publicToken: 'tok_retry_1_abcdefgh',
          status: 'Sent',
          issueDate: '2026-12-01',
          dueDate: '2026-12-22', // +1d bucket
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Retry Client', email: 'retry@client.test', address: '' },
          grandTotalMu: 10000,
          balanceDueMu: 10000,
          reminderEnabled: true,
        })
        .returning();

      const remSpy = vi
        .spyOn(remindersEmailMod, 'sendReminderEmail')
        .mockRejectedValueOnce(new Error('Transient 503 #1'))
        .mockRejectedValueOnce(new Error('Transient 503 #2'))
        .mockResolvedValueOnce({ id: 'rem_ok_attempt_3', delivered: true });

      const r1 = await runArAutomation(now);
      expect(r1.skipped).toBe(false);
      expect(r1.reminders.failed).toBe(1);

      // Lease row must be released after completion
      const leaseAfter = await dbHandle.db
        .select()
        .from(schema.webhookEvents)
        .where(eq(schema.webhookEvents.providerEventId, 'ar_automation_lease'));
      expect(leaseAfter).toHaveLength(0);

      // Attempt 2 fails -> attempts = 2
      const r2 = await runArAutomation(now);
      expect(r2.reminders.failed).toBe(1);

      // Attempt 3 succeeds -> attempts = 3, usageMonthly.emailsSentCount incremented
      const r3 = await runArAutomation(now);
      expect(r3.reminders.sent).toBe(1);
      expect(remSpy).toHaveBeenCalledTimes(3);

      const [notif] = await dbHandle.db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.invoiceId, inv.id));
      expect(notif.status).toBe('sent');
      expect(notif.attempts).toBe(3);

      const [usage] = await dbHandle.db
        .select()
        .from(schema.usageMonthly)
        .where(
          and(
            eq(schema.usageMonthly.organizationId, ws.organization.id),
            eq(schema.usageMonthly.month, utcMonth(now))
          )
        );
      expect(usage.emailsSentCount).toBe(1);

      // 3. Test recurring bounded retry when initial auto-send failed after cloning
      const [srcInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-REC-SRC',
          publicToken: 'tok_rec_src_abcdefgh',
          status: 'Sent',
          issueDate: '2026-11-23',
          dueDate: '2026-12-08',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Rec Client', email: 'rec@client.test', address: '' },
          grandTotalMu: 25000,
          balanceDueMu: 25000,
        })
        .returning();

      await dbHandle.db.insert(schema.recurringSchedules).values({
        organizationId: ws.organization.id,
        sourceInvoiceId: srcInv.id,
        frequency: 'monthly',
        nextRunDate: '2026-12-23',
        autoSend: true,
        active: true,
        createdByUserId: ws.user.id,
      });

      const recSpy = vi
        .spyOn(remindersEmailMod, 'sendRecurringInvoiceNoticeEmail')
        .mockRejectedValueOnce(new Error('Resend blip'))
        .mockResolvedValueOnce({ id: 'rec_ok_retry', delivered: true });

      const recRun1 = await runArAutomation(now);
      expect(recRun1.recurring.generated).toBe(1);
      expect(recRun1.recurring.failed).toBe(1);

      // Run 2 retries the failed recurring notification WITHOUT cloning a duplicate invoice
      const recRun2 = await runArAutomation(now);
      expect(recRun2.recurring.generated).toBe(0);
      expect(recRun2.recurring.sent).toBe(1);
      expect(recSpy).toHaveBeenCalledTimes(2);

      const [usageAfterRec] = await dbHandle.db
        .select()
        .from(schema.usageMonthly)
        .where(
          and(
            eq(schema.usageMonthly.organizationId, ws.organization.id),
            eq(schema.usageMonthly.month, utcMonth(now))
          )
        );
      expect(usageAfterRec.emailsSentCount).toBe(2);
    });
  });

  // =========================================================================
  // P1-3: maxDuration = 60, batch post-send preservation & send-email redaction
  // =========================================================================
  describe('P1-3: maxDuration = 60, batch finalize isolation & send-email error redaction', () => {
    it('exports maxDuration = 60 on exports/pack, invoices/batch, and send-email', () => {
      expect(EXPORT_PACK_MAX_DURATION).toBe(60);
      expect(BATCH_MAX_DURATION).toBe(60);
      expect(SEND_EMAIL_MAX_DURATION).toBe(60);
    });

    it('preserves invoiceDeliveries row in batch/route.ts when DB finalize fails after sendInvoiceEmail succeeds, and deletes only when sendInvoiceEmail throws', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'batch-p13@test.local',
        plan: 'pro',
      });
      await dbHandle.db
        .update(schema.businessProfiles)
        .set({ emailVerified: true })
        .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

      const [inv1, inv2] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: ws.organization.id,
            createdByUserId: ws.user.id,
            invoiceNumber: 'INV-BATCH-OK',
            publicToken: 'tok_batch_ok_1234567',
            status: 'Draft',
            issueDate: '2026-12-23',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'A', email: 'a@client.test', address: '' },
            grandTotalMu: 10000,
            balanceDueMu: 10000,
          },
          {
            organizationId: ws.organization.id,
            createdByUserId: ws.user.id,
            invoiceNumber: 'INV-BATCH-FAIL',
            publicToken: 'tok_batch_fail_123456',
            status: 'Draft',
            issueDate: '2026-12-23',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'B', email: 'b@client.test', address: '' },
            grandTotalMu: 10000,
            balanceDueMu: 10000,
          },
        ])
        .returning();

      vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockResolvedValue(Buffer.from('%PDF-1.4\nTEST'));
      vi.spyOn(emailMod, 'sendInvoiceEmail')
        .mockResolvedValueOnce({ id: 'resend_sent_keep_me' })
        .mockRejectedValueOnce(new Error('Resend rejected recipient'));

      const origTx = dbHandle.db.transaction.bind(dbHandle.db);
      let txCount = 0;
      vi.spyOn(dbHandle.db, 'transaction').mockImplementation(((fn: never, cfg?: never) => {
        txCount += 1;
        // Call 1 = reserve inv1; Call 2 = finalize inv1 (simulate crash AFTER Resend sent!); Call 3 = reserve inv2
        if (txCount === 2) {
          return Promise.reject(new Error('Simulated DB finalize failure'));
        }
        return origTx(fn, cfg);
      }) as typeof dbHandle.db.transaction);

      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
        ...ws,
        user: { ...ws.user, emailVerified: true },
      });

      const res = await INVOICES_BATCH_POST(
        makeReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
          action: 'send',
          invoiceIds: [inv1.id, inv2.id],
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.failed).toEqual([
        { id: inv1.id, reason: 'finalize_failed' },
        { id: inv2.id, reason: 'send_failed' },
      ]);

      // inv1 delivery row MUST be preserved (email already went out!); inv2 delivery row MUST be deleted!
      const deliveries = await dbHandle.db.select().from(schema.invoiceDeliveries);
      expect(deliveries.map((d) => d.invoiceId)).toEqual([inv1.id]);
    });

    it('redacts raw Resend sendErr.message in send-email/route.ts while logging server-side', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'redact@test.local',
        plan: 'pro',
      });
      await dbHandle.db
        .update(schema.businessProfiles)
        .set({ emailVerified: true })
        .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-REDACT-1',
          publicToken: 'tok_redact_1_abcdefgh',
          status: 'Draft',
          issueDate: '2026-12-23',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'R', email: 'r@client.test', address: '' },
          grandTotalMu: 10000,
          balanceDueMu: 10000,
        })
        .returning();

      vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockResolvedValue(Buffer.from('%PDF-1.4\nTEST'));
      vi.spyOn(emailMod, 'sendInvoiceEmail').mockRejectedValueOnce(
        new Error('Upstream Bearer INTERNAL_SDK_DETAIL_SECRET_KEY_123 for victim@secret.test')
      );
      const errLogSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
        ...ws,
        user: { ...ws.user, emailVerified: true },
      });

      const res = await SEND_EMAIL_POST(
        makeReq(`http://localhost:3000/api/v1/invoices/${inv.id}/send-email`, 'POST', {
          to: 'client@test.local',
        }),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain('INTERNAL_SDK_DETAIL_SECRET_KEY_123');
      expect(text).not.toContain('victim@secret.test');
      const loggedStr = JSON.stringify(errLogSpy.mock.calls);
      expect(loggedStr).not.toContain('INTERNAL_SDK_DETAIL_SECRET_KEY_123');
      expect(loggedStr).not.toContain('victim@secret.test');
      expect(loggedStr).toContain('[redacted]');
      expect(loggedStr).toContain('[redacted-email]');
      expect(errLogSpy).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Gap-5 + Security P2: member post-issuance PUT & paymentLink approval invalidation
  // =========================================================================
  describe('Gap-5 & Security P2: post-issuance member PUT block & paymentLink approval invalidation', () => {
    it('blocks member from PUT on non-Draft invoices (403) while allowing Draft PUT and invalidating approval on paymentLink change', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, {
        email: 'gap5@test.local',
        plan: 'business',
      });

      const [sentInv, draftInv] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: ws.organization.id,
            createdByUserId: ws.user.id,
            invoiceNumber: 'INV-ISSUED-1',
            publicToken: 'tok_issued_1_abcdefgh',
            status: 'Sent',
            sentAt: new Date(),
            issueDate: '2026-12-23',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Client', address: '' },
            grandTotalMu: 10000,
            balanceDueMu: 10000,
            paymentLink: 'https://pay.example.com/original',
            estimateApprovedAt: new Date(),
            estimateApprovedBy: 'Signer',
          },
          {
            organizationId: ws.organization.id,
            createdByUserId: ws.user.id,
            invoiceNumber: 'INV-DRAFT-1',
            publicToken: 'tok_draft_1_abcdefgh',
            status: 'Draft',
            issueDate: '2026-12-23',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Client', address: '' },
            grandTotalMu: 10000,
            balanceDueMu: 10000,
          },
        ])
        .returning();

      const memberCtx: OrgContext = { ...ws, role: 'member' };

      // Member PUT on Sent invoice -> 403
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const memberSentPut = await INVOICE_PUT(
        makeReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}`, 'PUT', {
          invoiceNumber: 'INV-ISSUED-1',
          date: '2026-12-23',
          status: 'Sent',
          clientName: 'Client',
          lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100 }],
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(memberSentPut.status).toBe(403);

      // Member PUT on Draft invoice -> 200
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const memberDraftPut = await INVOICE_PUT(
        makeReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PUT', {
          invoiceNumber: 'INV-DRAFT-1',
          date: '2026-12-23',
          status: 'Draft',
          clientName: 'Client Updated',
          lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100 }],
        }),
        { params: Promise.resolve({ id: draftInv.id }) }
      );
      expect(memberDraftPut.status).toBe(200);

      // Owner PUT changing only paymentLink invalidates estimateApprovedAt
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(ws);
      const ownerPut = await INVOICE_PUT(
        makeReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}`, 'PUT', {
          invoiceNumber: 'INV-ISSUED-1',
          date: '2026-12-23',
          status: 'Sent',
          clientName: 'Client',
          paymentLink: 'https://pay.example.com/tampered',
          lineItems: [],
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(ownerPut.status).toBe(200);
      const [updatedRow] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, sentInv.id));
      expect(updatedRow.estimateApprovedAt).toBeNull();
    });
  });

  // =========================================================================
  // Security & Reliability P2/P3 checks
  // =========================================================================
  describe('Security & Reliability P2/P3 controls', () => {
    it('fails closed on missing/short IP_HASH_PEPPER in strict prod mode and allows DEV_PEPPER locally', () => {
      delete process.env.IP_HASH_PEPPER;
      process.env.VERCEL_ENV = 'production';
      expect(() => dailyIpHash('1.2.3.4')).toThrow(/IP_HASH_PEPPER/);
      expect(() => trialIpHash('1.2.3.4')).toThrow(/IP_HASH_PEPPER/);

      process.env.IP_HASH_PEPPER = 'short';
      expect(() => dailyIpHash('1.2.3.4')).toThrow(/IP_HASH_PEPPER/);

      delete process.env.VERCEL_ENV;
      process.env.IP_HASH_STRICT = 'true';
      expect(() => dailyIpHash('1.2.3.4')).toThrow(/IP_HASH_PEPPER/);

      delete process.env.IP_HASH_STRICT;
      delete process.env.IP_HASH_PEPPER;
      expect(dailyIpHash('1.2.3.4')).toHaveLength(32);
    });

    it('throttles Redis fallback logs and tracks fallback counters in rateLimit & quota', async () => {
      const rlErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      setRateLimitStoreForTests({
        async increment() {
          throw new Error('redis down');
        },
      });
      await enforceRateLimit({ key: 'rl_fb_1', limit: 10, windowSeconds: 60 });
      await enforceRateLimit({ key: 'rl_fb_2', limit: 10, windowSeconds: 60 });
      expect(getRateLimitFallbackStats().count).toBe(2);
      expect(rlErrSpy).toHaveBeenCalledTimes(1); // throttled!

      setQuotaStore({
        async consume() {
          throw new Error('redis down');
        },
        async refund() {},
        async peek() {
          throw new Error('redis down');
        },
      });
      await peekGuestQuota('abc');
      await peekGuestQuota('def');
      expect(getQuotaFallbackStats().count).toBe(2);
      expect(rlErrSpy).toHaveBeenCalledTimes(2); // 1 for rateLimit + 1 throttled for quota!
    });

    it('enforces strict production/preview CSP, private route headers, and clean outputFileTracingIncludes', async () => {
      const origNodeEnv = process.env.NODE_ENV;
      const origVercelEnv = process.env.VERCEL_ENV;

      const loadConfigForEnv = async (nodeEnv: string, vercelEnv?: string) => {
        vi.stubEnv('NODE_ENV', nodeEnv);
        if (vercelEnv === undefined) {
          delete process.env.VERCEL_ENV;
        } else {
          vi.stubEnv('VERCEL_ENV', vercelEnv);
        }
        vi.resetModules();
        return (await import('../../next.config')).default;
      };

      try {
        for (const vercelEnv of ['production', undefined] as const) {
          const prodCfg = await loadConfigForEnv('production', vercelEnv);
          const headers = await prodCfg.headers!();
          const rootCsp =
            headers[0].headers.find((h) => h.key === 'Content-Security-Policy')?.value || '';

          expect(rootCsp).not.toContain('unsafe-eval');
          expect(rootCsp).not.toContain('*.clerk.accounts.dev');
          expect(rootCsp).not.toContain('.clerk.accounts.dev');
          expect(rootCsp).not.toContain('test.dodopayments.com');
          expect(rootCsp).not.toContain('test.checkout.dodopayments.com');

          expect(rootCsp).toContain("'unsafe-inline'");
          expect(rootCsp).toContain('https://clerk.egretbill.com');
          expect(rootCsp).toContain('https://accounts.egretbill.com');
          expect(rootCsp).toContain('https://challenges.cloudflare.com');
          expect(rootCsp).toContain('https://live.dodopayments.com');
          expect(rootCsp).toContain('https://checkout.dodopayments.com');
          expect(rootCsp).toContain('https://customer.dodopayments.com');
          expect(rootCsp).toContain('https://app.dodopayments.com');

          expect(prodCfg.outputFileTracingIncludes).toHaveProperty('/api/v1/exports/pack');
          expect(prodCfg.outputFileTracingIncludes).toHaveProperty('/api/v1/invoices/batch');
          expect(prodCfg.outputFileTracingIncludes).toHaveProperty('/api/cron/ar-automation');
          expect(prodCfg.outputFileTracingIncludes).not.toHaveProperty('/api/webhooks/stripe-connect');

          for (const privateSource of [
            '/expenses',
            '/expenses/:path*',
            '/time',
            '/time/:path*',
            '/workspaces',
            '/workspaces/:path*',
          ]) {
            const rule = headers.find((entry) => entry.source === privateSource);
            expect(rule, `missing header rule for ${privateSource}`).toBeDefined();
            expect(rule?.headers).toEqual(
              expect.arrayContaining([
                { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
                { key: 'Cache-Control', value: 'no-store' },
              ])
            );
          }
        }

        const previewCfg = await loadConfigForEnv('production', 'preview');
        const previewHeaders = await previewCfg.headers!();
        const previewCsp =
          previewHeaders[0].headers.find((h) => h.key === 'Content-Security-Policy')?.value || '';
        expect(previewCsp).not.toContain('unsafe-eval');
        expect(previewCsp).toContain('https://*.clerk.accounts.dev');
        expect(previewCsp).toContain('https://test.dodopayments.com');
        expect(previewCsp).toContain('https://test.checkout.dodopayments.com');
      } finally {
        vi.unstubAllEnvs();
        const env = process.env as Record<string, string | undefined>;
        if (origNodeEnv !== undefined) env.NODE_ENV = origNodeEnv;
        else delete env.NODE_ENV;
        if (origVercelEnv !== undefined) env.VERCEL_ENV = origVercelEnv;
        else delete env.VERCEL_ENV;
        vi.resetModules();
      }
    });

    it('service worker bumps CACHE_NAME to egretbill-shell-v2, never caches private/tokenized routes or no-store/private responses, and still caches public routes like /invoices and /solutions', async () => {
      const swCode = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf8');
      const listeners = new Map<string, (event: unknown) => void>();
      const deletedCaches: string[] = [];
      const openedCaches: string[] = [];
      const putCalls: Array<{ cacheName: string; url: string }> = [];
      const matchCalls: string[] = [];
      const existingKeys = ['egretbill-shell-v1', 'egretbill-shell-v2'];

      const fetchMock = vi.fn(async (req: { url: string }) => {
        const u = new URL(req.url);
        const cacheControl = u.searchParams.get('cc') ?? 'public, max-age=300';
        return new Response('<html>ok</html>', {
          status: 200,
          headers: { 'cache-control': cacheControl },
        });
      });

      const cachesMock = {
        keys: vi.fn(async () => existingKeys),
        delete: vi.fn(async (k: string) => {
          deletedCaches.push(k);
          return true;
        }),
        open: vi.fn(async (name: string) => {
          openedCaches.push(name);
          return {
            put: vi.fn(async (req: { url: string }) => {
              putCalls.push({ cacheName: name, url: req.url });
            }),
          };
        }),
        match: vi.fn(async (req: { url: string }) => {
          matchCalls.push(req.url);
          return undefined;
        }),
      };

      const selfMock = {
        location: { origin: 'https://www.egretbill.com' },
        skipWaiting: vi.fn(),
        clients: { claim: vi.fn(async () => undefined) },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn);
        },
      };

      vm.runInNewContext(swCode, {
        self: selfMock,
        caches: cachesMock,
        fetch: fetchMock,
        URL,
        Response,
        Promise,
      });

      // 1. Activate deletes stale egretbill-shell-v1 and keeps egretbill-shell-v2
      const activateHandler = listeners.get('activate');
      expect(activateHandler).toBeDefined();
      const waitPromises: Promise<unknown>[] = [];
      activateHandler!({
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);
      expect(deletedCaches).toEqual(['egretbill-shell-v1']);

      const fetchHandler = listeners.get('fetch');
      expect(fetchHandler).toBeDefined();

      const dispatchNavigate = async (pathnameWithQuery: string) => {
        let respondedWith: Promise<Response> | undefined;
        fetchHandler!({
          request: {
            method: 'GET',
            mode: 'navigate',
            url: `https://www.egretbill.com${pathnameWithQuery}`,
          },
          respondWith: (p: Promise<Response>) => {
            respondedWith = p;
          },
        });
        if (respondedWith) {
          await respondedWith;
        }
        // Flush microtasks for async caches.open(...).then(cache => cache.put(...))
        await new Promise((r) => setTimeout(r, 0));
      };

      // 2. Private & tokenized routes must NEVER write to caches
      for (const privatePath of [
        '/dashboard',
        '/expenses',
        '/time',
        '/workspaces',
        '/autopilot',
        '/tax-prep',
        '/admin',
        '/i/secret-token',
        '/s/share-token',
        '/settings/billing',
        '/invite/inv_123',
      ]) {
        await dispatchNavigate(privatePath);
      }
      expect(putCalls).toEqual([]);
      expect(matchCalls).toEqual([]);

      // 3. Cache-Control: no-store or private on public root '/' must NOT write to caches
      await dispatchNavigate('/?cc=no-store');
      await dispatchNavigate('/?cc=private,%20max-age=0');
      expect(putCalls).toEqual([]);

      // 4. Public cacheable pages (including /invoices and /solutions, not confused with /i/ or /s/) cache into egretbill-shell-v2
      await dispatchNavigate('/');
      await dispatchNavigate('/invoices');
      await dispatchNavigate('/solutions');
      expect(openedCaches.every((name) => name === 'egretbill-shell-v2')).toBe(true);
      expect(putCalls).toEqual([
        { cacheName: 'egretbill-shell-v2', url: 'https://www.egretbill.com/' },
        { cacheName: 'egretbill-shell-v2', url: 'https://www.egretbill.com/invoices' },
        { cacheName: 'egretbill-shell-v2', url: 'https://www.egretbill.com/solutions' },
      ]);
    });

    it('wraps team invitation DELETE + team.invitation_revoked audit log in db.transaction', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'inv-rev@test.local', plan: 'business' });
      const [inv] = await dbHandle.db
        .insert(schema.invitation)
        .values({
          id: 'inv_revoke_tx_1',
          organizationId: ws.organization.id,
          email: 'invitee@test.local',
          role: 'member',
          status: 'pending',
          inviterId: ws.user.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        })
        .returning();

      // Audit failure rolls back invitation cancellation!
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(ws);
      vi.spyOn(auditMod, 'writeAuditLog').mockRejectedValueOnce(new Error('audit fail'));
      const failRes = await INVITE_DELETE(
        makeReq(`http://localhost:3000/api/v1/team/invitations/${inv.id}`, 'DELETE'),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(failRes.status).toBe(500);
      const [stillPending] = await dbHandle.db
        .select()
        .from(schema.invitation)
        .where(eq(schema.invitation.id, inv.id));
      expect(stillPending.status).toBe('pending');

      // Normal delete writes team.invitation_revoked audit log
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(ws);
      const okRes = await INVITE_DELETE(
        makeReq(`http://localhost:3000/api/v1/team/invitations/${inv.id}`, 'DELETE'),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(okRes.status).toBe(200);
      const [revokedAudit] = await dbHandle.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.entityId, inv.id));
      expect(revokedAudit.action).toBe('team.invitation_revoked');
    });

    it('tags invoice_delivery emails in Resend and returns 500 on missing invoiceDeliveries ONLY for recent invoice_delivery webhooks', async () => {
      dbHandle = await createTestDb();
      process.env.RESEND_API_KEY = 're_test_tags_key';
      const secretB64 = Buffer.from('test_resend_secret_32bytes_12345').toString('base64');
      process.env.RESEND_WEBHOOK_SECRET = `whsec_${secretB64}`;

      const sentPayloads: Array<Record<string, unknown>> = [];
      setResendClientForTests({
        emails: {
          async send(payload: Record<string, unknown>) {
            sentPayloads.push(payload);
            return { data: { id: 're_tag_1' }, error: null };
          },
        },
      } as never);

      await sendInvoiceEmail({
        to: 'client@example.com',
        replyTo: 'owner@example.com',
        businessName: 'Tag Biz',
        invoiceNumber: 'INV-TAG-1',
        amountFormatted: '$100.00',
        dueDateFormatted: '2026-12-31',
        hostedUrl: 'https://www.egretbill.com/i/tok_tag_1234567890',
        pdfFilename: 'Invoice_INV-TAG-1.pdf',
        pdfBuffer: Buffer.from('%PDF-1.4'),
      });
      await remindersEmailMod.sendReminderEmail({
        to: 'client@example.com',
        businessName: 'Tag Biz',
        invoiceNumber: 'INV-TAG-1',
        amountFormatted: '$100.00',
        dueDate: '2026-12-31',
        bucket: '+1d',
        hostedUrl: 'https://www.egretbill.com/i/tok_tag_1234567890',
      });
      await remindersEmailMod.sendRecurringInvoiceNoticeEmail({
        to: 'client@example.com',
        businessName: 'Tag Biz',
        invoiceNumber: 'INV-TAG-2',
        amountFormatted: '$100.00',
        hostedUrl: 'https://www.egretbill.com/i/tok_tag_1234567890',
      });

      expect(sentPayloads).toHaveLength(3);
      for (const p of sentPayloads) {
        expect(p.tags).toEqual([{ name: 'category', value: 'invoice_delivery' }]);
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const makeWebhook = (svixId: string, tsSec: number, bodyObj: unknown) => {
        const rawBody = JSON.stringify(bodyObj);
        return new Request('http://localhost:3000/api/webhooks/resend', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'svix-id': svixId,
            'svix-timestamp': String(tsSec),
            'svix-signature': signSvix({
              svixId,
              timestampSec: tsSec,
              rawBody,
              secretBase64: secretB64,
            }),
          },
          body: rawBody,
        });
      };

      // Recent + category === 'invoice_delivery' + missing row -> 500 (retryableRace)
      const raceRes = await RESEND_WEBHOOK_POST(
        makeWebhook('svix_race_1', nowSec, {
          type: 'email.delivered',
          data: { email_id: 're_uncommitted_1', tags: { category: 'invoice_delivery' } },
        })
      );
      expect(raceRes.status).toBe(500);

      // Missing row without invoice_delivery tag (e.g. auth/invite/receipt) -> 200 (no retry storm)
      const otherCatRes = await RESEND_WEBHOOK_POST(
        makeWebhook('svix_other_1', nowSec, {
          type: 'email.delivered',
          data: { email_id: 're_auth_1', tags: { category: 'auth' } },
        })
      );
      expect(otherCatRes.status).toBe(200);

      // Old (>120s) + category === 'invoice_delivery' + missing row -> 200 (no infinite retry storm)
      const staleRaceRes = await RESEND_WEBHOOK_POST(
        makeWebhook('svix_stale_race_1', nowSec - 180, {
          type: 'email.delivered',
          data: { email_id: 're_old_missing_1', tags: { category: 'invoice_delivery' } },
        })
      );
      expect(staleRaceRes.status).toBe(200);
    });

    it('passes AbortSignal timeout in stripeRequest, keeps MAX_RENDER_BODY_BYTES = 3_500_000 & PDF timeout 25s, and enforces parseJsonBody caps', async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_test_timeout';
      let capturedSignal: AbortSignal | undefined;
      setStripeFetchForTests(async (_url, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Response(JSON.stringify({ id: 'acct_ok' }), { status: 200 });
      });
      await stripeRequest('/accounts/acct_ok');
      expect(capturedSignal).toBeInstanceOf(AbortSignal);

      expect(MAX_RENDER_BODY_BYTES).toBe(3_500_000);
      expect(PDF_RENDER_TIMEOUT_MS).toBe(25_000);

      // Oversized bodies rejected with 413 on approve (>260KB) and checkout (>16KB)
      const big20k = JSON.stringify({ provider: 'byo_link', pad: 'x'.repeat(20_000) });
      const big270k = JSON.stringify({ approverName: 'A', signatureType: 'typed', signatureData: 'x'.repeat(270_000) });

      expect(
        (
          await PUBLIC_APPROVE_POST(
            makeReq('http://localhost:3000/api/i/tok_1234567890123456/approve', 'POST', big270k),
            { params: Promise.resolve({ token: 'tok_1234567890123456' }) }
          )
        ).status
      ).toBe(413);

      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'cap@test.local', plan: 'pro' });
      await dbHandle.db.insert(schema.invoices).values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-CAP-CHK',
        publicToken: 'tok_cap_chk_12345678',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-23',
        clientSnapshot: { name: 'C', address: '' },
        grandTotalMu: 1000,
        balanceDueMu: 1000,
        paymentLink: 'https://pay.example.com/1',
      });

      const chk413 = await PUBLIC_CHECKOUT_POST(
        makeReq('http://localhost:3000/api/i/tok_cap_chk_12345678/checkout', 'POST', big20k),
        { params: Promise.resolve({ token: 'tok_cap_chk_12345678' }) }
      );
      expect(chk413.status).toBe(413);

      // Empty body on checkout still works
      const chkEmpty = await PUBLIC_CHECKOUT_POST(
        new Request('http://localhost:3000/api/i/tok_cap_chk_12345678/checkout', {
          method: 'POST',
          headers: { origin: 'http://localhost:3000' },
        }),
        { params: Promise.resolve({ token: 'tok_cap_chk_12345678' }) }
      );
      expect(chkEmpty.status).toBe(200);
    });

    it('enforces IP burst rate limits on webhook endpoints and explicit *:read permissions on GET routes', async () => {
      // Exhaust 300/min limit for an IP via MemoryRateLimitStore
      const mem = new MemoryRateLimitStore();
      setRateLimitStoreForTests(mem);
      const headers = { 'x-real-ip': '203.0.113.55' };

      for (let i = 0; i < 300; i += 1) {
        await mem.increment(`rl:wh:dodo:${dailyIpHash('203.0.113.55')}`, 60);
        await mem.increment(`rl:wh:resend:${dailyIpHash('203.0.113.55')}`, 60);
      }

      expect(
        (
          await BILLING_WEBHOOK_POST(
            new Request('http://localhost:3000/api/billing/webhook', { method: 'POST', headers })
          )
        ).status
      ).toBe(429);
      expect(
        (
          await RESEND_WEBHOOK_POST(
            new Request('http://localhost:3000/api/webhooks/resend', { method: 'POST', headers })
          )
        ).status
      ).toBe(429);

      // Explicit *:read permission checks block unauthorized/unknown roles with 403
      resetRateLimitStoreForTests();
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'read-guard@test.local', plan: 'pro' });
      const badRoleCtx: OrgContext = { ...ws, role: 'unknown_role' as unknown as OrgRole };
      const fakeId = '00000000-0000-4000-8000-000000000001';

      const getChecks: Array<() => Promise<Response>> = [
        () => CLIENTS_GET(new Request('http://localhost:3000/api/v1/clients')),
        () => CLIENT_GET(new Request(`http://localhost:3000/api/v1/clients/${fakeId}`), { params: Promise.resolve({ id: fakeId }) }),
        () => ITEMS_GET(new Request('http://localhost:3000/api/v1/items')),
        () => ITEM_GET(new Request(`http://localhost:3000/api/v1/items/${fakeId}`), { params: Promise.resolve({ id: fakeId }) }),
        () => INVOICES_GET(new Request('http://localhost:3000/api/v1/invoices')),
        () => INVOICE_GET(new Request(`http://localhost:3000/api/v1/invoices/${fakeId}`), { params: Promise.resolve({ id: fakeId }) }),
        () => INVOICE_PDF_GET(new Request(`http://localhost:3000/api/v1/invoices/${fakeId}/pdf`), { params: Promise.resolve({ id: fakeId }) }),
        () => INVOICE_DELIVERIES_GET(new Request(`http://localhost:3000/api/v1/invoices/${fakeId}/deliveries`), { params: Promise.resolve({ id: fakeId }) }),
        () => INVOICE_NEXT_NUM_GET(new Request('http://localhost:3000/api/v1/invoices/next-number')),
        () => PROFILE_GET(new Request('http://localhost:3000/api/v1/profile')),
        () => LOGO_GET(new Request('http://localhost:3000/api/v1/logo')),
        () => TEAM_GET(new Request('http://localhost:3000/api/v1/team')),
        () => WORKSPACE_GET(new Request('http://localhost:3000/api/v1/workspace')),
      ];

      for (const invoke of getChecks) {
        vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(badRoleCtx);
        const r = await invoke();
        expect(r.status).toBe(403);
      }
    });

    it('enforces orgScope LIMIT, ar-aging SQL aggregation, taxSummary secondary-tax math, and statements post-downgrade filter', async () => {
      expect(DEFAULT_ORG_LIST_LIMIT).toBe(1000);
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'scale-stmt@test.local', plan: 'free' });
      const stmtToken = 'stmt_downgrade_filter_123456';

      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: ws.organization.id,
          name: 'Scale Client',
          statementToken: stmtToken,
        })
        .returning();

      const now = new Date();
      const [invQst, , invUnsentStatusSent, invPaidUnsent] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: ws.organization.id,
            clientId: client.id,
            invoiceNumber: 'INV-TAX-1',
            publicToken: 'tok_tax_1_abcdefghij',
            status: 'Sent',
            sentAt: now,
            issueDate: '2026-06-15',
            dueDate: '2026-06-30',
            currencyCode: 'CAD',
            currencySymbol: 'CA$',
            taxRateBps: 500,
            taxRatePpm: 50_000,
            subtotalMu: 10_000,
            taxableSubtotalMu: 10_000,
            taxTotalMu: 500,
            grandTotalMu: 11_498,
            balanceDueMu: 11_498,
            clientSnapshot: { name: 'Scale Client', address: '' },
            issuerSnapshot: {
              name: 'Co',
              ownerName: '',
              email: '',
              phone: '',
              website: '',
              address: '',
              secondaryTaxLabel: 'QST',
              secondaryTaxRate: 9.975,
            },
          },
          {
            organizationId: ws.organization.id,
            clientId: client.id,
            invoiceNumber: 'INV-SENT-OLD',
            publicToken: 'tok_sent_old_1234567',
            status: 'Sent',
            sentAt: now,
            issueDate: '2026-06-10',
            dueDate: '2026-06-25',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 5000,
            balanceDueMu: 5000,
            clientSnapshot: { name: 'Scale Client', address: '' },
          },
          {
            organizationId: ws.organization.id,
            clientId: client.id,
            invoiceNumber: 'INV-UNSENT-SENT',
            publicToken: 'tok_unsent_sent_1234',
            status: 'Sent',
            sentAt: null, // Created while Pro but never actually sent!
            issueDate: '2026-06-12',
            dueDate: '2026-06-27',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 9000,
            balanceDueMu: 9000,
            clientSnapshot: { name: 'Scale Client', address: '' },
          },
          {
            organizationId: ws.organization.id,
            clientId: client.id,
            invoiceNumber: 'INV-PAID-HIST',
            publicToken: 'tok_paid_hist_123456',
            status: 'Paid',
            sentAt: null,
            issueDate: '2026-05-01',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 2000,
            amountPaidMu: 2000,
            balanceDueMu: 0,
            clientSnapshot: { name: 'Scale Client', address: '' },
          },
        ])
        .returning();

      await dbHandle.db.insert(schema.invoiceLineItems).values({
        invoiceId: invQst.id,
        organizationId: ws.organization.id,
        position: 0,
        description: 'Consulting',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 10_000,
        discountMu: 0,
        taxable: true,
      });
      await dbHandle.db.insert(schema.payments).values({
        organizationId: ws.organization.id,
        invoiceId: invPaidUnsent.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'ar_agg_test_1',
        amountMu: 2000,
        currencyCode: 'USD',
        method: 'bank_transfer',
        status: 'succeeded',
        paidAt: now,
      });

      // Tax summary preserves exact secondary-tax calculation
      const taxRes = await buildWorkspaceTaxSummary(dbHandle.db, ws.organization.id, {
        taxYear: 2026,
        regime: 'calendar',
      });
      expect(taxRes.byCurrency.CAD.secondaryTaxCollected).toBe(9.98);
      expect(taxRes.byCurrency.CAD.primaryTaxCollected).toBe(5);

      // AR-aging SQL aggregation returns exact 30-day settled amount
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(ws);
      const agingRes = await AR_AGING_GET(new Request('http://localhost:3000/api/v1/dashboard/ar-aging'));
      expect(agingRes.status).toBe(200);
      const agingBody = await agingRes.json();
      expect(agingBody.byCurrency.USD.paidLast30DaysMu).toBe(2000);

      // Statements post-downgrade filter on Free org: keeps sentAt != null invoices, excludes unsent invoices even if Paid
      const bundle = await loadPublicStatementByToken(stmtToken);
      expect(bundle).not.toBeNull();
      expect(bundle!.openInvoices.map((i) => i.invoiceNumber)).toEqual(['INV-SENT-OLD', 'INV-TAX-1']);
      expect(bundle!.openInvoices.map((i) => i.invoiceNumber)).not.toContain(invUnsentStatusSent.invoiceNumber);
      expect(bundle!.paidInvoices.map((i) => i.invoiceNumber)).toEqual([]);
      expect(bundle!.openBalanceByCurrency.USD.balanceDueMu).toBe(5000);
    });
  });

  // =========================================================================
  // DB Migrations: 0009 up/down & 0007 down with shared providerPaymentId
  // =========================================================================
  describe('DB Migrations: 0009 scale_indexes & 0007 down safe dedupe', () => {
    it('executes 0009 down + up and 0007 down with shared (provider, provider_payment_id) rows without data loss', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'mig-m1@test.local', plan: 'pro' });

      // Roll back 0009 and re-apply 0009
      const down0009 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/rollback/0009_scale_indexes.down.sql'),
        'utf8'
      );
      await dbHandle.client.exec(down0009);

      const idxAfterDown = await dbHandle.client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'invoices_ar_cron_idx'`
      );
      expect(idxAfterDown.rows).toHaveLength(0);

      const up0009 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/0009_scale_indexes.sql'),
        'utf8'
      );
      for (const stmt of up0009.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) await dbHandle.client.exec(s);
      }
      const idxAfterUp = await dbHandle.client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
          'audit_logs_org_action_created_idx',
          'invoices_org_issue_date_idx',
          'invoices_ar_cron_idx',
          'organization_billing_customer_idx',
          'organization_email_paused_idx',
          'payments_org_status_paid_idx',
          'webhook_events_provider_received_idx'
        ) ORDER BY indexname`
      );
      expect(idxAfterUp.rows).toHaveLength(7);

      // Seed 2 invoices sharing 1 Stripe Connect providerPaymentId (multi-invoice statement checkout!)
      const [inv1, inv2] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: ws.organization.id,
            invoiceNumber: 'INV-M7-1',
            publicToken: 'tok_m7_1_abcdefghijk',
            status: 'Paid',
            issueDate: '2026-12-20',
            clientSnapshot: { name: 'M7', address: '' },
            grandTotalMu: 1000,
            amountPaidMu: 1000,
            balanceDueMu: 0,
          },
          {
            organizationId: ws.organization.id,
            invoiceNumber: 'INV-M7-2',
            publicToken: 'tok_m7_2_abcdefghijk',
            status: 'Paid',
            issueDate: '2026-12-20',
            clientSnapshot: { name: 'M7', address: '' },
            grandTotalMu: 2000,
            amountPaidMu: 2000,
            balanceDueMu: 0,
          },
        ])
        .returning();

      await dbHandle.db.insert(schema.payments).values([
        {
          organizationId: ws.organization.id,
          invoiceId: inv1.id,
          provider: 'stripe_connect',
          providerPaymentId: 'pi_shared_multi_123',
          idempotencyKey: 'sc:evt_1:' + inv1.id,
          amountMu: 1000,
          currencyCode: 'USD',
          method: 'card',
          status: 'succeeded',
        },
        {
          organizationId: ws.organization.id,
          invoiceId: inv2.id,
          provider: 'stripe_connect',
          providerPaymentId: 'pi_shared_multi_123',
          idempotencyKey: 'sc:evt_1:' + inv2.id,
          amountMu: 2000,
          currencyCode: 'USD',
          method: 'card',
          status: 'succeeded',
        },
      ]);

      // Execute 0008.down.sql then 0007.down.sql (must NOT fail on shared provider_payment_id and must preserve both payment rows!)
      const down0008 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/rollback/0008_wave1_tax_reminders_recurring.down.sql'),
        'utf8'
      );
      const down0007 = fs.readFileSync(
        path.resolve(process.cwd(), 'drizzle/rollback/0007_r2b_invoice2go_parity.down.sql'),
        'utf8'
      );
      await dbHandle.client.exec(down0008);
      await dbHandle.client.exec(down0007);

      const remainingPayments = await dbHandle.db.select().from(schema.payments);
      expect(remainingPayments).toHaveLength(2);
      expect(remainingPayments.map((p) => p.amountMu).sort()).toEqual([1000, 2000]);
    });
  });
});
