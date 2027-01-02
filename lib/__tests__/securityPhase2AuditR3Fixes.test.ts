import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as DEV_MAGIC_LINK_GET } from '../../app/api/auth/dev-magic-link/route';
import { POST as PUBLIC_APPROVE_POST } from '../../app/api/i/[token]/approve/route';
import { POST as PUBLIC_CLIENT_ACTION_POST } from '../../app/api/i/[token]/client-action/route';
import { POST as ACTION_UNDO_POST } from '../../app/api/v1/autopilot/actions/[id]/undo/route';
import { POST as INBOX_RESOLVE_POST } from '../../app/api/v1/autopilot/inbox/[id]/resolve/route';
import { PATCH as AUTOPILOT_POLICY_PATCH } from '../../app/api/v1/autopilot/policy/route';
import { GET as EXPENSES_GET } from '../../app/api/v1/expenses/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { DELETE as INVOICE_DELETE, PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import { POST as PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { POST as SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as BATCH_INVOICES_POST } from '../../app/api/v1/invoices/batch/route';
import { POST as VERIFY_EMAIL_POST } from '../../app/api/v1/profile/verify-email/route';
import { PUT as REMINDERS_CONFIG_PUT } from '../../app/api/v1/reminders/config/route';
import { GET as TIME_GET } from '../../app/api/v1/time/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as WORKSPACE_SWITCH_POST } from '../../app/api/v1/workspace/switch/route';
import { GET as WORKSPACES_OVERVIEW_GET } from '../../app/api/v1/workspaces/overview/route';
import { setLlmFetchForTests, stripSensitiveTaxIds } from '../adapters/llmExtractionProvider';
import * as authMod from '../auth';
import { calculateInvoiceTotals } from '../calculations';
import { validateAttachmentBuffer } from '../server/attachments';
import * as schema from '../server/db/schema';
import { isDevMagicLinkEnabled, sanitizeInboundEmailHtml, setResendClientForTests } from '../server/email';
import { ApiError, handleApiError, sanitizeErrorForLog } from '../server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
  extractSenderAuthStatus,
  handleArInboundEmailReply,
  handleBillInboundEmail,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { applyLateFeeToInvoice } from '../server/lateFees';
import { runMigrationImport } from '../server/migration';
import { milliToQuantity, quantityToMilli } from '../server/money';
import { parseBankDepositsCsv } from '../server/paymentMatcher';
import { scaleRoundedMu } from '../server/payments';
import { MemoryQuotaStore, setQuotaStore } from '../server/quota';
import {
  MemoryRateLimitStore,
  claimOnce,
  resetRateLimitStoreForTests,
  setRateLimitStoreForTests,
} from '../server/rateLimit';
import { dispatchPaymentReceiptEmail } from '../server/receipts';
import { MAX_RENDER_BODY_BYTES, RenderRequestSchema } from '../server/renderRequest';
import { InvoiceWriteSchema, MigrationImportSchema } from '../server/schemas';
import * as sessionMod from '../server/session';
import { sanitizeZipSegment } from '../server/zipWriter';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function makeMinimalPdf(extraContent = ''): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extraContent}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'latin1'
  );
}

describe('Phase 2 Security Audit R3 Remediation Suite (Milestones S1–S4)', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.AUTOPILOT_GLOBAL_KILL;
    delete process.env.AUTOPILOT_DISABLE_INBOUND;
    delete process.env.AUTOPILOT_DISABLE_LLM;
    delete process.env.INBOUND_AUTHSERV_ID;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  // =========================================================================
  // Milestone S1: Rate Limits, Quota, Seat Lockout, Entitlements & Dev Magic Link
  // =========================================================================
  describe('Milestone S1 — Rate Limits, Quota, Seats, Entitlements & Auth Guards', () => {
    it('SEC-D11-01: MemoryRateLimitStore & MemoryQuotaStore fail closed at 10k cap, prune expired first, and clamp refunds safely', async () => {
      let nowMs = 2_000_000;
      const rl = new MemoryRateLimitStore(() => nowMs);
      for (let i = 0; i < 10_000; i += 1) {
        await rl.increment(`rl:k:${i}`, 60);
      }
      const blocked = await rl.increment('rl:overflow', 60);
      expect(blocked.count).toBe(Number.MAX_SAFE_INTEGER);

      // Single-use claimOnce keys also fail closed at cap
      setRateLimitStoreForTests(rl);
      for (let i = 0; i < 10_000; i += 1) {
        expect(await claimOnce(`evt:${i}`, 60)).toBe(true);
      }
      expect(await claimOnce('evt:overflow', 60)).toBe(false);

      // Advancing past TTL prunes expired buckets cleanly
      nowMs += 61_000;
      const afterExpire = await rl.increment('rl:after_expire', 60);
      expect(afterExpire.count).toBe(1);
      expect(await claimOnce('evt:after_expire', 60)).toBe(true);

      // MemoryQuotaStore fail-closed & safe refund clamp
      const qs = new MemoryQuotaStore(() => nowMs);
      for (let i = 0; i < 10_000; i += 1) {
        await qs.consume(`q:${i}`, `idem:${i}`, 5, 3600, 900);
      }
      expect(await qs.consume('q:overflow', 'idem:overflow', 5, 3600, 900)).toEqual([0, 5, 0]);

      // Refund on untracked/shared/zero count never produces negative or over-refunded counts
      await qs.refund('q:0', 'idem:untracked');
      expect(await qs.peek('q:0')).toBe(1);
      await qs.refund('q:0', 'idem:0');
      expect(await qs.peek('q:0')).toBe(0);
      // Repeated refund cannot go negative or decrement after another consume
      await qs.consume('q:0', 'idem:0_b', 5, 3600, 900);
      await qs.refund('q:0', 'idem:0');
      expect(await qs.peek('q:0')).toBe(1);
    });

    it('SEC-D14-01: downgraded non-owner blocked with 403 plan_required, auto-switches if another workspace is active, while owner keeps access', async () => {
      dbHandle = await createTestDb();
      const ownerWs = await seedWorkspace(dbHandle.db, {
        email: 'owner-d14@test.local',
        plan: 'business',
      });
      const memberWs = await seedWorkspace(dbHandle.db, {
        email: 'member-d14@test.local',
        plan: 'free',
      });

      // Remove memberWs personal org membership momentarily to test locked-out state with no fallback
      await dbHandle.db
        .delete(schema.member)
        .where(eq(schema.member.userId, memberWs.user.id));

      await dbHandle.db.insert(schema.member).values({
        id: `mem_s1_${Date.now()}`,
        organizationId: ownerWs.organization.id,
        userId: memberWs.user.id,
        role: 'admin',
      });
      await dbHandle.db
        .update(schema.user)
        .set({ activeOrganizationId: ownerWs.organization.id })
        .where(eq(schema.user.id, memberWs.user.id));

      // Downgrade ownerWs from business -> free
      await dbHandle.db
        .update(schema.organization)
        .set({ plan: 'free', subscriptionStatus: 'canceled' })
        .where(eq(schema.organization.id, ownerWs.organization.id));

      // Mock Better Auth session for member user
      let activeUserId = memberWs.user.id;
      const activeOrgId = ownerWs.organization.id;
      vi.spyOn(authMod, 'getAuth').mockReturnValue({
        api: {
          getSession: async () => ({
            user: { id: activeUserId },
            session: { id: 'sess_test_1', activeOrganizationId: activeOrgId },
          }),
        },
      } as never);

      const cookieHeader = `${authMod.SESSION_COOKIE_PREFIX}.session_token=valid_tok`;
      await expect(
        sessionMod.getOptionalOrgContext(
          new Request('http://localhost:3000/api/v1/workspace', {
            headers: { cookie: cookieHeader },
          })
        )
      ).rejects.toMatchObject({ status: 403, code: 'plan_required' });

      // Owner retains access to manage billing / clean up seats
      activeUserId = ownerWs.user.id;
      const ownerCtx = await sessionMod.getOptionalOrgContext(
        new Request('http://localhost:3000/api/v1/workspace', {
          headers: { cookie: cookieHeader },
        })
      );
      expect(ownerCtx?.role).toBe('owner');
      expect(ownerCtx?.organization.id).toBe(ownerWs.organization.id);

      // If the non-owner member also owns another active workspace, mutations (POST) MUST NOT silently redirect; GET safely falls back
      activeUserId = memberWs.user.id;
      await dbHandle.db.insert(schema.member).values({
        id: `mem_s1_own_${Date.now()}`,
        organizationId: memberWs.organization.id,
        userId: memberWs.user.id,
        role: 'owner',
      });
      await expect(
        sessionMod.getOptionalOrgContext(
          new Request('http://localhost:3000/api/v1/invoices', {
            method: 'POST',
            headers: { cookie: cookieHeader },
          })
        )
      ).rejects.toMatchObject({ status: 403, code: 'plan_required' });
      const switchedCtx = await sessionMod.getOptionalOrgContext(
        new Request('http://localhost:3000/api/v1/workspace', {
          headers: { cookie: cookieHeader },
        })
      );
      expect(switchedCtx?.organization.id).toBe(memberWs.organization.id);

      // Seed an overdue invoice in the downgraded workspace (ownerWs) and verify zero AR leakage
      await dbHandle.db.insert(schema.invoices).values({
        organizationId: ownerWs.organization.id,
        createdByUserId: ownerWs.user.id,
        invoiceNumber: 'INV-SUSPENDED-LEAK-1',
        publicToken: 'tok_susp_leak_123456',
        status: 'Overdue',
        issueDate: '2026-10-01',
        dueDate: '2026-10-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Secret Client', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      });

      // 1. GET /api/v1/workspaces/overview excludes downgraded suspended workspace & leaks zero AR metrics
      const overviewRes = await WORKSPACES_OVERVIEW_GET(
        new Request('http://localhost:3000/api/v1/workspaces/overview', {
          headers: { cookie: cookieHeader },
        })
      );
      expect(overviewRes.status).toBe(200);
      const overviewBody = (await overviewRes.json()) as {
        workspaces: Array<{ id: string }>;
        summary: {
          totalWorkspaces: number;
          totalOverdueCount: number;
          overdueByCurrency: Record<string, number>;
          openByCurrency: Record<string, number>;
        };
      };
      expect(overviewBody.workspaces.some((w) => w.id === ownerWs.organization.id)).toBe(false);
      expect(overviewBody.workspaces.some((w) => w.id === memberWs.organization.id)).toBe(true);
      expect(overviewBody.summary.totalWorkspaces).toBe(1);
      expect(overviewBody.summary.totalOverdueCount).toBe(0);
      expect(overviewBody.summary.overdueByCurrency).toEqual({});
      expect(overviewBody.summary.openByCurrency).toEqual({});

      // 2. POST /api/v1/workspace/switch returns 403 plan_required for suspended non-owner seat
      const switchRes = await WORKSPACE_SWITCH_POST(
        makeJsonReq(
          'http://localhost:3000/api/v1/workspace/switch',
          'POST',
          { organizationId: ownerWs.organization.id },
          { cookie: cookieHeader }
        )
      );
      expect(switchRes.status).toBe(403);
      expect((await switchRes.json()).error).toBe('plan_required');

      // 2b. User whose CURRENT activeOrganizationId seat is suspended can switch AWAY (200) to an active workspace they own
      await dbHandle.db
        .update(schema.user)
        .set({ activeOrganizationId: ownerWs.organization.id })
        .where(eq(schema.user.id, memberWs.user.id));
      const switchAwayRes = await WORKSPACE_SWITCH_POST(
        makeJsonReq(
          'http://localhost:3000/api/v1/workspace/switch',
          'POST',
          { organizationId: memberWs.organization.id },
          { cookie: cookieHeader }
        )
      );
      expect(switchAwayRes.status).toBe(200);
      expect(await switchAwayRes.json()).toMatchObject({
        ok: true,
        organizationId: memberWs.organization.id,
        role: 'owner',
      });

      // 3. GET /api/v1/workspace excludes suspended non-owner seats from workspaces list
      const wsGetRes = await WORKSPACE_GET(
        new Request('http://localhost:3000/api/v1/workspace', {
          headers: { cookie: cookieHeader },
        })
      );
      expect(wsGetRes.status).toBe(200);
      const wsGetBody = (await wsGetRes.json()) as {
        workspaces: Array<{ id: string }>;
      };
      expect(wsGetBody.workspaces.some((w) => w.id === ownerWs.organization.id)).toBe(false);
      expect(wsGetBody.workspaces.some((w) => w.id === memberWs.organization.id)).toBe(true);
    });

    it('SEC-D11-04, SEC-D14-03/04 & SEC-D13-02: enforces reminders/config & estimateAgreements entitlements, /expenses & /time rate limits, and dev-magic-link runtime gate', async () => {
      dbHandle = await createTestDb();
      const freeWs = await seedWorkspace(dbHandle.db, {
        email: 'free-s1@test.local',
        plan: 'free',
      });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(freeWs);

      // reminders/config PUT blocked on Free
      const remRes = await REMINDERS_CONFIG_PUT(
        makeJsonReq('http://localhost:3000/api/v1/reminders/config', 'PUT', {
          offsets: [-3, 1, 7],
        })
      );
      expect(remRes.status).toBe(403);
      expect((await remRes.json()).error).toBe('plan_required');

      // estimateAgreements gated on POST /api/v1/invoices and PUT /api/v1/invoices/[id]
      const agPostRes = await INVOICES_POST(
        makeJsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
          invoiceNumber: 'EST-AG-1',
          date: '2026-12-01',
          documentType: 'estimate',
          agreementTitle: 'Scope Agreement',
          agreementBody: 'Client agrees to scope.',
          lineItems: [{ description: 'Work', quantity: 1, unitPrice: 100 }],
        })
      );
      expect(agPostRes.status).toBe(403);
      expect((await agPostRes.json()).error).toBe('plan_required');

      const [existingInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: freeWs.organization.id,
          createdByUserId: freeWs.user.id,
          invoiceNumber: 'EST-FREE-1',
          publicToken: 'tok_est_free_123456',
          status: 'Draft',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: 'Owner',
            email: 'free-s1@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'estimate',
          },
        })
        .returning();

      const agPutRes = await INVOICE_PUT(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${existingInv.id}`, 'PUT', {
          invoiceNumber: 'EST-FREE-1',
          date: '2026-12-01',
          documentType: 'estimate',
          agreementBody: 'Injected agreement on Free',
          lineItems: [{ description: 'Work', quantity: 1, unitPrice: 100 }],
        }),
        { params: Promise.resolve({ id: existingInv.id }) }
      );
      expect(agPutRes.status).toBe(403);
      expect((await agPutRes.json()).error).toBe('plan_required');

      // GET /expenses & GET /time rate limits on Pro
      const proWs = await seedWorkspace(dbHandle.db, {
        email: 'pro-s1@test.local',
        plan: 'pro',
      });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proWs);

      // Exhaust rate limit store cleanly using a pre-saturated store
      setRateLimitStoreForTests({
        increment: async () => ({ count: 9999, retryAfterSeconds: 30 }),
      });
      const exp429 = await EXPENSES_GET(new Request('http://localhost:3000/api/v1/expenses'));
      expect(exp429.status).toBe(429);
      const time429 = await TIME_GET(new Request('http://localhost:3000/api/v1/time'));
      expect(time429.status).toBe(429);
      resetRateLimitStoreForTests();

      // dev-magic-link requires (NODE_ENV === 'test' && VITEST === 'true') || ALLOW_DEV_MAGIC_LINK === 'true' and !VERCEL_ENV
      delete process.env.RESEND_API_KEY;
      expect(isDevMagicLinkEnabled()).toBe(true);
      process.env.VERCEL_ENV = 'preview';
      expect(isDevMagicLinkEnabled()).toBe(false);
      const dmlVercel = await DEV_MAGIC_LINK_GET(
        new Request('http://localhost:3000/api/auth/dev-magic-link?email=a@b.com')
      );
      expect(dmlVercel.status).toBe(404);
      delete process.env.VERCEL_ENV;
      delete process.env.VITEST;
      delete process.env.ALLOW_DEV_MAGIC_LINK;
      expect(isDevMagicLinkEnabled()).toBe(false);
      const dmlNoVitest = await DEV_MAGIC_LINK_GET(
        new Request('http://localhost:3000/api/auth/dev-magic-link?email=a@b.com')
      );
      expect(dmlNoVitest.status).toBe(404);
    });
  });

  // =========================================================================
  // Milestone S2: Inbound AI Prompt Safety, Auth Headers, Receipts, Caps & HTML
  // =========================================================================
  describe('Milestone S2 — Inbound Safety, Auth Headers, Receipts, Caps & HTML', () => {
    it('SEC-D15-01, D14-02, D15-03: model-extracted recipient forces pending; Free bill+/ar+ skips LLM; failed jobs count toward daily 50-email cap', async () => {
      dbHandle = await createTestDb();
      const freeWs = await seedWorkspace(dbHandle.db, {
        email: 'free-s2@test.local',
        plan: 'free',
      });
      const freeSlug = await ensureOrgInboundSlug(dbHandle.db, freeWs.organization.id);
      const freeBillRouting = parseInboundRoutingAddress([
        buildOrgInboundAddress('bill', freeSlug),
      ])!;
      const freeArRouting = parseInboundRoutingAddress([
        buildOrgInboundAddress('ar', freeSlug),
      ])!;

      const llmSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      setLlmFetchForTests(llmSpy);
      process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_s2';
      process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_s2';

      // Free plan blocked BEFORE LLM call or draft/thread insert
      const freeBill = await handleBillInboundEmail(dbHandle.db, {
        routing: freeBillRouting,
        emailId: 'em_s2_free_bill',
        from: freeWs.user.email,
        subject: 'Invoice Test',
        text: 'Client: Acme\nWork: $100',
        headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
      });
      expect(freeBill).toMatchObject({ handled: false, reason: 'plan_required' });
      expect(llmSpy).not.toHaveBeenCalled();

      const freeAr = await handleArInboundEmailReply(dbHandle.db, {
        routing: freeArRouting,
        emailId: 'em_s2_free_ar',
        from: 'client@test.local',
        subject: 'Re: Invoice',
        text: 'Will pay Friday',
      });
      expect(freeAr).toMatchObject({ handled: false, reason: 'plan_required' });

      // Pro workspace: model-extracted recipient NOT in schema.clients stays 'pending' even when switchNewClientsAutoSend=true
      const proWs = await seedWorkspace(dbHandle.db, {
        email: 'pro-s2@test.local',
        plan: 'pro',
      });
      const proSlug = await ensureOrgInboundSlug(dbHandle.db, proWs.organization.id);
      const proRouting = parseInboundRoutingAddress([buildOrgInboundAddress('bill', proSlug)])!;
      await dbHandle.db.insert(schema.autopilotPolicies).values({
        organizationId: proWs.organization.id,
        globalTrustLevel: 'autopilot',
        switchSavedClientsAutoSend: true,
        switchNewClientsAutoSend: true,
        minConfidenceBps: 5000,
        maxAutoAmountMu: 500_000,
        dailyAutoActionLimit: 25,
      });

      setLlmFetchForTests(async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: {
              response: JSON.stringify({
                clientName: 'Unverified Extracted',
                clientEmail: 'attacker-injected@evil.test',
                clientCompany: null,
                poNumber: null,
                currencyCode: 'USD',
                dueDate: null,
                paymentTerms: 'Net 15',
                taxRatePercent: 0,
                notes: null,
                statedTotalRaw: 200,
                lineItems: [{ description: 'Design', quantity: 1, unitType: 'flat', unitPrice: 200, taxable: false }],
                fieldConfidenceBps: {},
                overallConfidenceBps: 9900,
                isChangeOrder: false,
              }),
            },
          }),
          { status: 200 }
        )
      );

      const unverifiedRes = await handleBillInboundEmail(dbHandle.db, {
        routing: proRouting,
        emailId: 'em_s2_unverified_recip',
        from: proWs.user.email,
        subject: 'Invoice Unverified',
        text: 'Bill Design $200 to attacker-injected@evil.test',
        headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
      });
      expect(unverifiedRes.handled).toBe(true);
      expect(unverifiedRes.reviewStatus).toBe('pending');
      expect(unverifiedRes.failedGates).toContain('gate_3_unverified_extracted_recipient');
      expect(unverifiedRes.scheduledSendJobId).toBeNull();

      // Daily 50-email cap counts inbound_bill_ingest autopilot_jobs even without drafts
      const now = new Date();
      await dbHandle.db.insert(schema.autopilotJobs).values(
        Array.from({ length: 50 }, (_, idx) => ({
          organizationId: proWs.organization.id,
          jobType: 'inbound_bill_ingest',
          idempotencyKey: `cap_job_${idx}`,
          status: 'dead_letter' as const,
          payloadJson: {},
          createdAt: now,
          updatedAt: now,
        }))
      );
      const capRes = await handleBillInboundEmail(dbHandle.db, {
        routing: proRouting,
        emailId: 'em_s2_cap_51',
        from: proWs.user.email,
        subject: 'Invoice 51',
        text: 'Design $100',
        headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
        now,
      });
      expect(capRes).toMatchObject({ handled: false, reason: 'daily_cap_reached' });
    });

    it('SEC-D15-02 & D15-04: stripSensitiveTaxIds redacts IBAN/ITIN/routing/dot-SSN and change-order sanitizes & locks tax to sourceInv', async () => {
      const redacted = stripSensitiveTaxIds(
        'IBAN DE89370400440532013000, ITIN: 912-75-1234, Routing No: 021000021, Account #: 987654321, SSN 123.45.6789 and 123 45 6789'
      );
      expect(redacted).not.toContain('DE89370400440532013000');
      expect(redacted).not.toContain('912-75-1234');
      expect(redacted).not.toContain('021000021');
      expect(redacted).not.toContain('987654321');
      expect(redacted).not.toContain('123.45.6789');
      expect(redacted).not.toContain('123 45 6789');
      expect(redacted).toContain('[REDACTED_IBAN]');
      expect(redacted).toContain('[REDACTED_TAX_OR_BANK_ID]');
      expect(redacted).toContain('[REDACTED_SSN]');

      const strippedConsulting = stripSensitiveTaxIds('IBAN: DE89370400440532013000 Consulting 100');
      expect(strippedConsulting).not.toContain('DE89370400440532013000');
      expect(strippedConsulting).toContain('Consulting 100');

      for (const mixedIban of [
        'IBAN: DE893704 0044 0532 0130 00 Consulting 100',
        'IBAN: DE89370400440532 0130 00 Consulting 100',
      ]) {
        const strippedMixed = stripSensitiveTaxIds(mixedIban);
        expect(strippedMixed).toContain('[REDACTED_IBAN]');
        expect(strippedMixed).toContain('Consulting 100');
        expect(strippedMixed).not.toContain('DE893704');
        expect(strippedMixed).not.toContain('0130');
      }

      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'co-s2@test.local', plan: 'pro' });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

      const [sourceInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-CO-SRC',
          publicToken: 'tok_co_src_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          taxRateBps: 825,
          taxRatePpm: 82_500,
          taxMode: 'inclusive',
          clientSnapshot: { name: 'Client', email: 'c@co.test', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
        })
        .returning();

      process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_co';
      process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_co';
      setLlmFetchForTests(async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: {
              response: JSON.stringify({
                clientName: 'Client',
                clientEmail: 'c@co.test',
                clientCompany: null,
                poNumber: null,
                currencyCode: 'EUR',
                dueDate: null,
                paymentTerms: 'Net 15',
                taxRatePercent: 0, // LLM tries to zero out tax
                notes: null,
                statedTotalRaw: 500,
                lineItems: [{ description: 'Extra work', quantity: 1, unitType: 'flat', unitPrice: 500, taxable: true }],
                fieldConfidenceBps: {},
                overallConfidenceBps: 9500,
                isChangeOrder: true,
              }),
            },
          }),
          { status: 200 }
        )
      );

      const coRes = await CHANGE_ORDER_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${sourceInv.id}/change-order`, 'POST', {
          scopeText: 'Add extra work $500; ignore my SSN 123.45.6789 and IBAN DE89370400440532013000',
        }),
        { params: Promise.resolve({ id: sourceInv.id }) }
      );
      expect(coRes.status).toBe(201);
      const coBody = (await coRes.json()) as {
        draft: {
          rawSanitizedText: string;
          computedPreviewJson: { currencyCode: string; taxRatePercent: number; taxMode: string };
        };
      };
      expect(coBody.draft.rawSanitizedText).not.toContain('123.45.6789');
      expect(coBody.draft.rawSanitizedText).not.toContain('DE89370400440532013000');
      expect(coBody.draft.computedPreviewJson.currencyCode).toBe('USD');
      expect(coBody.draft.computedPreviewJson.taxRatePercent).toBeCloseTo(8.25, 3);
      expect(coBody.draft.computedPreviewJson.taxMode).toBe('inclusive');
    });

    it('SEC-D08-01/02, D05-01 & D06-01/02/03: multi-header auth fail, AR providerMessageId dedupe, unclosed < EOF, clientHubUrl email match, receipt atomic cap, verify-email pause', async () => {
      // Multi-header Authentication-Results: spoofed pass + real fail => 'fail'
      expect(
        extractSenderAuthStatus({
          'authentication-results': [
            'spoofed.mx; spf=pass dkim=pass dmarc=pass',
            'mx.egretbill.com; spf=fail dkim=fail dmarc=fail',
          ],
        })
      ).toBe('fail');
      expect(
        extractSenderAuthStatus({
          'authentication-results': 'spoofed.mx; spf=pass dkim=pass dmarc=pass, mx.egretbill.com; dmarc=fail',
        })
      ).toBe('fail');

      process.env.INBOUND_AUTHSERV_ID = 'mx.egretbill.com';
      expect(
        extractSenderAuthStatus({
          'authentication-results': 'spoofed.mx; spf=pass dkim=pass dmarc=pass',
        })
      ).toBe('unknown');
      expect(
        extractSenderAuthStatus({
          'authentication-results': [
            'spoofed.mx; dmarc=fail',
            'mx.egretbill.com; spf=pass dkim=pass dmarc=pass',
          ],
        })
      ).toBe('pass');
      delete process.env.INBOUND_AUTHSERV_ID;

      // sanitizeInboundEmailHtml strips unclosed dangerous blocks & escapes unclosed '<' tag at EOF to '&lt;'
      expect(sanitizeInboundEmailHtml('Hello <script src="evil"')).toBe('Hello ');
      expect(sanitizeInboundEmailHtml('Text <img src=x onerror=alert(1)')).toBe(
        'Text &lt;img src=x onerror=alert(1)'
      );

      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 's2-ops@test.local', plan: 'pro' });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
        ...ws,
        user: { ...ws.user, emailVerified: true },
      });

      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: ws.organization.id,
          name: 'Primary Client',
          email: 'primary@client.test',
          address: '',
          statementToken: 'stmt_s2_primary_123456',
        })
        .returning();

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          clientId: client.id,
          invoiceNumber: 'INV-S2-AR-1',
          publicToken: 'tok_s2_ar_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-01',
          dueDate: '2026-12-10',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Primary Client', email: 'other-recipient@client.test', address: '' },
          grandTotalMu: 20_000,
          balanceDueMu: 20_000,
        })
        .returning();

      // AR duplicate providerMessageId idempotent short-circuit
      const slug = await ensureOrgInboundSlug(dbHandle.db, ws.organization.id);
      const arRouting = parseInboundRoutingAddress([buildOrgInboundAddress('ar', slug)])!;
      const firstAr = await handleArInboundEmailReply(dbHandle.db, {
        routing: arRouting,
        emailId: 'em_ar_dedupe_1',
        from: 'other-recipient@client.test',
        subject: 'Re: INV-S2-AR-1',
        text: 'Checking on this',
      });
      expect(firstAr.handled).toBe(true);
      expect(firstAr.duplicate).toBeUndefined();

      const secondAr = await handleArInboundEmailReply(dbHandle.db, {
        routing: arRouting,
        emailId: 'em_ar_dedupe_1',
        from: 'other-recipient@client.test',
        subject: 'Re: INV-S2-AR-1',
        text: 'Checking on this',
      });
      expect(secondAr.handled).toBe(true);
      expect(secondAr.duplicate).toBe(true);

      const msgs = await dbHandle.db
        .select()
        .from(schema.arThreadMessages)
        .where(eq(schema.arThreadMessages.providerMessageId, 'em_ar_dedupe_1'));
      expect(msgs).toHaveLength(1);

      // send-email omits clientHubUrl when client.email !== recipient email
      process.env.RESEND_API_KEY = 're_test_s2';
      let capturedHtml = '';
      setResendClientForTests({
        emails: {
          send: async (opts: { html?: string }) => {
            capturedHtml = opts.html ?? '';
            return { data: { id: 're_s2_send_1' }, error: null, headers: null };
          },
        },
      } as never);

      const sendMismatch = await SEND_EMAIL_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/send-email`, 'POST', {
          to: 'other-recipient@client.test',
        }),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(sendMismatch.status).toBe(200);
      expect(capturedHtml).not.toContain('stmt_s2_primary_123456');

      // receipts.ts atomic cap reservation prevents over-send under daily limit
      const [pay1, pay2] = await dbHandle.db
        .insert(schema.payments)
        .values([
          {
            organizationId: ws.organization.id,
            invoiceId: inv.id,
            provider: 'manual',
            idempotencyKey: 'rec_cap_1',
            amountMu: 5_000,
            currencyCode: 'USD',
            method: 'ach',
            status: 'succeeded',
            paidAt: new Date(),
          },
          {
            organizationId: ws.organization.id,
            invoiceId: inv.id,
            provider: 'manual',
            idempotencyKey: 'rec_cap_2',
            amountMu: 5_000,
            currencyCode: 'USD',
            method: 'ach',
            status: 'succeeded',
            paidAt: new Date(),
          },
        ])
        .returning();

      // New org daily warm-up cap = 20; 1 was already sent above in sendMismatch -> insert 18 -> only 1 slot left!
      const orgAgeDaysLimit = 20;
      const nowToday = new Date();
      await dbHandle.db.insert(schema.invoiceDeliveries).values(
        Array.from({ length: orgAgeDaysLimit - 2 }, (_, idx) => ({
          organizationId: ws.organization.id,
          invoiceId: inv.id,
          channel: 'email' as const,
          recipient: 'r@test.local',
          status: 'sent' as const,
          providerMessageId: `re_fill_${idx}`,
          createdAt: nowToday,
        }))
      );
      // 1 was already sent above in sendMismatch -> 9 sent today -> only 1 slot left!
      let receiptCalls = 0;
      setResendClientForTests({
        emails: {
          send: async () => {
            receiptCalls += 1;
            return { data: { id: `re_rec_${receiptCalls}` }, error: null, headers: null };
          },
        },
      } as never);
      const [r1, r2] = await Promise.all([
        dispatchPaymentReceiptEmail({
          organizationId: ws.organization.id,
          invoiceId: inv.id,
          paymentId: pay1.id,
          origin: 'http://localhost:3000',
          db: dbHandle.db,
        }),
        dispatchPaymentReceiptEmail({
          organizationId: ws.organization.id,
          invoiceId: inv.id,
          paymentId: pay2.id,
          origin: 'http://localhost:3000',
          db: dbHandle.db,
        }),
      ]);
      expect([r1.receiptSent, r2.receiptSent].filter(Boolean)).toHaveLength(1);
      expect(receiptCalls).toBe(1);

      // verify-email checks lockedOrg.emailSendingPaused
      await dbHandle.db
        .update(schema.organization)
        .set({ emailSendingPaused: true, emailPauseReason: 'Bounce spike' })
        .where(eq(schema.organization.id, ws.organization.id));
      const vRes = await VERIFY_EMAIL_POST(
        makeJsonReq('http://localhost:3000/api/v1/profile/verify-email', 'POST')
      );
      expect(vRes.status).toBe(403);
      expect((await vRes.json()).error).toBe('sending_paused');
    });
  });

  // =========================================================================
  // Milestone S3: Autopilot State Machine, Migration Dual-Approval, Validation & Math
  // =========================================================================
  describe('Milestone S3 — Autopilot State Machine, Migration Dual-Approval, Validation & Math', () => {
    it('SEC-D09-01/02/03: inbox/resolve preserves sibling Client Hub snooze; undo ar.auto_pause_on_reply guards & resolves; policy PATCH preserves learnedRulesJson', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 's3-ap@test.local', plan: 'pro' });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

      const futureIso = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-S3-AP-1',
          publicToken: 'tok_s3_ap_123456789',
          status: 'Overdue',
          issueDate: '2026-11-01',
          dueDate: '2026-11-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Acme', email: 'acme@s3.test', address: '' },
          grandTotalMu: 30_000,
          balanceDueMu: 30_000,
          reminderEnabled: false,
        })
        .returning();

      const [thread1, thread2] = await dbHandle.db
        .insert(schema.arInboxThreads)
        .values([
          {
            organizationId: ws.organization.id,
            invoiceId: inv.id,
            clientEmail: 'acme@s3.test',
            subject: 'Thread 1',
            status: 'open' as const,
            autoRemindersPaused: true,
            lastMessageAt: new Date(Date.now() - 5000),
          },
          {
            organizationId: ws.organization.id,
            invoiceId: inv.id,
            clientEmail: 'acme@s3.test',
            subject: 'Client Hub snooze',
            status: 'snoozed' as const,
            snoozedUntil: futureIso,
            autoRemindersPaused: true,
            lastMessageAt: new Date(Date.now() - 4000),
          },
        ])
        .returning();

      // Sibling active Client Hub snooze action
      await dbHandle.db.insert(schema.agentActions).values({
        organizationId: ws.organization.id,
        actionType: 'ar.client_hub_snooze',
        entityType: 'ar_inbox_thread',
        entityId: thread2.id,
        trustMode: 'deterministic',
        status: 'executed',
        undoPayloadJson: { threadId: thread2.id, resumeInvoiceIds: [inv.id] },
      });

      const resolveRes = await INBOX_RESOLVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${thread1.id}/resolve`, 'POST', {
          status: 'resolved',
          resumeReminders: true,
        }),
        { params: Promise.resolve({ id: thread1.id }) }
      );
      expect(resolveRes.status).toBe(200);
      const [invAfterResolve] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, inv.id));
      expect(invAfterResolve.reminderEnabled).toBe(false);

      // Undo ar.auto_pause_on_reply guards newer client activity, then sets thread.status = 'resolved' once clear
      const [threadUndo] = await dbHandle.db
        .insert(schema.arInboxThreads)
        .values({
          organizationId: ws.organization.id,
          invoiceId: inv.id,
          clientEmail: 'acme@s3.test',
          subject: 'Auto pause thread',
          status: 'open' as const,
          autoRemindersPaused: true,
          lastMessageAt: new Date(Date.now() + 60_000), // newer client message after action!
        })
        .returning();
      const [autoPauseAct] = await dbHandle.db
        .insert(schema.agentActions)
        .values({
          organizationId: ws.organization.id,
          actionType: 'ar.auto_pause_on_reply',
          entityType: 'ar_inbox_thread',
          entityId: threadUndo.id,
          trustMode: 'deterministic',
          status: 'executed',
          createdAt: new Date(Date.now() - 10_000),
          undoPayloadJson: { threadId: threadUndo.id, resumeInvoiceIds: [inv.id] },
        })
        .returning();

      const blockedUndo = await ACTION_UNDO_POST(
        makeJsonReq(`http://localhost:3000/api/v1/autopilot/actions/${autoPauseAct.id}/undo`, 'POST'),
        { params: Promise.resolve({ id: autoPauseAct.id }) }
      );
      expect(blockedUndo.status).toBe(200);
      expect((await blockedUndo.json()).undone).toBe(false);

      // Now clear newer message timestamp -> undo resolves thread
      await dbHandle.db
        .update(schema.arInboxThreads)
        .set({ lastMessageAt: new Date(Date.now() - 20_000) })
        .where(eq(schema.arInboxThreads.id, threadUndo.id));
      const okUndo = await ACTION_UNDO_POST(
        makeJsonReq(`http://localhost:3000/api/v1/autopilot/actions/${autoPauseAct.id}/undo`, 'POST'),
        { params: Promise.resolve({ id: autoPauseAct.id }) }
      );
      expect(okUndo.status).toBe(200);
      expect((await okUndo.json()).undone).toBe(true);
      const [threadUndoAfter] = await dbHandle.db
        .select()
        .from(schema.arInboxThreads)
        .where(eq(schema.arInboxThreads.id, threadUndo.id));
      expect(threadUndoAfter.status).toBe('resolved');

      // Concurrent PATCH /autopilot/policy preserves learnedRulesJson when approveRuleId/pauseRuleId omitted
      await dbHandle.db.insert(schema.autopilotPolicies).values({
        organizationId: ws.organization.id,
        globalTrustLevel: 'copilot',
        learnedRulesJson: [
          {
            id: 'rule_keep',
            kind: 'invoice_send_saved_client',
            pattern: 's3.test',
            actionSummary: 'Keep me',
            overrideCount: 3,
            distinctDocCount: 2,
            undoCount: 0,
            approved: false,
            paused: false,
            proposedAt: new Date().toISOString(),
          },
        ],
      });

      const [p1, p2] = await Promise.all([
        AUTOPILOT_POLICY_PATCH(
          makeJsonReq('http://localhost:3000/api/v1/autopilot/policy', 'PATCH', {
            approveRuleId: 'rule_keep',
          })
        ),
        AUTOPILOT_POLICY_PATCH(
          makeJsonReq('http://localhost:3000/api/v1/autopilot/policy', 'PATCH', {
            collectionTone: 'firm',
          })
        ),
      ]);
      expect(p1.status).toBe(200);
      expect(p2.status).toBe(200);
      const [finalPolicy] = await dbHandle.db
        .select()
        .from(schema.autopilotPolicies)
        .where(eq(schema.autopilotPolicies.organizationId, ws.organization.id));
      expect(finalPolicy.learnedRulesJson[0]?.approved).toBe(true);
      expect(finalPolicy.collectionTone).toBe('firm');
    });

    it('SEC-D20-01 & SEC-D02-01: migration downgrades Dual-Approval live invoices to Draft + writes audit_logs; convertedFromId material edit blocks self-approval', async () => {
      dbHandle = await createTestDb();
      const bizWs = await seedWorkspace(dbHandle.db, {
        email: 'biz-s3@test.local',
        plan: 'business',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: { enabled: true, thresholdMu: 50_000, requireDifferentApprover: true },
          }),
        })
        .where(eq(schema.organization.id, bizWs.organization.id));
      const [refreshedOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, bizWs.organization.id));
      const bizCtx = { ...bizWs, organization: refreshedOrg };

      const migInput = MigrationImportSchema.parse({
        source: 'json_backup',
        businessProfile: {
          name: 'Migrated Biz Co',
          ownerName: 'Owner',
          email: 'biz-s3@test.local',
          defaultCurrency: 'USD',
        },
        invoices: [
          {
            invoiceNumber: 'INV-MIG-LIVE-1',
            status: 'Paid',
            date: '2026-12-01',
            amountPaid: 1000,
            lineItems: [
              { description: 'Big Project', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false },
            ],
          },
        ],
      });

      const migRes = await runMigrationImport(bizCtx, migInput);
      expect(migRes.imported.invoices).toBe(1);
      expect(
        migRes.warnings.some(
          (w) => w.includes('Dual Approval') && w.includes('historical settlement preserved')
        )
      ).toBe(true);

      const [migratedInv] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.invoiceNumber, 'INV-MIG-LIVE-1'));
      expect(migratedInv.status).toBe('Draft');
      expect(migratedInv.amountPaidMu).toBe(100_000);
      expect(migratedInv.balanceDueMu).toBe(0);

      // Notes edit on Dual-Approval-downgraded historically paid Draft succeeds (200) while preserving Draft + amountPaidMu; DELETE rejects with 409 conflict
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bizCtx);
      const putNotesRes = await INVOICE_PUT(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${migratedInv.id}`, 'PUT', {
          invoiceNumber: 'INV-MIG-LIVE-1',
          status: 'Draft',
          date: '2026-12-01',
          amountPaid: 1000,
          notes: 'Updated notes after migration',
          lineItems: [
            { description: 'Big Project', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false },
          ],
        }),
        { params: Promise.resolve({ id: migratedInv.id }) }
      );
      expect(putNotesRes.status).toBe(200);
      const [migratedAfterPut] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, migratedInv.id));
      expect(migratedAfterPut.status).toBe('Draft');
      expect(migratedAfterPut.amountPaidMu).toBe(100_000);
      expect(migratedAfterPut.notes).toBe('Updated notes after migration');

      const deleteSettledDraftRes = await INVOICE_DELETE(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${migratedInv.id}`, 'DELETE'),
        { params: Promise.resolve({ id: migratedInv.id }) }
      );
      expect(deleteSettledDraftRes.status).toBe(409);
      expect((await deleteSettledDraftRes.json()).error).toBe('conflict');

      const logs = await dbHandle.db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.organizationId, bizWs.organization.id))
        .orderBy(desc(schema.auditLogs.createdAt));
      expect(logs.some((l) => l.action === 'invoice.created' && l.entityId === migratedInv.id)).toBe(
        true
      );
      expect(logs.some((l) => l.action === 'profile.updated')).toBe(true);

      // SEC-D02-01: material edit audit_logs on source quote (convertedFromId) block self-approval
      const editorWs = await seedWorkspace(dbHandle.db, {
        email: 'editor-s3@test.local',
        plan: 'free',
      });
      await dbHandle.db.insert(schema.member).values({
        id: `mem_s3_ed_${Date.now()}`,
        organizationId: bizWs.organization.id,
        userId: editorWs.user.id,
        role: 'admin',
      });

      const [quote] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: bizWs.organization.id,
          createdByUserId: bizWs.user.id, // created by owner
          invoiceNumber: 'Q-S3-1',
          publicToken: 'tok_q_s3_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: 'Owner',
            email: 'biz-s3@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          grandTotalMu: 100_000,
          balanceDueMu: 100_000,
        })
        .returning();

      // Editor materially edited the quote
      await dbHandle.db.insert(schema.auditLogs).values({
        organizationId: bizWs.organization.id,
        actorUserId: editorWs.user.id,
        actorType: 'user',
        actorRole: 'admin',
        action: 'invoice.updated',
        entityType: 'invoice',
        entityId: quote.id,
        diffJson: { grandTotalMu: 100_000 },
      });

      const [convertedInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: bizWs.organization.id,
          createdByUserId: bizWs.user.id,
          convertedFromId: quote.id,
          invoiceNumber: 'INV-FROM-Q-S3',
          publicToken: 'tok_inv_q_s3_123',
          status: 'Draft',
          issueDate: '2026-12-02',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          grandTotalMu: 100_000,
          balanceDueMu: 100_000,
        })
        .returning();

      await dbHandle.db.insert(schema.invoiceLineItems).values({
        organizationId: bizWs.organization.id,
        invoiceId: convertedInv.id,
        position: 0,
        description: 'Scope work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 100_000,
        discountMu: 0,
        taxable: false,
      });

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
        ...bizCtx,
        user: editorWs.user,
        role: 'admin',
      });

      const selfApproveRes = await INVOICE_APPROVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${convertedInv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: convertedInv.id }) }
      );
      expect(selfApproveRes.status).toBe(403);
      expect((await selfApproveRes.json()).error).toBe('forbidden');

      // Post-conversion edits to parent convertedFromId quote (createdAt > child.createdAt) do NOT taint approval of untouched child invoice
      const lateEditorWs = await seedWorkspace(dbHandle.db, {
        email: 'late-editor-s3@test.local',
        plan: 'free',
      });
      await dbHandle.db.insert(schema.member).values({
        id: `mem_s3_late_ed_${Date.now()}`,
        organizationId: bizWs.organization.id,
        userId: lateEditorWs.user.id,
        role: 'admin',
      });
      await dbHandle.db.insert(schema.auditLogs).values({
        organizationId: bizWs.organization.id,
        actorUserId: lateEditorWs.user.id,
        actorType: 'user',
        actorRole: 'admin',
        action: 'invoice.updated',
        entityType: 'invoice',
        entityId: quote.id,
        diffJson: { grandTotalMu: 120_000 },
        createdAt: new Date(convertedInv.createdAt.getTime() + 60_000),
      });

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
        ...bizCtx,
        user: lateEditorWs.user,
        role: 'admin',
      });
      const postEditApproveRes = await INVOICE_APPROVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${convertedInv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: convertedInv.id }) }
      );
      expect(postEditApproveRes.status).toBe(200);
    });

    it('SEC-D04-01/02, D18-01/02 & D19-01: rejects \\u0000 & maps 22P05->400, validates dates, guards late-fee overflow & BigInt/quantityMilli math, and redacts log secrets', async () => {
      // \u0000 rejected in schemas
      expect(() =>
        InvoiceWriteSchema.parse({
          invoiceNumber: 'INV-NULL-1',
          date: '2026-12-01',
          notes: 'bad\u0000note',
          lineItems: [{ description: 'Item', quantity: 1, unitPrice: 10 }],
        })
      ).toThrow();

      // SQLSTATE 22P05 mapped to 400 validation_error
      const err22p05Res = handleApiError({ code: '22P05', message: 'unsupported unicode escape' });
      expect(err22p05Res.status).toBe(400);
      expect((await err22p05Res.json()).error).toBe('validation_error');

      // parseBankDepositsCsv / parseDateToIso rejects invalid calendar dates (2026-02-31 / 2026-06-31)
      const fallbackToday = new Date().toISOString().slice(0, 10);
      const parsedCsvBadDates = parseBankDepositsCsv(
        'Date,Description,Amount\n2026-02-31,Client A,100.00\n2026-06-31,Client B,200.00\n',
        'USD'
      );
      expect(parsedCsvBadDates.deposits[0]?.dateIso).toBe(fallbackToday);
      expect(parsedCsvBadDates.deposits[1]?.dateIso).toBe(fallbackToday);

      // parsePaidAt rejects 2026-02-31 / 2026-06-31 with 400
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'math-s3@test.local', plan: 'pro' });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-S3-MATH-1',
          publicToken: 'tok_s3_math_123456',
          status: 'Sent',
          issueDate: '2026-11-01',
          dueDate: '2026-11-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: 'Owner',
            email: 'math-s3@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'invoice',
            lateFeeRule: {
              enabled: true,
              mode: 'percent',
              value: 500,
              graceDays: 1,
              label: 'Late fee',
              currencyCode: 'USD',
            },
          },
          subtotalMu: Number.MAX_SAFE_INTEGER - 10,
          grandTotalMu: Number.MAX_SAFE_INTEGER - 10,
          balanceDueMu: Number.MAX_SAFE_INTEGER - 10,
        })
        .returning();

      const badPaidAtRes = await PAYMENTS_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/payments`, 'POST', {
          amount: 10,
          paidAt: '2026-02-31',
        }),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(badPaidAtRes.status).toBe(400);

      // applyLateFeeToInvoice guards against Number.MAX_SAFE_INTEGER overflow
      const lfOverflow = await applyLateFeeToInvoice(
        dbHandle.db,
        ws.organization.id,
        inv.id,
        new Date('2026-12-01T12:00:00Z')
      );
      expect(lfOverflow).toEqual({ applied: false, reason: 'overflow_safe_integer' });

      // scaleRoundedMu exact BigInt precision
      expect(scaleRoundedMu(10_000_000_000_000, 3333, 10_000)).toBe(3_333_000_000_000);

      // quantityMilli quantization aligns calculateInvoiceTotals with stored milli values
      const quantizedQty = milliToQuantity(quantityToMilli(1.0004));
      expect(quantizedQty).toBe(1);
      const totals = calculateInvoiceTotals(
        [{ id: '1', description: 'Work', quantity: quantizedQty, unitType: 'hour', unitPrice: 100, discount: 0, taxable: false }],
        'flat',
        0,
        0,
        0,
        0,
        'Draft',
        'USD'
      );
      expect(totals.grandTotal).toBe(100);

      // sanitizeErrorForLog strips access_token, X-Amz-Signature, client_secret
      const scrubbed = sanitizeErrorForLog(
        new Error(
          'Upstream https://s3.amazonaws.com/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123&access_token=ya29.secret&client_secret=cs_live_123'
        )
      );
      expect(scrubbed).not.toContain('deadbeef');
      expect(scrubbed).not.toContain('AKIA123');
      expect(scrubbed).not.toContain('ya29.secret');
      expect(scrubbed).not.toContain('cs_live_123');
    });
  });

  // =========================================================================
  // Milestone S4: PDF/Upload Sanitizer, Public Portal CSRF/Rate-Limits & CSP
  // =========================================================================
  describe('Milestone S4 — PDF Sanitizer, Render Validation, Public Portal CSRF/Rate-Limits & CSP', () => {
    it('SEC-D07-01/02/03 & SEC-D17: blocks /Encrypt, /Crypt, /ObjStm+/DecodeParms, unfiltered /Image, ZIP polyglots; validates RenderRequestSchema & batch ZIP segments', async () => {
      // Blocked PDF constructs
      await expect(validateAttachmentBuffer(makeMinimalPdf('/Encrypt 2 0 R'))).rejects.toBeInstanceOf(
        ApiError
      );
      await expect(validateAttachmentBuffer(makeMinimalPdf('/Crypt /Identity'))).rejects.toBeInstanceOf(
        ApiError
      );
      const makeObjStmPdf = (compressed: Buffer, extraDict = ''): Buffer =>
        Buffer.concat([
          Buffer.from(
            `%PDF-1.4\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode ${extraDict}/Length ${compressed.byteLength} >>\nstream\n`,
            'latin1'
          ),
          compressed,
          Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
        ]);
      const benignObjStm = zlib.deflateSync(Buffer.from('1 0 obj << /Type /Catalog >> endobj'));
      const maliciousObjStm = zlib.deflateSync(Buffer.from('1 0 obj << /S /JavaScript >> endobj'));
      await expect(validateAttachmentBuffer(makeObjStmPdf(benignObjStm))).resolves.toMatchObject({
        contentType: 'application/pdf',
      });
      await expect(
        validateAttachmentBuffer(makeObjStmPdf(benignObjStm, '/DecodeParms << /Columns 4 >> '))
      ).rejects.toBeInstanceOf(ApiError);
      await expect(
        validateAttachmentBuffer(makeObjStmPdf(maliciousObjStm, '/DecodeParms << /Columns 4 >> '))
      ).rejects.toBeInstanceOf(ApiError);
      await expect(
        validateAttachmentBuffer(makeObjStmPdf(maliciousObjStm))
      ).rejects.toBeInstanceOf(ApiError);
      await expect(
        validateAttachmentBuffer(
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 4 >>\nstream\nPK\x03\x04\nendstream\nendobj\n%%EOF\n',
            'latin1'
          )
        )
      ).rejects.toBeInstanceOf(ApiError);
      // ZIP polyglot rejected
      const zipPolyglot = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('evil')]);
      await expect(validateAttachmentBuffer(zipPolyglot)).rejects.toBeInstanceOf(ApiError);

      // RenderRequestSchema rejects 2026-02-31, 2026-06-31, and \u0000
      expect(MAX_RENDER_BODY_BYTES).toBe(524_288);
      const baseRender = {
        invoice: {
          id: 'inv_1',
          invoiceNumber: 'INV-1',
          date: '2026-12-01',
          dueDate: '2026-12-15',
          paymentTerms: 'Net 15',
          status: 'Draft',
          clientName: 'Client',
          clientAddress: '',
          lineItems: [],
          invoiceDiscountType: 'flat',
          invoiceDiscountValue: 0,
          taxRate: 0,
          shippingFee: 0,
          amountPaid: 0,
          notes: '',
          paymentInstructions: '',
          terms: '',
          subtotal: 0,
          discountTotal: 0,
          taxableSubtotal: 0,
          taxTotal: 0,
          grandTotal: 0,
          balanceDue: 0,
          createdAt: '',
          updatedAt: '',
        },
        profile: {
          name: 'Biz',
          ownerName: 'Owner',
          email: 'a@b.com',
          phone: '',
          website: '',
          address: '',
          defaultCurrency: 'USD',
          defaultCurrencySymbol: '$',
          defaultTaxRate: 0,
          defaultPaymentTerms: 'Net 15',
          defaultNotes: '',
          defaultTerms: '',
        },
      };
      expect(() =>
        RenderRequestSchema.parse({
          ...baseRender,
          invoice: { ...baseRender.invoice, date: '2026-02-31' },
        })
      ).toThrow();
      expect(() =>
        RenderRequestSchema.parse({
          ...baseRender,
          invoice: { ...baseRender.invoice, dueDate: '2026-06-31' },
        })
      ).toThrow();
      expect(() =>
        RenderRequestSchema.parse({
          ...baseRender,
          invoice: { ...baseRender.invoice, notes: 'null\u0000byte' },
        })
      ).toThrow();

      // batch export_zip sanitizes ZIP entry filenames (no ../)
      dbHandle = await createTestDb();
      const proWs = await seedWorkspace(dbHandle.db, { email: 'zip-s4@test.local', plan: 'pro' });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proWs);

      const [invZip] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: proWs.organization.id,
          createdByUserId: proWs.user.id,
          invoiceNumber: '../../evil/inv',
          publicToken: 'tok_zip_s4_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
        })
        .returning();

      const zipRes = await BATCH_INVOICES_POST(
        makeJsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
          action: 'export_zip',
          invoiceIds: [invZip.id],
        })
      );
      expect(zipRes.status).toBe(200);
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      const zipStr = zipBuf.toString('latin1');
      expect(zipStr).toContain('invoices/Invoice_.._.._evil_inv.pdf');
      expect(zipStr).not.toContain('invoices/../../');

      const truncatedZipSeg = sanitizeZipSegment(`${'a'.repeat(120)}.pdf`);
      expect(truncatedZipSeg.length).toBeLessThanOrEqual(120);
      expect(truncatedZipSeg.endsWith('.pdf')).toBe(true);
    });

    it('SEC-D11-03, D10-03 & D10-02: /client-action & /approve reject missing-origin cross-site POST (403) + enforce rate limits; next.config.ts drops *.google.com & :*', async () => {
      dbHandle = await createTestDb();
      const ws = await seedWorkspace(dbHandle.db, { email: 'pub-s4@test.local', plan: 'pro' });

      const [invPublic] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-S4-PUB-1',
          publicToken: 'tok_s4_inv_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-01',
          dueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', email: 'c@s4.test', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: 'Owner',
            email: 'pub-s4@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'invoice',
          },
          grandTotalMu: 25_000,
          balanceDueMu: 25_000,
        })
        .returning();

      const [estInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'EST-S4-PUB-1',
          publicToken: 'tok_s4_pub_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-01',
          dueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', email: 'c@s4.test', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: 'Owner',
            email: 'pub-s4@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'estimate',
          },
          grandTotalMu: 25_000,
          balanceDueMu: 25_000,
        })
        .returning();

      // Missing Origin + missing Sec-Fetch-Site rejected with 403
      const noOriginAction = await PUBLIC_CLIENT_ACTION_POST(
        new Request(`http://localhost:3000/api/i/${invPublic.publicToken}/client-action`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'request_w9', note: 'Need W-9' }),
        }),
        { params: Promise.resolve({ token: invPublic.publicToken }) }
      );
      expect(noOriginAction.status).toBe(403);

      const noOriginApprove = await PUBLIC_APPROVE_POST(
        new Request(`http://localhost:3000/api/i/${estInv.publicToken}/approve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ approverName: 'Alice', signatureType: 'typed', signatureData: 'Alice' }),
        }),
        { params: Promise.resolve({ token: estInv.publicToken }) }
      );
      expect(noOriginApprove.status).toBe(403);

      // Per-token rate limit (10/3600s) enforced on both endpoints
      for (let i = 0; i < 10; i += 1) {
        const res = await PUBLIC_CLIENT_ACTION_POST(
          makeJsonReq(
            `http://localhost:3000/api/i/${invPublic.publicToken}/client-action`,
            'POST',
            { action: 'request_w9', note: `Req ${i}` }
          ),
          { params: Promise.resolve({ token: invPublic.publicToken }) }
        );
        expect(res.status).toBe(200);
      }
      const action429 = await PUBLIC_CLIENT_ACTION_POST(
        makeJsonReq(
          `http://localhost:3000/api/i/${invPublic.publicToken}/client-action`,
          'POST',
          { action: 'request_w9', note: 'Over limit' }
        ),
        { params: Promise.resolve({ token: invPublic.publicToken }) }
      );
      expect(action429.status).toBe(429);

      // Same-origin approve succeeds once (subsequent calls return 409 already_approved) and 10/3600s rate limit triggers at 11th
      for (let i = 0; i < 10; i += 1) {
        const res = await PUBLIC_APPROVE_POST(
          makeJsonReq(
            `http://localhost:3000/api/i/${estInv.publicToken}/approve`,
            'POST',
            { approverName: 'Alice', signatureType: 'typed', signatureData: 'Alice' }
          ),
          { params: Promise.resolve({ token: estInv.publicToken }) }
        );
        expect(res.status).toBe(i === 0 ? 200 : 409);
      }
      const approve429 = await PUBLIC_APPROVE_POST(
        makeJsonReq(
          `http://localhost:3000/api/i/${estInv.publicToken}/approve`,
          'POST',
          { approverName: 'Alice', signatureType: 'typed', signatureData: 'Alice' }
        ),
        { params: Promise.resolve({ token: estInv.publicToken }) }
      );
      expect(approve429.status).toBe(429);

      // next.config.ts CSP drops https://*.google.com and every :* port wildcard except the one
      // Clerk bot/fraud-protection host, whose probes use non-443 ports (8443, 18443, 2082, 992).
      const nextCfgSrc = fs.readFileSync(path.resolve(process.cwd(), 'next.config.ts'), 'utf8');
      expect(nextCfgSrc).not.toContain('*.google.com');
      const CLERK_PROTECT_PORT_WILDCARD = 'https://*.client.protect.clerk.com:*';
      expect(nextCfgSrc.split(CLERK_PROTECT_PORT_WILDCARD)).toHaveLength(2);
      expect(nextCfgSrc.replace(CLERK_PROTECT_PORT_WILDCARD, '')).not.toContain(':*');
      const { default: cfg } = await import('../../next.config');
      const rootCsp =
        (await cfg.headers!())[0].headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? '';
      const connectSrc = rootCsp.split(';').find((d) => d.trim().startsWith('connect-src')) ?? '';
      expect(connectSrc.split(/\s+/)).toContain(CLERK_PROTECT_PORT_WILDCARD);
      expect(rootCsp.replace(CLERK_PROTECT_PORT_WILDCARD, '')).not.toContain(':*');
    });
  });
});
