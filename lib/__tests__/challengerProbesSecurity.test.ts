import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as STATEMENT_CHECKOUT_POST } from '../../app/api/s/[token]/checkout/route';
import { POST as PAYMENT_SENT_POST } from '../../app/api/s/[token]/payment-sent/route';
import { GET as CLIENTS_GET } from '../../app/api/v1/clients/route';
import { PATCH as EXPENSE_PATCH } from '../../app/api/v1/expenses/[id]/route';
import { GET as EXPENSES_GET } from '../../app/api/v1/expenses/route';
import { GET as INVOICES_GET } from '../../app/api/v1/invoices/route';
import { PUT as PROFILE_PUT } from '../../app/api/v1/profile/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as WORKSPACES_POST } from '../../app/api/v1/workspaces/route';
import { ClientHubPayBalanceCard } from '../../components/ClientHubPayBalanceCard';
import {
  signClientAction,
  signStatementAction,
  verifyStatementActionSig,
} from '../server/clientActions';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import { rebillExpensesToInvoice } from '../server/expenses';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { loadPublicStatementByToken } from '../server/statements';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function makeReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
  omitDefaultOrigin = false
) {
  const hdrs: Record<string, string> = {
    ...(omitDefaultOrigin ? {} : { origin: 'http://localhost:3000' }),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...headers,
  };
  return new Request(url, {
    method,
    headers: hdrs,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Gate 2 Security & Tenant Isolation Probes (R4, R5, R2)', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  describe('1. Client Hub payment-sent HMAC, Origin/CSRF, SSRF, Cross-Statement & Rate-Limit Probes (R4)', () => {
    it('rejects tampered, truncated, wrong-token, wrong-action, and expired signatures at both helper and HTTP layers', async () => {
      dbHandle = await createTestDb();
      const pro = await seedWorkspace(dbHandle.db, {
        email: 'hmac-owner@test.local',
        name: 'HMAC Owner',
        plan: 'pro',
      });

      const [clientA] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: pro.organization.id,
          name: 'Client A',
          email: 'a@client.test',
          statementToken: 'stmt_hmac_token_alpha_123456',
        })
        .returning();

      const [clientB] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: pro.organization.id,
          name: 'Client B',
          email: 'b@client.test',
          statementToken: 'stmt_hmac_token_bravo_123456',
        })
        .returning();

      await dbHandle.db.insert(schema.invoices).values([
        {
          organizationId: pro.organization.id,
          clientId: clientA.id,
          invoiceNumber: 'INV-HMAC-A1',
          publicToken: 'tok_hmac_a1_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-10',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client A', address: '' },
          grandTotalMu: 12000,
          balanceDueMu: 12000,
        },
        {
          organizationId: pro.organization.id,
          clientId: clientB.id,
          invoiceNumber: 'INV-HMAC-B1',
          publicToken: 'tok_hmac_b1_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-10',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client B', address: '' },
          grandTotalMu: 15000,
          balanceDueMu: 15000,
        },
      ]);

      const tokenA = clientA.statementToken!;
      const tokenB = clientB.statementToken!;
      const nowMs = Date.now();
      const validA = signStatementAction(tokenA, 'payment_sent', nowMs, 3600);
      const [expA, macA] = validA.split('.');

      // Helper-level boundary probes
      expect(verifyStatementActionSig(tokenA, 'payment_sent', `${expA}.${macA.slice(0, 31)}`, expA, nowMs)).toBe(false);
      expect(verifyStatementActionSig(tokenA, 'payment_sent', macA.slice(0, 16), expA, nowMs)).toBe(false);
      expect(verifyStatementActionSig(tokenA, 'payment_sent', macA, 'not-a-number', nowMs)).toBe(false);
      expect(verifyStatementActionSig(tokenB, 'payment_sent', validA, expA, nowMs)).toBe(false);
      expect(
        verifyStatementActionSig(
          tokenA,
          'payment_sent',
          signClientAction(tokenA, 'pay', nowMs, 3600),
          undefined,
          nowMs
        )
      ).toBe(false);
      expect(
        verifyStatementActionSig(
          tokenA,
          'payment_sent',
          signClientAction(tokenA, 'dispute', nowMs, 3600),
          undefined,
          nowMs
        )
      ).toBe(false);

      const badCases: Array<{ label: string; sig: string; exp: string; expectedStatus: number }> = [
        {
          label: 'tampered MAC',
          sig: `${expA}.${macA.slice(0, -1)}${macA.endsWith('0') ? '1' : '0'}`,
          exp: expA,
          expectedStatus: 403,
        },
        {
          label: 'truncated MAC (31 hex chars)',
          sig: `${expA}.${macA.slice(0, 31)}`,
          exp: expA,
          expectedStatus: 403,
        },
        {
          label: 'truncated bare MAC (16 hex chars)',
          sig: macA.slice(0, 16),
          exp: expA,
          expectedStatus: 403,
        },
        {
          label: 'wrong-token signature (tokenB sig on tokenA)',
          sig: signStatementAction(tokenB, 'payment_sent', nowMs, 3600),
          exp: expA,
          expectedStatus: 403,
        },
        {
          label: 'wrong-action signature (clientAction pay)',
          sig: signClientAction(tokenA, 'pay', nowMs, 3600),
          exp: signClientAction(tokenA, 'pay', nowMs, 3600).split('.')[0],
          expectedStatus: 403,
        },
        {
          label: 'wrong-action signature (clientAction snooze)',
          sig: signClientAction(tokenA, 'snooze', nowMs, 3600),
          exp: signClientAction(tokenA, 'snooze', nowMs, 3600).split('.')[0],
          expectedStatus: 403,
        },
        {
          label: 'expired signature',
          sig: signStatementAction(tokenA, 'payment_sent', nowMs - 180_000, 60),
          exp: signStatementAction(tokenA, 'payment_sent', nowMs - 180_000, 60).split('.')[0],
          expectedStatus: 403,
        },
        {
          label: 'mismatched exp',
          sig: validA,
          exp: String(Number(expA) + 10),
          expectedStatus: 403,
        },
      ];

      for (let i = 0; i < badCases.length; i += 1) {
        const tc = badCases[i];
        const res = await PAYMENT_SENT_POST(
          makeReq(
            `http://localhost:3000/api/s/${tokenA}/payment-sent`,
            'POST',
            {
              senderName: 'Probe Client',
              method: 'interac',
              sig: tc.sig,
              exp: tc.exp,
            },
            { 'x-forwarded-for': `198.51.100.${10 + i}` }
          ),
          { params: Promise.resolve({ token: tokenA }) }
        );
        expect(res.status, tc.label).toBe(tc.expectedStatus);
      }
    });

    it('blocks missing Origin/Referer and cross-site Sec-Fetch-Site while allowing same-origin Sec-Fetch-Site', async () => {
      dbHandle = await createTestDb();
      const pro = await seedWorkspace(dbHandle.db, {
        email: 'csrf-owner@test.local',
        name: 'CSRF Owner',
        plan: 'pro',
      });
      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: pro.organization.id,
          name: 'CSRF Client',
          email: 'csrf@client.test',
          statementToken: 'stmt_csrf_probe_token_123456',
        })
        .returning();
      await dbHandle.db.insert(schema.invoices).values({
        organizationId: pro.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-CSRF-1',
        publicToken: 'tok_csrf_1_1234567890',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-10',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'CSRF Client', address: '' },
        grandTotalMu: 10000,
        balanceDueMu: 10000,
      });

      const token = client.statementToken!;
      const signed = signStatementAction(token, 'payment_sent');
      const exp = signed.split('.')[0];

      // 1. Missing Origin AND missing Sec-Fetch-Site (even with spoofed Referer) -> 403
      const noOriginRes = await PAYMENT_SENT_POST(
        makeReq(
          `http://localhost:3000/api/s/${token}/payment-sent`,
          'POST',
          { senderName: 'No Origin', method: 'ach', sig: signed, exp },
          {
            referer: `https://www.egretbill.com/s/${token}`,
            'x-forwarded-for': '198.51.100.50',
          },
          true
        ),
        { params: Promise.resolve({ token }) }
      );
      expect(noOriginRes.status).toBe(403);

      // 2. Origin: null (sandboxed iframe / data URL) -> 403
      const nullOriginRes = await PAYMENT_SENT_POST(
        makeReq(
          `http://localhost:3000/api/s/${token}/payment-sent`,
          'POST',
          { senderName: 'Null Origin', method: 'ach', sig: signed, exp },
          { origin: 'null', 'x-forwarded-for': '198.51.100.51' },
          true
        ),
        { params: Promise.resolve({ token }) }
      );
      expect(nullOriginRes.status).toBe(403);

      // 3. Sec-Fetch-Site: cross-site without Origin -> 403
      const crossFetchRes = await PAYMENT_SENT_POST(
        makeReq(
          `http://localhost:3000/api/s/${token}/payment-sent`,
          'POST',
          { senderName: 'Cross Fetch', method: 'ach', sig: signed, exp },
          { 'sec-fetch-site': 'cross-site', 'x-forwarded-for': '198.51.100.52' },
          true
        ),
        { params: Promise.resolve({ token }) }
      );
      expect(crossFetchRes.status).toBe(403);

      // 4. Sec-Fetch-Site: same-origin without Origin -> 200
      const sameSiteFetchRes = await PAYMENT_SENT_POST(
        makeReq(
          `http://localhost:3000/api/s/${token}/payment-sent`,
          'POST',
          { senderName: 'SameOrigin Fetch', method: 'ach', sig: signed, exp },
          { 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '198.51.100.53' },
          true
        ),
        { params: Promise.resolve({ token }) }
      );
      expect(sameSiteFetchRes.status).toBe(200);
    });

    it('blocks SSRF/private-IP and XSS defaultPaymentLink values in PUT /api/v1/profile, loadPublicStatementByToken, checkout, and ClientHubPayBalanceCard', async () => {
      dbHandle = await createTestDb();
      const pro = await seedWorkspace(dbHandle.db, {
        email: 'ssrf-owner@test.local',
        name: 'SSRF Owner',
        plan: 'pro',
      });

      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: pro.organization.id,
          name: 'SSRF Client',
          email: 'ssrf@client.test',
          statementToken: 'stmt_ssrf_probe_token_123456',
        })
        .returning();

      await dbHandle.db.insert(schema.invoices).values({
        organizationId: pro.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-SSRF-1',
        publicToken: 'tok_ssrf_1_1234567890',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-10',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'SSRF Client', address: '' },
        grandTotalMu: 10000,
        balanceDueMu: 10000,
      });

      const dangerousUrls = [
        'http://127.0.0.1/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/internal',
        'http://[::1]/',
        'http://2130706433/',
        'http://127.0.0.1.nip.io/pay',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'https://user:pass@paypal.me/evil',
      ];

      for (const badUrl of dangerousUrls) {
        // 1. PUT /api/v1/profile rejects dangerous URL with 400
        vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(pro);
        const putRes = await PROFILE_PUT(
          makeReq('http://localhost:3000/api/v1/profile', 'PUT', {
            name: 'SSRF Studio',
            defaultPaymentLink: badUrl,
          })
        );
        expect(putRes.status, `PUT /api/v1/profile should reject ${badUrl}`).toBe(400);

        // 2. Even if persisted directly in DB, loadPublicStatementByToken strips it to ''
        await dbHandle.db
          .update(schema.businessProfiles)
          .set({ defaultPaymentLink: badUrl })
          .where(eq(schema.businessProfiles.organizationId, pro.organization.id));

        const bundle = await loadPublicStatementByToken(client.statementToken!);
        expect(bundle).not.toBeNull();
        expect(bundle!.statementPaymentLink, `statementPaymentLink should strip ${badUrl}`).toBe('');

        // 3. Checkout route refuses fallback (503) instead of emitting dangerous URL
        const chkRes = await STATEMENT_CHECKOUT_POST(
          makeReq(
            `http://localhost:3000/api/s/${client.statementToken}/checkout`,
            'POST',
            { currencyCode: 'USD' },
            { 'x-forwarded-for': '198.51.100.77' }
          ),
          { params: Promise.resolve({ token: client.statementToken! }) }
        );
        expect(chkRes.status).toBe(503);

        // 4. ClientHubPayBalanceCard also sanitizes prop client-side
        const cardHtml = renderToStaticMarkup(
          React.createElement(ClientHubPayBalanceCard, {
            token: client.statementToken!,
            businessName: 'SSRF Studio',
            currencyBuckets: [
              {
                currencyCode: 'USD',
                currencySymbol: '$',
                invoiceCount: 1,
                balanceDue: 100,
                balanceDueMu: 10000,
              },
            ],
            openInvoices: [{ id: '00000000-0000-4000-8000-000000000001', invoiceNumber: 'INV-SSRF-1' }],
            statementPaymentLink: badUrl,
            statementPaymentInstructions: '',
            clientHubEnabled: true,
            paymentSentSig: '1800000000.abcdef1234567890abcdef1234567890',
            paymentSentExp: '1800000000',
          })
        );
        expect(cardHtml).not.toContain('javascript:');
        expect(cardHtml).not.toContain('127.0.0.1');
        expect(cardHtml).not.toContain('169.254.169.254');
        expect(cardHtml).not.toContain('data:text/html');
      }
    });

    it('rejects cross-statement invoiceId (other org, other client, Draft/Paid/Cancelled) and hits rate limit on duplicate rapid submissions without mutating invoice.status, balanceDueMu, or payments', async () => {
      dbHandle = await createTestDb();
      const org1 = await seedWorkspace(dbHandle.db, {
        email: 'org1-stmt@test.local',
        name: 'Org 1',
        plan: 'pro',
      });
      const org2 = await seedWorkspace(dbHandle.db, {
        email: 'org2-stmt@test.local',
        name: 'Org 2',
        plan: 'pro',
      });

      const [client1, client2] = await dbHandle.db
        .insert(schema.clients)
        .values([
          {
            organizationId: org1.organization.id,
            name: 'Target Client',
            email: 'target@client.test',
            statementToken: 'stmt_target_rate_token_123456',
          },
          {
            organizationId: org1.organization.id,
            name: 'Sibling Client',
            email: 'sibling@client.test',
            statementToken: 'stmt_sibling_rate_token_12345',
          },
        ])
        .returning();

      const [org2Client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: org2.organization.id,
          name: 'Foreign Client',
          email: 'foreign@client.test',
          statementToken: 'stmt_foreign_rate_token_12345',
        })
        .returning();

      const [openInv, draftInv, paidInv, siblingInv] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: org1.organization.id,
            clientId: client1.id,
            invoiceNumber: 'INV-TARGET-OPEN',
            publicToken: 'tok_t_open_1234567890',
            status: 'Overdue',
            sentAt: new Date(),
            issueDate: '2026-12-01',
            dueDate: '2026-12-10',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Target Client', address: '' },
            grandTotalMu: 40000,
            amountPaidMu: 10000,
            balanceDueMu: 30000,
          },
          {
            organizationId: org1.organization.id,
            clientId: client1.id,
            invoiceNumber: 'INV-TARGET-DRAFT',
            publicToken: 'tok_t_draft_1234567890',
            status: 'Draft',
            issueDate: '2026-12-15',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Target Client', address: '' },
            grandTotalMu: 10000,
            balanceDueMu: 10000,
          },
          {
            organizationId: org1.organization.id,
            clientId: client1.id,
            invoiceNumber: 'INV-TARGET-PAID',
            publicToken: 'tok_t_paid_1234567890',
            status: 'Paid',
            sentAt: new Date(),
            issueDate: '2026-12-02',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Target Client', address: '' },
            grandTotalMu: 15000,
            amountPaidMu: 15000,
            balanceDueMu: 0,
          },
          {
            organizationId: org1.organization.id,
            clientId: client2.id,
            invoiceNumber: 'INV-SIBLING-OPEN',
            publicToken: 'tok_s_open_1234567890',
            status: 'Sent',
            sentAt: new Date(),
            issueDate: '2026-12-03',
            currencyCode: 'USD',
            currencySymbol: '$',
            clientSnapshot: { name: 'Sibling Client', address: '' },
            grandTotalMu: 20000,
            balanceDueMu: 20000,
          },
        ])
        .returning();

      const [foreignInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: org2.organization.id,
          clientId: org2Client.id,
          invoiceNumber: 'INV-FOREIGN-OPEN',
          publicToken: 'tok_f_open_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-03',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Foreign Client', address: '' },
          grandTotalMu: 20000,
          balanceDueMu: 20000,
        })
        .returning();

      const token = client1.statementToken!;
      const signed = signStatementAction(token, 'payment_sent');
      const exp = signed.split('.')[0];

      // Cross-statement invoiceId checks (404)
      for (const badInvId of [foreignInv.id, siblingInv.id, draftInv.id, paidInv.id]) {
        const res = await PAYMENT_SENT_POST(
          makeReq(
            `http://localhost:3000/api/s/${token}/payment-sent`,
            'POST',
            {
              senderName: 'Target Client',
              method: 'zelle',
              invoiceId: badInvId,
              sig: signed,
              exp,
            },
            { 'x-forwarded-for': '203.0.113.99' }
          ),
          { params: Promise.resolve({ token }) }
        );
        expect(res.status, `invoiceId=${badInvId} should return 404`).toBe(404);
      }

      // Duplicate rapid submissions from same IP -> 5 succeed (200), 3 hit rate limit (429)
      const burstIp = '203.0.113.200';
      const responses = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          PAYMENT_SENT_POST(
            makeReq(
              `http://localhost:3000/api/s/${token}/payment-sent`,
              'POST',
              {
                senderName: 'Target Client',
                method: 'interac',
                reference: `DUP-${idx}`,
                invoiceId: openInv.id,
                sig: signed,
                exp,
              },
              { 'x-forwarded-for': burstIp }
            ),
            { params: Promise.resolve({ token }) }
          )
        )
      );

      const statuses = responses.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(3);
      for (const r of responses.filter((res) => res.status === 429)) {
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      }

      // Critical invariant: invoice.status, amountPaidMu, balanceDueMu, and payments table are 100% untouched
      const [invAfter] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, openInv.id));
      expect(invAfter.status).toBe('Overdue');
      expect(invAfter.amountPaidMu).toBe(10000);
      expect(invAfter.balanceDueMu).toBe(30000);
      expect(invAfter.reminderSnoozedUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const paymentsRows = await dbHandle.db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.organizationId, org1.organization.id));
      expect(paymentsRows).toHaveLength(0);

      // Single AR thread reused cleanly across duplicate submissions (14-day expiring snooze)
      const threads = await dbHandle.db
        .select()
        .from(schema.arInboxThreads)
        .where(eq(schema.arInboxThreads.invoiceId, openInv.id));
      expect(threads).toHaveLength(1);
      expect(threads[0].status).toBe('snoozed');
      expect(threads[0].autoRemindersPaused).toBe(false);
      expect(threads[0].snoozedUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });

  describe('2. Self-Serve Workspaces Concurrency, RBAC, Cap & Tenant Isolation Probes (R5)', () => {
    it('serializes concurrent Promise.all workspace creations near the 10-owned-workspace cap', async () => {
      dbHandle = await createTestDb();
      const proOwner = await seedWorkspace(dbHandle.db, {
        email: 'race-owner@test.local',
        name: 'Race Owner',
        plan: 'pro',
      });

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proOwner);

      // Seed 7 more owned workspaces directly in DB -> 8 owned total (2 slots remaining before 10 cap)
      // so the concurrent Promise.all race does not hit the 10/hour per-user rate limit prematurely.
      for (let i = 2; i <= 8; i += 1) {
        const orgId = `org_race_seed_${i}`;
        await dbHandle.db.insert(schema.organization).values({
          id: orgId,
          name: `Seeded Org ${i}`,
          slug: `ws-race-seed-${i}`,
          type: 'personal',
          plan: 'free',
          subscriptionStatus: 'active',
          seatsPurchased: 1,
        });
        await dbHandle.db.insert(schema.member).values({
          id: `mem_race_seed_${i}`,
          organizationId: orgId,
          userId: proOwner.user.id,
          role: 'owner',
        });
      }

      // Fire 5 concurrent Promise.all creations racing for the last 2 slots
      const raceResponses = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          WORKSPACES_POST(
            makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
              name: `Race Org ${idx}`,
              currencyCode: idx % 2 === 0 ? 'CAD' : 'USD',
            })
          )
        )
      );

      const raceStatuses = raceResponses.map((r) => r.status);
      expect(raceStatuses.filter((s) => s === 201)).toHaveLength(2);
      expect(raceStatuses.filter((s) => s === 409)).toHaveLength(3);

      const ownedMemberships = await dbHandle.db
        .select()
        .from(schema.member)
        .where(eq(schema.member.userId, proOwner.user.id));
      expect(ownedMemberships.filter((m) => m.role === 'owner')).toHaveLength(10);
    });

    it('handles invited accountant with 12 client orgs + 1 owned Pro org, rejects Free owner bypass via switchToNew: false, and rejects invalid currencies', async () => {
      dbHandle = await createTestDb();

      // 1. Invited accountant with 12 client orgs + 1 owned Pro org -> can still create up to 10 owned total
      const accountant = await seedWorkspace(dbHandle.db, {
        email: 'acct-pro@test.local',
        name: 'Accountant Pro',
        plan: 'pro',
      });
      for (let i = 1; i <= 12; i += 1) {
        const clientOrg = await seedWorkspace(dbHandle.db, {
          email: `client-acct-${i}@test.local`,
          name: `Client Biz ${i}`,
          plan: 'business',
        });
        await dbHandle.db.insert(schema.member).values({
          id: `mem_acct_client_${i}`,
          organizationId: clientOrg.organization.id,
          userId: accountant.user.id,
          role: 'accountant',
        });
      }

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(accountant);
      for (let j = 2; j <= 10; j += 1) {
        const res = await WORKSPACES_POST(
          makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
            name: `Accountant Entity ${j}`,
            currencyCode: 'CAD',
          })
        );
        expect(res.status).toBe(201);
      }
      const eleventhRes = await WORKSPACES_POST(
        makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: 'Accountant Entity 11',
          currencyCode: 'USD',
        })
      );
      expect(eleventhRes.status).toBe(409);
      vi.restoreAllMocks();

      // 2. Free owner (and expired-trial Pro owner) cannot bypass via switchToNew: false
      const freeOwner = await seedWorkspace(dbHandle.db, {
        email: 'free-bypass@test.local',
        name: 'Free Bypass',
        plan: 'free',
      });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(freeOwner);
      const freeBypassRes = await WORKSPACES_POST(
        makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: 'Bypass Attempt',
          currencyCode: 'USD',
          switchToNew: false,
        })
      );
      expect(freeBypassRes.status).toBe(403);
      expect(((await freeBypassRes.json()) as { error: string }).error).toBe('plan_required');

      const expiredTrialOwner = await seedWorkspace(dbHandle.db, {
        email: 'expired-trial@test.local',
        name: 'Expired Trial',
        plan: 'pro',
        subscriptionStatus: 'trialing',
        trialEndsAt: new Date(Date.now() - 86_400_000),
      });
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(expiredTrialOwner);
      const expiredRes = await WORKSPACES_POST(
        makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: 'Expired Trial Org',
          currencyCode: 'USD',
          switchToNew: false,
        })
      );
      expect(expiredRes.status).toBe(403);
      expect(((await expiredRes.json()) as { error: string }).error).toBe('plan_required');

      // 3. Invalid currency codes rejected (400) using a fresh Pro owner within rate limit
      const currencyOwner = await seedWorkspace(dbHandle.db, {
        email: 'currency-val@test.local',
        name: 'Currency Val',
        plan: 'pro',
      });
      for (const badCurrency of ['', 'US', 'USDD', 'ZZZ', '123', 'USD;DROP']) {
        vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(currencyOwner);
        const badRes = await WORKSPACES_POST(
          makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
            name: 'Bad Currency Org',
            currencyCode: badCurrency,
          })
        );
        expect(badRes.status, `currencyCode=${badCurrency} should return 400`).toBe(400);
      }
    });

    it('enforces strict tenant isolation across clients, invoices, expenses, payments, Dodo billing fields, and seatsPurchased: 1', async () => {
      dbHandle = await createTestDb();
      const biz = await seedWorkspace(dbHandle.db, {
        email: 'isolation-biz@test.local',
        name: 'Isolation Biz',
        plan: 'business',
      });

      await dbHandle.db
        .update(schema.organization)
        .set({
          seatsPurchased: 6,
          billingProvider: 'dodo',
          billingInterval: 'year',
          billingCustomerId: 'cus_dodo_iso_123',
          billingSubscriptionId: 'sub_dodo_iso_123',
          billingSeatItemId: 'si_dodo_iso_123',
          stripeConnectAccountId: 'acct_iso_123',
          stripeConnectChargesEnabled: true,
        })
        .where(eq(schema.organization.id, biz.organization.id));

      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: biz.organization.id,
          name: 'Biz Only Client',
          email: 'only@biz.test',
        })
        .returning();

      const [invoice] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: biz.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-ISO-1',
          publicToken: 'tok_iso_1_1234567890',
          status: 'Paid',
          sentAt: new Date(),
          issueDate: '2026-12-05',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Biz Only Client', address: '' },
          grandTotalMu: 25000,
          amountPaidMu: 25000,
          balanceDueMu: 0,
        })
        .returning();

      await dbHandle.db.insert(schema.expenses).values({
        organizationId: biz.organization.id,
        expenseDate: '2026-12-06',
        vendor: 'Primary Cloud Vendor',
        category: 'Software & Subscriptions',
        currencyCode: 'USD',
        amountMu: 9900,
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      });

      await dbHandle.db.insert(schema.payments).values({
        organizationId: biz.organization.id,
        invoiceId: invoice.id,
        direction: 'inbound',
        status: 'succeeded',
        method: 'ach',
        idempotencyKey: 'iso-pay-1',
        currencyCode: 'USD',
        amountMu: 25000,
        paidAt: new Date('2026-12-06T12:00:00.000Z'),
      });

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(biz);
      const createRes = await WORKSPACES_POST(
        makeReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: 'Isolated CAD Branch',
          currencyCode: 'CAD',
        })
      );
      expect(createRes.status).toBe(201);
      const { workspace } = (await createRes.json()) as { workspace: { id: string } };

      const [newOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, workspace.id));

      expect(newOrg.plan).toBe('free');
      expect(newOrg.seatsPurchased).toBe(1);
      expect(newOrg.billingProvider).toBeNull();
      expect(newOrg.billingInterval).toBeNull();
      expect(newOrg.billingCustomerId).toBeNull();
      expect(newOrg.billingSubscriptionId).toBeNull();
      expect(newOrg.billingSeatItemId).toBeNull();
      expect(newOrg.stripeConnectAccountId).toBeNull();
      expect(newOrg.stripeConnectChargesEnabled).toBe(false);

      const newCtx: sessionMod.OrgContext = {
        ...biz,
        organization: newOrg,
        role: 'owner',
        effectivePlan: 'free',
        scoped: withOrgScope(newOrg.id, dbHandle.db),
      };

      // Check tenant isolation across routes and DB tables
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(newCtx);
      const clientsRes = await CLIENTS_GET(makeReq('http://localhost:3000/api/v1/clients', 'GET'));
      expect(clientsRes.status).toBe(200);
      expect(((await clientsRes.json()) as { clients: unknown[] }).clients).toHaveLength(0);

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(newCtx);
      const invoicesRes = await INVOICES_GET(makeReq('http://localhost:3000/api/v1/invoices', 'GET'));
      expect(invoicesRes.status).toBe(200);
      expect(((await invoicesRes.json()) as { invoices: unknown[] }).invoices).toHaveLength(0);

      // New workspace is Free, so expenses route gates at 403; also verify DB payments & expenses for newOrg.id are 0
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(newCtx);
      const expensesRes = await EXPENSES_GET(makeReq('http://localhost:3000/api/v1/expenses', 'GET'));
      expect(expensesRes.status).toBe(403);

      const newOrgExpenses = await dbHandle.db
        .select()
        .from(schema.expenses)
        .where(eq(schema.expenses.organizationId, newOrg.id));
      expect(newOrgExpenses).toHaveLength(0);

      const newOrgPayments = await dbHandle.db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.organizationId, newOrg.id));
      expect(newOrgPayments).toHaveLength(0);

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(newCtx);
      const wsRes = await WORKSPACE_GET(makeReq('http://localhost:3000/api/v1/workspace', 'GET'));
      expect(wsRes.status).toBe(200);
      const wsJson = (await wsRes.json()) as {
        organization: { plan: string; seatsPurchased: number; hasBillingCustomer: boolean };
        counts: { clients: number; invoices: number; items: number };
      };
      expect(wsJson.organization).toMatchObject({
        plan: 'free',
        seatsPurchased: 1,
        hasBillingCustomer: false,
      });
      expect(wsJson.counts).toMatchObject({ clients: 0, invoices: 0, items: 0 });
    });
  });

  describe('3. Rebilled Expense PATCH Locking Probes (R2, R3)', () => {
    it('rejects smuggling amount, tax, currencyCode, clientId, or isBillable alongside deductibility (409) while allowing isContractorPayment and deductibility', async () => {
      dbHandle = await createTestDb();
      const pro = await seedWorkspace(dbHandle.db, {
        email: 'rebill-owner@test.local',
        name: 'Rebill Owner',
        plan: 'pro',
      });

      const [client1, client2] = await dbHandle.db
        .insert(schema.clients)
        .values([
          { organizationId: pro.organization.id, name: 'Client One', email: 'one@test.local' },
          { organizationId: pro.organization.id, name: 'Client Two', email: 'two@test.local' },
        ])
        .returning();

      const [expense] = await dbHandle.db
        .insert(schema.expenses)
        .values({
          organizationId: pro.organization.id,
          clientId: client1.id,
          expenseDate: '2026-12-10',
          vendor: 'Subcontractor Sam',
          category: 'Travel & Meals',
          currencyCode: 'USD',
          amountMu: 20000,
          taxMu: 2000,
          isBillable: true,
          isContractorPayment: false,
          deductibility: 'yes',
        })
        .returning();

      const rebilled = await rebillExpensesToInvoice(dbHandle.db, pro, [expense.id]);
      expect(rebilled.invoiceId).toBeTruthy();

      const smugglePayloads: Array<{ label: string; body: Record<string, unknown> }> = [
        {
          label: 'smuggled amount',
          body: { deductibility: '50_meals', amount: 250 },
        },
        {
          label: 'smuggled tax',
          body: { deductibility: '50_meals', tax: 30 },
        },
        {
          label: 'smuggled currencyCode',
          body: { deductibility: 'no', currencyCode: 'CAD' },
        },
        {
          label: 'smuggled different clientId',
          body: { deductibility: '50_meals', clientId: client2.id },
        },
        {
          label: 'smuggled null clientId',
          body: { deductibility: '50_meals', clientId: null },
        },
        {
          label: 'smuggled isBillable=false',
          body: { deductibility: '50_meals', isBillable: false },
        },
      ];

      for (const tc of smugglePayloads) {
        vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(pro);
        const res = await EXPENSE_PATCH(
          makeReq(`http://localhost:3000/api/v1/expenses/${expense.id}`, 'PATCH', tc.body),
          { params: Promise.resolve({ id: expense.id }) }
        );
        expect(res.status, tc.label).toBe(409);

        // Verify transaction rolled back completely (no partial deductibility mutation)
        const [unchanged] = await dbHandle.db
          .select()
          .from(schema.expenses)
          .where(eq(schema.expenses.id, expense.id));
        expect(unchanged.deductibility).toBe('yes');
        expect(unchanged.isContractorPayment).toBe(false);
      }

      // Updating isContractorPayment and deductibility succeeds cleanly on rebilled expense
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(pro);
      const okRes = await EXPENSE_PATCH(
        makeReq(`http://localhost:3000/api/v1/expenses/${expense.id}`, 'PATCH', {
          isContractorPayment: true,
          deductibility: '50_meals',
        }),
        { params: Promise.resolve({ id: expense.id }) }
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        expense: {
          isContractorPayment: boolean;
          deductibility: string;
          deductibleAmountMu: number;
          rebilledInvoiceId: string;
          amountMu: number;
          taxMu: number;
          currencyCode: string;
          clientId: string;
          isBillable: boolean;
        };
      };
      expect(okJson.expense).toMatchObject({
        isContractorPayment: true,
        deductibility: '50_meals',
        deductibleAmountMu: 10000,
        rebilledInvoiceId: rebilled.invoiceId,
        amountMu: 20000,
        taxMu: 2000,
        currencyCode: 'USD',
        clientId: client1.id,
        isBillable: true,
      });

      // Updating deductibility to 'no' while echoing unchanged locked fields also succeeds cleanly
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(pro);
      const okEchoRes = await EXPENSE_PATCH(
        makeReq(`http://localhost:3000/api/v1/expenses/${expense.id}`, 'PATCH', {
          amount: 200,
          tax: 20,
          currencyCode: 'USD',
          clientId: client1.id,
          isBillable: true,
          isContractorPayment: false,
          deductibility: 'no',
        }),
        { params: Promise.resolve({ id: expense.id }) }
      );
      expect(okEchoRes.status).toBe(200);
      const okEchoJson = (await okEchoRes.json()) as {
        expense: {
          isContractorPayment: boolean;
          deductibility: string;
          deductibleAmountMu: number;
        };
      };
      expect(okEchoJson.expense).toMatchObject({
        isContractorPayment: false,
        deductibility: 'no',
        deductibleAmountMu: 0,
      });
    });
  });
});
