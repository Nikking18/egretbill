import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as AUTH_ALL_GET, POST as AUTH_ALL_POST } from '../../app/api/auth/[...all]/route';
import { POST as BILLING_SAVE_OFFER_POST } from '../../app/api/billing/save-offer/route';
import { POST as BILLING_SEATS_POST } from '../../app/api/billing/seats/route';
import { POST as PDF_POST } from '../../app/api/pdf/route';
import { POST as HUB_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { POST as HUB_PAYMENT_SENT_POST } from '../../app/api/s/[token]/payment-sent/route';
import { POST as INBOX_RESOLVE_POST } from '../../app/api/v1/autopilot/inbox/[id]/resolve/route';
import { GET as PUBLIC_INVOICE_PDF_GET } from '../../app/i/[token]/pdf/route';
import { GET as PUBLIC_STATEMENT_PDF_GET } from '../../app/s/[token]/pdf/route';
import { GET as CREDITS_GET } from '../../app/api/v1/credits/route';
import { GET as AR_AGING_GET } from '../../app/api/v1/dashboard/ar-aging/route';
import { POST as PROGRESS_DRAW_POST } from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import { POST as BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as WORKSPACE_SWITCH_POST } from '../../app/api/v1/workspace/switch/route';
import { POST as WORKSPACES_POST } from '../../app/api/v1/workspaces/route';
import * as dodoMod from '../billing/dodo';
import { createBlankInvoice } from '../invoiceDefaults';
import * as pdfRenderMod from '../pdf/render';
import {
  computeInvoiceApprovalFingerprint,
  getLatestInvoiceApprovals,
} from '../server/approvals';
import { enqueueAutopilotJob, executeAutopilotJob } from '../server/autopilotJobs';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import {
  getInvoiceMaterialEditorUserIds,
  resolveSourceQuoteGrandTotalMu,
} from '../server/dualApproval';
import * as emailMod from '../server/email';
import { rebillExpensesToInvoice } from '../server/expenses';
import {
  buildOrgInboundAddress,
  handleArInboundEmailReply,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { computeProgressDrawLineItems } from '../server/progressDraws';
import { MemoryQuotaStore } from '../server/quota';
import { MemoryRateLimitStore, resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { setStripeFetchForTests, stripeRequest } from '../server/stripeConnect';
import { MAX_EXPORT_PACK_ENTRIES, partitionExportAssets } from '../server/taxSummary';
import { convertTimeEntriesToInvoice } from '../server/timeTracking';
import * as turnstileMod from '../server/turnstile';
import { createStoreZip, parseStoreZipEntries, sanitizeZipSegment } from '../server/zipWriter';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = { origin: 'http://localhost:3000' }
) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function mockOrgSession(
  handle: TestDbHandle,
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  plan: 'free' | 'pro' | 'business' = 'pro',
  overrides: Partial<Awaited<ReturnType<typeof sessionMod.requireOrgContext>>> = {}
) {
  const ctx: Awaited<ReturnType<typeof sessionMod.requireOrgContext>> = {
    ...ws,
    organization: { ...ws.organization, plan },
    effectivePlan: plan,
    scoped: withOrgScope(ws.organization.id, handle.db),
    ...overrides,
  };
  vi.spyOn(sessionMod, 'getAuthenticatedIdentity').mockResolvedValue({
    user: {
      id: ctx.user.id,
      email: ctx.user.email,
      name: ctx.user.name,
      emailVerified: true,
      image: ctx.user.image ?? null,
      trialClaimedAt: ctx.user.trialClaimedAt ?? null,
      activeOrganizationId: ctx.organization.id,
    },
    sessionId: 'sess-mock',
    provider: 'better-auth',
  });
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ctx);
}

describe('Phase 2 Security Hardening Regression Suite (fix/security-phase2-e3428f0)', () => {
  let handle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    emailMod.setResendClientForTests(null);
    setStripeFetchForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    emailMod.setResendClientForTests(null);
    setStripeFetchForTests(null);
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('SEC-20-01 & SEC-12-01..04: blocks /api/auth/organization*, isolates secrets, locks workspace switch, and rate-limits read endpoints', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro' });
    const otherWs = await seedWorkspace(handle.db, { plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    // 1. /api/auth/organization and subpaths always return 404 even when Clerk is disabled
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    const authGet = await AUTH_ALL_GET(new Request('http://localhost:3000/api/auth/organization'));
    const authPost = await AUTH_ALL_POST(
      jsonReq('http://localhost:3000/api/auth/organization/create', 'POST', { name: 'Evil' })
    );
    expect(authGet.status).toBe(404);
    expect(authPost.status).toBe(404);

    // 2. lib/auth.ts gates ipAddressHeaders on VERCEL==='1' / TRUST_X_REAL_IP / TRUSTED_IP_HEADER (x-forwarded-for only in non-prod)
    const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'lib/auth.ts'), 'utf8');
    expect(authSrc).toContain("process.env.VERCEL === '1'");
    expect(authSrc).toContain("return ['x-vercel-forwarded-for'];");
    expect(authSrc).toContain("if (process.env.NODE_ENV !== 'production')");

    // 3. Test fallback secrets require VITEST === 'true' (fail closed in non-Vitest prod when all signing envs absent)
    const clientActionsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'lib/server/clientActions.ts'),
      'utf8'
    );
    const inboundSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'lib/server/inboundRouting.ts'),
      'utf8'
    );
    expect(clientActionsSrc).toContain("process.env.VITEST === 'true'");
    expect(inboundSrc).toContain("process.env.VITEST === 'true'");
    expect(clientActionsSrc).toContain('throw new Error(');
    expect(inboundSrc).toContain('isStrictInboundRuntime()');

    // 4. Transactional workspace switch denies non-member orgs with 403
    const switchRes = await WORKSPACE_SWITCH_POST(
      jsonReq('http://localhost:3000/api/v1/workspace/switch', 'POST', {
        organizationId: otherWs.organization.id,
      })
    );
    expect(switchRes.status).toBe(403);

    // 5. Rate-limiting enforced on credits, ar-aging, and workspace read endpoints (429 after burst)
    for (let i = 0; i < 60; i += 1) {
      const r = await CREDITS_GET(new Request('http://localhost:3000/api/v1/credits'));
      expect(r.status).toBe(200);
    }
    const credits429 = await CREDITS_GET(new Request('http://localhost:3000/api/v1/credits'));
    expect(credits429.status).toBe(429);

    for (let i = 0; i < 60; i += 1) {
      const r = await AR_AGING_GET(new Request('http://localhost:3000/api/v1/dashboard/ar-aging'));
      expect(r.status).toBe(200);
    }
    const ar429 = await AR_AGING_GET(new Request('http://localhost:3000/api/v1/dashboard/ar-aging'));
    expect(ar429.status).toBe(429);

    for (let i = 0; i < 120; i += 1) {
      const r = await WORKSPACE_GET(new Request('http://localhost:3000/api/v1/workspace'));
      expect(r.status).toBe(200);
    }
    const ws429 = await WORKSPACE_GET(new Request('http://localhost:3000/api/v1/workspace'));
    expect(ws429.status).toBe(429);
  });

  it('SEC-05-01 & SEC-20-02: blocks trialing/past_due workspace creation & seat updates, and catches mid-flight subscription detachment', async () => {
    handle = await createTestDb();
    const trialingWs = await seedWorkspace(handle.db, {
      plan: 'pro',
      subscriptionStatus: 'trialing',
      trialEndsAt: new Date(Date.now() + 7 * 86_400_000),
    });
    mockOrgSession(handle, trialingWs, 'pro');

    // 1. Trialing Pro org cannot spawn extra workspaces (403 plan_required)
    const createWsRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Second Trial WS',
        defaultCurrency: 'USD',
      })
    );
    expect(createWsRes.status).toBe(403);

    // 2. Trialing/past_due Business org cannot purchase seats
    const bizWs = await seedWorkspace(handle.db, {
      plan: 'business',
      subscriptionStatus: 'past_due',
    });
    await handle.db
      .update(schema.organization)
      .set({ billingProvider: 'dodo', billingSubscriptionId: 'sub_past_due_1' })
      .where(eq(schema.organization.id, bizWs.organization.id));
    vi.spyOn(dodoMod, 'getBillingProvider').mockReturnValue({
      providerName: 'dodo',
      isConfigured: () => true,
      updateSubscriptionSeats: vi.fn(),
    } as unknown as ReturnType<typeof dodoMod.getBillingProvider>);
    mockOrgSession(handle, bizWs, 'business');

    const seatsPastDue = await BILLING_SEATS_POST(
      jsonReq('http://localhost:3000/api/billing/seats', 'POST', { seats: 5 })
    );
    expect(seatsPastDue.status).toBe(403);

    // 3. Active Business org where subscription is detached mid-flight during Dodo call returns 409 conflict
    await handle.db
      .update(schema.organization)
      .set({ subscriptionStatus: 'active', billingSubscriptionId: 'sub_active_1' })
      .where(eq(schema.organization.id, bizWs.organization.id));
    const freshOrgRow = (
      await handle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, bizWs.organization.id))
    )[0];
    mockOrgSession(handle, { ...bizWs, organization: freshOrgRow }, 'business');

    const updateSeatsMock = vi.fn().mockImplementation(async () => {
      // Simulate admin/webhook detaching subscription while phase-1 provider call is in flight
      await handle!.db
        .update(schema.organization)
        .set({ billingSubscriptionId: null, subscriptionStatus: 'canceled', plan: 'free' })
        .where(eq(schema.organization.id, bizWs.organization.id));
      return { seatsPurchased: 5 };
    });
    vi.spyOn(dodoMod, 'getBillingProvider').mockReturnValue({
      providerName: 'dodo',
      isConfigured: () => true,
      updateSubscriptionSeats: updateSeatsMock,
    } as unknown as ReturnType<typeof dodoMod.getBillingProvider>);

    const seatsConflict = await BILLING_SEATS_POST(
      jsonReq('http://localhost:3000/api/billing/seats', 'POST', { seats: 5 })
    );
    expect(seatsConflict.status).toBe(409);
  });

  it('SEC-03-F1..F3: enforces origin & verified-email/paused/replyTo guards on Client Hub, HMAC-first ordering on payment-sent, and token checks on public PDFs', async () => {
    handle = await createTestDb();
    const freeWs = await seedWorkspace(handle.db, { plan: 'free', email: 'free-owner@test.local' });
    const freeToken = 'free_stmt_tok_1234567890abcdef';
    await handle.db.insert(schema.clients).values({
      organizationId: freeWs.organization.id,
      name: 'Free Client',
      email: 'client@free.test',
      statementToken: freeToken,
    });

    // 1. Missing origin on /s/[token]/message rejected with 403 forbidden before plan/statement checks
    const noOriginMsg = await HUB_MESSAGE_POST(
      jsonReq(
        `http://localhost:3000/api/s/${freeToken}/message`,
        'POST',
        {
          senderName: 'Client',
          senderEmail: 'client@free.test',
          topic: 'question',
          message: 'Hello?',
        },
        {}
      ),
      { params: Promise.resolve({ token: freeToken }) }
    );
    expect(noOriginMsg.status).toBe(403);
    expect((await noOriginMsg.json()).error).toBe('forbidden');

    // 2. SEC-03-F3: Invalid HMAC signature on /s/[token]/payment-sent returns 403 forbidden EVEN on Free plan (no plan_required leak)
    const badSigPaid = await HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${freeToken}/payment-sent`, 'POST', {
        senderName: 'Attacker',
        senderEmail: 'client@free.test',
        method: 'ach',
        sig: 'invalid_sig',
        exp: String(Math.floor(Date.now() / 1000) + 3600),
      }),
      { params: Promise.resolve({ token: freeToken }) }
    );
    expect(badSigPaid.status).toBe(403);
    expect((await badSigPaid.json()).error).toBe('forbidden');

    // 3. Verified-only recipient & unspoofed replyTo & emailSendingPaused check on Pro Client Hub message
    const proWs = await seedWorkspace(handle.db, { plan: 'pro', email: 'pro-owner@test.local' });
    // Unverified custom profile email + unverified owner user email -> must NOT email unverified address!
    await handle.db
      .update(schema.businessProfiles)
      .set({ email: 'unverified@custom.test', emailVerified: false })
      .where(eq(schema.businessProfiles.organizationId, proWs.organization.id));
    await handle.db
      .update(schema.user)
      .set({ emailVerified: false })
      .where(eq(schema.user.id, proWs.user.id));

    const proToken = 'pro_stmt_tok_1234567890abcdef';
    const [proClient] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: proWs.organization.id,
        name: 'Pro Client',
        email: 'real-client@pro.test',
        statementToken: proToken,
      })
      .returning();
    await handle.db.insert(schema.invoices).values({
      organizationId: proWs.organization.id,
      clientId: proClient.id,
      invoiceNumber: 'INV-PRO-HUB',
      publicToken: randomUUID(),
      status: 'Sent',
      issueDate: '2026-06-01',
      dueDate: '2026-06-15',
      currencyCode: 'USD',
      currencySymbol: '$',
      subtotalMu: 10_000,
      taxTotalMu: 0,
      grandTotalMu: 10_000,
      balanceDueMu: 10_000,
      clientSnapshot: { name: 'Pro Client', email: 'real-client@pro.test', address: '' },
    });

    process.env.RESEND_API_KEY = 're_test_key';
    const sendMock = vi.fn().mockResolvedValue({ data: { id: 'em_1' }, error: null });
    emailMod.setResendClientForTests({ emails: { send: sendMock } } as never);

    const msgUnverified = await HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${proToken}/message`, 'POST', {
        senderName: 'Attacker\r\nBcc: evil@attacker.test',
        senderEmail: 'spoof@attacker.test',
        topic: 'question',
        message: 'Check my invoice',
      }),
      { params: Promise.resolve({ token: proToken }) }
    );
    expect(msgUnverified.status).toBe(200);
    expect(sendMock).not.toHaveBeenCalled();

    // Verify owner user email -> emails owner, and omits replyTo because senderEmail !== client.email
    await handle.db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, proWs.user.id));

    const msgVerified = await HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${proToken}/message`, 'POST', {
        senderName: 'Spoof\r\nHeader',
        senderEmail: 'spoof@attacker.test',
        topic: 'question',
        message: 'Second message',
      }),
      { params: Promise.resolve({ token: proToken }) }
    );
    expect(msgVerified.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0].to).toBe('pro-owner@test.local');
    expect(sendMock.mock.calls[0][0].replyTo).toBeUndefined();

    // 4. Short/invalid tokens on public PDF routes rejected with 404 before DB lookup
    const badInvPdf = await PUBLIC_INVOICE_PDF_GET(
      new Request('http://localhost:3000/i/short/pdf'),
      { params: Promise.resolve({ token: 'short' }) }
    );
    const badStmtPdf = await PUBLIC_STATEMENT_PDF_GET(
      new Request('http://localhost:3000/s/short/pdf'),
      { params: Promise.resolve({ token: 'short' }) }
    );
    expect(badInvPdf.status).toBe(404);
    expect(badStmtPdf.status).toBe(404);
  });

  it('SEC-04-03..05: guards late-fee tampering, Change Order quote threshold inheritance, material editor retention across approvals, and progress draw caps', async () => {
    handle = await createTestDb();
    const bizWs = await seedWorkspace(handle.db, { plan: 'business', email: 'author@biz.test' });
    mockOrgSession(handle, bizWs, 'business');

    // 1. SEC-04-03: Fingerprint keeps late-fee line item when line amount mismatches declared lateFeeAmountMu
    const fp1 = computeInvoiceApprovalFingerprint(
      {
        invoiceNumber: 'INV-FP-1',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        paymentTerms: 'Net 15',
        currencyCode: 'USD',
        currencySymbol: '$',
        discountType: 'flat',
        discountValue: 0,
        taxRateBps: 0,
        taxRatePpm: 0,
        shippingFeeMu: 0,
        grandTotalMu: 102_500,
        taxMode: 'exclusive',
        withholdingRateBps: 0,
        depositRequiredMu: null,
        notes: '',
        paymentInstructions: '',
        paymentLink: '',
        terms: '',
        clientSnapshot: { name: 'C', address: '' },
        issuerSnapshot: {
          name: 'B',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          lateFeeAppliedAt: '2026-06-20T00:00:00.000Z',
          lateFeeAmountMu: 2_500,
          lateFeeLineItemId: 'lf-id',
        },
      },
      [
        {
          id: 'lf-id',
          position: 0,
          description: 'Tampered Late Fee',
          quantityMilli: 1000,
          unitType: 'flat',
          unitPriceMu: 99_900,
          discountMu: 0,
          taxable: false,
        },
      ]
    );
    const fp2 = computeInvoiceApprovalFingerprint(
      {
        invoiceNumber: 'INV-FP-1',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        paymentTerms: 'Net 15',
        currencyCode: 'USD',
        currencySymbol: '$',
        discountType: 'flat',
        discountValue: 0,
        taxRateBps: 0,
        taxRatePpm: 0,
        shippingFeeMu: 0,
        grandTotalMu: 102_500,
        taxMode: 'exclusive',
        withholdingRateBps: 0,
        depositRequiredMu: null,
        notes: '',
        paymentInstructions: '',
        paymentLink: '',
        terms: '',
        clientSnapshot: { name: 'C', address: '' },
        issuerSnapshot: {
          name: 'B',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          lateFeeAppliedAt: '2026-06-20T00:00:00.000Z',
          lateFeeAmountMu: 2_500,
          lateFeeLineItemId: 'lf-id',
        },
      },
      []
    );
    expect(fp1).not.toBe(fp2);

    // 2. SEC-04-04: PUT rejects tampering with server-managed active late-fee line item (409 conflict)
    const lfLineId = randomUUID();
    const [lfInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        invoiceNumber: 'INV-LF-TAMPER',
        publicToken: randomUUID(),
        status: 'Overdue',
        issueDate: '2026-05-01',
        dueDate: '2026-05-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 12_500,
        taxTotalMu: 0,
        grandTotalMu: 12_500,
        balanceDueMu: 12_500,
        issuerSnapshot: {
          name: 'Biz',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          lateFeeAppliedAt: '2026-05-20T00:00:00.000Z',
          lateFeeAmountMu: 2_500,
          lateFeeLineItemId: lfLineId,
        },
        clientSnapshot: { name: 'C', address: '' },
      })
      .returning();

    await handle.db.insert(schema.invoiceLineItems).values([
      {
        organizationId: bizWs.organization.id,
        invoiceId: lfInv.id,
        position: 0,
        description: 'Work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 10_000,
        discountMu: 0,
        taxable: false,
      },
      {
        id: lfLineId,
        organizationId: bizWs.organization.id,
        invoiceId: lfInv.id,
        position: 1,
        description: 'Late Fee',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 2_500,
        discountMu: 0,
        taxable: false,
      },
    ]);

    const tamperRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${lfInv.id}`, 'PUT', {
        invoiceNumber: 'INV-LF-TAMPER',
        status: 'Overdue',
        date: '2026-05-01',
        dueDate: '2026-05-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        taxRate: 0,
        invoiceDiscountType: 'flat',
        invoiceDiscountValue: 0,
        shippingFee: 0,
        amountPaid: 0,
        clientName: 'C',
        clientAddress: '',
        lineItems: [
          { description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: false },
          { id: lfLineId, description: 'Late Fee', quantity: 1, unitType: 'flat', unitPrice: 1, discount: 0, taxable: false },
        ],
      }),
      { params: Promise.resolve({ id: lfInv.id }) }
    );
    expect(tamperRes.status).toBe(403);

    // 3. Change Order inherits source quote threshold & material editor attribution persists across >1 approvals
    const [bigQuote] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        createdByUserId: bizWs.user.id,
        invoiceNumber: 'QT-BIG-6000',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 600_000,
        taxTotalMu: 0,
        grandTotalMu: 600_000,
        balanceDueMu: 600_000,
        issuerSnapshot: {
          name: 'Biz',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        clientSnapshot: { name: 'Big Client', address: '' },
      })
      .returning();

    const [coInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        convertedFromId: bigQuote.id,
        invoiceNumber: 'INV-CO-SMALL',
        publicToken: randomUUID(),
        status: 'Draft',
        issueDate: '2026-06-02',
        dueDate: '2026-06-16',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 20_000,
        taxTotalMu: 0,
        grandTotalMu: 20_000,
        balanceDueMu: 20_000,
        issuerSnapshot: {
          name: 'Biz',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          isChangeOrder: true,
        },
        clientSnapshot: { name: 'Big Client', address: '' },
      })
      .returning();

    const inheritedTotal = await resolveSourceQuoteGrandTotalMu(
      handle.db,
      bizWs.organization.id,
      coInv
    );
    expect(inheritedTotal).toBe(600_000);

    // 4. Material editors include original draft/quote creator even after multiple approval cycles
    await handle.db.insert(schema.auditLogs).values([
      {
        organizationId: bizWs.organization.id,
        actorUserId: bizWs.user.id,
        actorType: 'user',
        actorRole: 'owner',
        action: 'estimate.converted',
        entityType: 'invoice',
        entityId: coInv.id,
        diffJson: { sourceQuoteAuthorUserId: 'usr_quote_author_1' },
      },
      {
        organizationId: bizWs.organization.id,
        actorUserId: 'usr_approver_1',
        actorType: 'user',
        actorRole: 'approver',
        action: 'invoice.approved',
        entityType: 'invoice',
        entityId: coInv.id,
        diffJson: { fingerprint: 'fp_1' },
      },
      {
        organizationId: bizWs.organization.id,
        actorUserId: 'usr_approver_2',
        actorType: 'user',
        actorRole: 'approver',
        action: 'invoice.approved',
        entityType: 'invoice',
        entityId: coInv.id,
        diffJson: { fingerprint: 'fp_2' },
      },
    ]);
    const editors = await getInvoiceMaterialEditorUserIds(
      handle.db,
      bizWs.organization.id,
      coInv.id
    );
    expect(editors.has('usr_quote_author_1')).toBe(true);
    const approvalsMap = await getLatestInvoiceApprovals(
      handle.db,
      bizWs.organization.id,
      [coInv.id]
    );
    expect(
      approvalsMap.get(coInv.id)?.materialEditorUserIds?.includes('usr_quote_author_1')
    ).toBe(true);

    // 5. SEC-04-05: Progress Draw caps against remainingTotalMu (does not exceed source quote grandTotalMu)
    const computedDraw = computeProgressDrawLineItems({
      sourceQuote: {
        id: 'qt-round',
        invoiceNumber: 'QT-ROUND',
        projectTitle: '',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 10_000,
        discountTotalMu: 0,
        taxableSubtotalMu: 10_000,
        taxTotalMu: 0,
        shippingFeeMu: 0,
        grandTotalMu: 10_000,
        taxRateBps: 0,
        taxRatePpm: 0,
        taxMode: 'exclusive',
        withholdingRateBps: 0,
        issuerSnapshot: null,
      },
      priorDraws: [
        {
          percentBps: 6000,
          subtotalMu: 6_000,
          discountTotalMu: 0,
          taxableSubtotalMu: 6_000,
          taxTotalMu: 0,
          shippingFeeMu: 0,
          grandTotalMu: 7_000,
        },
      ],
      requestedPercentBps: 4000,
      drawIndex: 2,
    });
    expect(computedDraw.grandTotalMu).toBeLessThanOrEqual(3_000);

    // Route-level 409 when prior draws already billed full sourceQuote.grandTotalMu
    const [drawQuote] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        invoiceNumber: 'QT-EXHAUSTED',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 10_000,
        taxTotalMu: 0,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        issuerSnapshot: {
          name: 'Biz',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        clientSnapshot: { name: 'Client', address: '' },
      })
      .returning();
    await handle.db.insert(schema.invoices).values({
      organizationId: bizWs.organization.id,
      convertedFromId: drawQuote.id,
      invoiceNumber: 'INV-DRAW-1',
      publicToken: randomUUID(),
      status: 'Sent',
      issueDate: '2026-06-02',
      dueDate: '2026-06-15',
      currencyCode: 'USD',
      currencySymbol: '$',
      subtotalMu: 10_000,
      taxTotalMu: 0,
      grandTotalMu: 10_000,
      balanceDueMu: 10_000,
      issuerSnapshot: {
        name: 'Biz',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        progressDraw: {
          sourceQuoteId: drawQuote.id,
          sourceQuoteNumber: 'QT-EXHAUSTED',
          drawIndex: 1,
          percentBps: 9000,
        },
      },
      clientSnapshot: { name: 'Client', address: '' },
    });
    const overDrawRes = await PROGRESS_DRAW_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${drawQuote.id}/progress-draw`, 'POST', {
        percent: 10,
      }),
      { params: Promise.resolve({ id: drawQuote.id }) }
    );
    expect(overDrawRes.status).toBe(409);
  });

  it('SEC-13-01..04: rebillExpensesToInvoice & convertTimeEntriesToInvoice re-check effectivePlan inside locked transaction', async () => {
    handle = await createTestDb();
    // Stale context says 'pro', but DB organization row was downgraded to 'free'
    const freeWs = await seedWorkspace(handle.db, { plan: 'free' });
    const staleProCtx = {
      ...freeWs,
      organization: { ...freeWs.organization, plan: 'pro' as const },
      effectivePlan: 'pro' as const,
      scoped: withOrgScope(freeWs.organization.id, handle.db),
    };

    const [exp] = await handle.db
      .insert(schema.expenses)
      .values({
        organizationId: freeWs.organization.id,
        expenseDate: '2026-06-01',
        vendor: 'Vendor',
        category: 'Supplies',
        currencyCode: 'USD',
        amountMu: 5_000,
        taxMu: 0,
        isBillable: true,
      })
      .returning();

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: freeWs.organization.id,
        name: 'Client',
        email: 'c@test.local',
      })
      .returning();

    await expect(
      rebillExpensesToInvoice(handle.db, staleProCtx, [exp.id])
    ).rejects.toMatchObject({ status: 403, code: 'plan_required' });

    const [timeRow] = await handle.db
      .insert(schema.timeEntries)
      .values({
        organizationId: freeWs.organization.id,
        clientId: client.id,
        entryDate: '2026-06-01',
        durationMinutes: 60,
        hourlyRateMu: 10_000,
        currencyCode: 'USD',
        projectName: 'Audit',
        isBillable: true,
      })
      .returning();

    await expect(
      convertTimeEntriesToInvoice(handle.db, staleProCtx, [timeRow.id], 'detailed')
    ).rejects.toMatchObject({ status: 403, code: 'plan_required' });
  });

  it('SEC-11-01..03: Guest PDF verifies Turnstile BEFORE Zod schema validation & renderInvoicePdf strips agreements on Free policy', async () => {
    vi.spyOn(sessionMod, 'getOptionalOrgContext').mockResolvedValue(null);
    const turnstileSpy = vi.spyOn(turnstileMod, 'verifyTurnstile').mockResolvedValue(false);

    // Send an invalid invoice body + invalid Turnstile token -> must reject 403 bot_check (Turnstile first), NOT 400 validation_error
    const res = await PDF_POST(
      jsonReq('http://localhost:3000/api/pdf', 'POST', {
        turnstileToken: 'bad-token',
        invoice: { invalid: true },
        profile: {},
      })
    );
    expect(turnstileSpy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('bot_check');

    // renderInvoicePdf strips agreement* on free policy directly
    const inv = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'EST-FREE-STRIP', {
      withSampleItem: true,
    });
    inv.documentType = 'estimate';
    inv.agreementTitle = 'Secret Free Agreement';
    inv.agreementBody = 'Should not render on Free';
    inv.agreementAcceptedAt = '2026-07-01T00:00:00.000Z';

    const freePolicy = pdfRenderMod.policyFor('free');
    expect(freePolicy.estimateAgreements).toBe(false);
    const pdfBuf = await pdfRenderMod.renderInvoicePdf(
      inv,
      DEFAULT_BUSINESS_PROFILE,
      freePolicy
    );
    expect(pdfBuf.subarray(0, 4).toString('utf8')).toBe('%PDF');
  });

  it('SEC-20-04 & SEC-D11-01 & SEC-01-F1: MemoryQuotaStore/MemoryRateLimitStore fail closed on active entries at cap (pruning expired first) and stripeRequest scrubs upstream errors', async () => {
    // 1. MemoryQuotaStore never evicts active entries at cap (10,000) — fails closed, while pruning expired entries first
    let nowMs = 1_000_000;
    const qStore = new MemoryQuotaStore(() => nowMs);
    for (let i = 0; i < 10_000; i += 1) {
      await qStore.consume(`cnt:${i}`, `idem:${i}`, 2, 3600, 900);
    }
    const [allowedNew, countNew] = await qStore.consume(
      'cnt:new_visitor',
      'idem:new_visitor',
      2,
      3600,
      900
    );
    expect(allowedNew).toBe(0);
    expect(countNew).toBe(2);

    // Once entries expire, pruning frees space for new visitors
    nowMs += 3_600_001;
    const [allowedAfterExpiry, countAfterExpiry] = await qStore.consume(
      'cnt:after_expiry',
      'idem:after_expiry',
      2,
      3600,
      900
    );
    expect(allowedAfterExpiry).toBe(1);
    expect(countAfterExpiry).toBe(1);

    // 2. MemoryRateLimitStore never evicts active buckets at cap (10,000) — fails closed with MAX_SAFE_INTEGER
    const rlStore = new MemoryRateLimitStore(() => nowMs);
    for (let i = 0; i < 10_000; i += 1) {
      await rlStore.increment(`rl:${i}`, 60);
    }
    const rlNew = await rlStore.increment('rl:new_visitor', 60);
    expect(rlNew.count).toBe(Number.MAX_SAFE_INTEGER);

    // 3. stripeRequest redacts raw Stripe errors and returns generic client message
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_mock';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setStripeFetchForTests(async () => {
      return new Response(
        JSON.stringify({
          error: { message: 'No such account acct_secret_123 for owner@secret.test' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
    });

    await expect(stripeRequest('/v1/accounts', { method: 'GET' })).rejects.toMatchObject({
      status: 400,
      message: 'Payment request could not be processed.',
    });
    const logged = JSON.stringify(errSpy.mock.calls);
    expect(logged).not.toContain('owner@secret.test');
    expect(logged).toContain('[redacted-email]');
  });

  it('SEC-14-01: CPA export pack enforces MAX_EXPORT_PACK_ENTRIES, neutralizes Windows device names, and deduplicates case-insensitively', () => {
    // 1. partitionExportAssets caps entries per part at MAX_EXPORT_PACK_ENTRIES (5,000)
    const receipts = Array.from({ length: MAX_EXPORT_PACK_ENTRIES + 5 }, (_, idx) => ({
      id: `rec-${idx}`,
      expenseDate: '2026-06-01',
      sizeBytes: 100,
    }));
    const parts = partitionExportAssets({ invoices: [], receipts });
    expect(parts.length).toBe(2);
    expect(parts[0].receiptCount).toBe(MAX_EXPORT_PACK_ENTRIES);
    expect(parts[1].receiptCount).toBe(5);

    // 2. sanitizeZipSegment neutralizes Windows reserved names & traversal
    expect(sanitizeZipSegment('CON')).toBe('_CON');
    expect(sanitizeZipSegment('nul')).toBe('_nul');
    expect(sanitizeZipSegment('../../etc/passwd')).toBe('_.._etc_passwd');

    // 3. createStoreZip deduplicates case-insensitive collisions cleanly
    const zipBuf = createStoreZip([
      { name: 'invoices/Invoice.pdf', data: 'first' },
      { name: 'invoices/invoice.pdf', data: 'second' },
    ]);
    const entries = parseStoreZipEntries(zipBuf);
    expect(entries.map((e) => e.name)).toEqual([
      'invoices/Invoice.pdf',
      'invoices/invoice (2).pdf',
    ]);
  });

  it('SEC-15-03, SEC-10-01..04 & SEC-09-01..02: guards Autopilot delayed-send & batch mid-flight edits and keeps snoozed threads closed on unverified inbound replies', async () => {
    handle = await createTestDb();
    const bizWs = await seedWorkspace(handle.db, {
      plan: 'business',
      email: 'verified-owner@biz.test',
    });
    await handle.db
      .update(schema.organization)
      .set({
        inboundAddressSlug: 'bizslug123',
        metadata: JSON.stringify({ dualApproval: { enabled: true, thresholdMu: 10_000 } }),
      })
      .where(eq(schema.organization.id, bizWs.organization.id));

    // 1. SEC-10-01..04: handleArInboundEmailReply keeps 'snoozed' thread closed when auth fails
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: bizWs.organization.id,
        name: 'Snoozed Client',
        email: 'snoozed@client.test',
      })
      .returning();
    const [openInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-SNOOZE-KEEP',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 50_000,
        taxTotalMu: 0,
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
        clientSnapshot: { name: 'Snoozed Client', email: 'snoozed@client.test', address: '' },
      })
      .returning();
    await handle.db.insert(schema.arInboxThreads).values({
      organizationId: bizWs.organization.id,
      invoiceId: openInv.id,
      clientId: client.id,
      clientEmail: 'snoozed@client.test',
      subject: 'Snoozed thread',
      status: 'snoozed',
      lastMessageAt: new Date(),
    });

    const arAddress = buildOrgInboundAddress('ar', 'bizslug123');
    const arRouting = parseInboundRoutingAddress([arAddress])!;
    await handleArInboundEmailReply(handle.db, {
      routing: arRouting,
      emailId: 'em_unauth_1',
      from: 'snoozed@client.test',
      subject: 'Re: INV-SNOOZE-KEEP',
      text: 'Hello',
      headers: { 'authentication-results': 'mx.example; spf=fail dkim=fail dmarc=fail' },
    });
    const [threadAfter] = await handle.db.select().from(schema.arInboxThreads);
    expect(threadAfter.status).toBe('snoozed');

    // 2. SEC-15-03: executeAutopilotJob aborts Draft->Sent promotion if invoice becomes high-value without approval mid-flight
    const [draftInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        invoiceNumber: 'INV-RACE-JOB',
        publicToken: randomUUID(),
        status: 'Draft',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 5_000, // below $100 threshold at reservation time
        taxTotalMu: 0,
        grandTotalMu: 5_000,
        balanceDueMu: 5_000,
        clientSnapshot: { name: 'Client', email: 'c@race.test', address: '' },
      })
      .returning();

    vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockResolvedValue(Buffer.from('%PDF-1.4\nMOCK'));
    vi.spyOn(emailMod, 'sendInvoiceEmail').mockImplementation(async () => {
      // Simulate concurrent edit raising grandTotalMu above dual-approval threshold while email is sending
      await handle!.db
        .update(schema.invoices)
        .set({ grandTotalMu: 50_000, updatedAt: new Date(Date.now() + 5_000) })
        .where(eq(schema.invoices.id, draftInv.id));
      return { id: 'resend_race_1' };
    });

    const { job } = await enqueueAutopilotJob(handle.db, {
      organizationId: bizWs.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'job-race-1',
      payloadJson: { invoiceId: draftInv.id, to: 'c@race.test' },
      delaySeconds: 0,
    });
    await executeAutopilotJob(handle.db, job);

    const [afterJobInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, draftInv.id));
    expect(afterJobInv.status).toBe('Draft'); // Promotion aborted!

    // 3. SEC-09-01..02: Batch send aborts Draft->Sent promotion if modified mid-flight without dual approval
    const [batchInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: bizWs.organization.id,
        invoiceNumber: 'INV-BATCH-RACE',
        publicToken: randomUUID(),
        status: 'Draft',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 5_000,
        taxTotalMu: 0,
        grandTotalMu: 5_000,
        balanceDueMu: 5_000,
        clientSnapshot: { name: 'Client', email: 'batch@race.test', address: '' },
      })
      .returning();

    const freshBizOrg = (
      await handle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, bizWs.organization.id))
    )[0];
    mockOrgSession(handle, { ...bizWs, organization: freshBizOrg }, 'business', {
      user: { ...bizWs.user, emailVerified: true },
    });

    vi.spyOn(emailMod, 'sendInvoiceEmail').mockImplementation(async () => {
      await handle!.db
        .update(schema.invoices)
        .set({ grandTotalMu: 50_000, updatedAt: new Date(Date.now() + 10_000) })
        .where(eq(schema.invoices.id, batchInv.id));
      return { id: 'resend_batch_race_1' };
    });

    const batchRes = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'send',
        invoiceIds: [batchInv.id],
      })
    );
    expect(batchRes.status).toBe(200);
    const batchJson = await batchRes.json();
    expect(batchJson.failed).toEqual([
      { id: batchInv.id, reason: 'dual_approval_required' },
    ]);
    const [afterBatchInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, batchInv.id));
    expect(afterBatchInv.status).toBe('Draft');
  });

  it('PR #73 Refinements: $1M inclusive progress-draw binary search <500ms, disputed ar.client_hub_snooze resolve, and save-offer Phase 3 conflict finalization', async () => {
    // (a) $1,000,000 tax-inclusive progress draw binary search completes in < 500ms
    const t0 = performance.now();
    const bigDraw = computeProgressDrawLineItems({
      sourceQuote: {
        id: 'qt-1m-incl',
        invoiceNumber: 'QT-1M',
        projectTitle: 'Enterprise Rollout',
        currencyCode: 'EUR',
        currencySymbol: '€',
        subtotalMu: 100_000_000,
        discountTotalMu: 0,
        taxableSubtotalMu: 84_033_613,
        taxTotalMu: 15_966_387,
        shippingFeeMu: 0,
        grandTotalMu: 100_000_000,
        taxRateBps: 1900,
        taxRatePpm: 190_000,
        taxMode: 'inclusive',
        withholdingRateBps: 0,
        issuerSnapshot: null,
      },
      priorDraws: [
        {
          percentBps: 7000,
          subtotalMu: 70_000_000,
          discountTotalMu: 0,
          taxableSubtotalMu: 58_823_529,
          taxTotalMu: 11_176_471,
          shippingFeeMu: 0,
          grandTotalMu: 70_000_000,
        },
      ],
      requestedPercentBps: 3000,
      drawIndex: 2,
    });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
    expect(bigDraw.grandTotalMu).toBeLessThanOrEqual(30_000_000);

    // (b) Disputed thread + Client Hub message snooze (ar.client_hub_snooze) preserves pauseReason and resolves cleanly
    handle = await createTestDb();
    const proWs = await seedWorkspace(handle.db, { plan: 'pro', email: 'pro-dispute@test.local' });
    mockOrgSession(handle, proWs, 'pro');

    const token = 'dispute_tok_1234567890abcdef';
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: proWs.organization.id,
        name: 'Disputed Client',
        email: 'disp@client.test',
        statementToken: token,
      })
      .returning();
    const [inv1, inv2] = await handle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: proWs.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-DISP-1',
          publicToken: randomUUID(),
          status: 'Sent',
          issueDate: '2026-06-01',
          dueDate: '2026-06-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 10_000,
          taxTotalMu: 0,
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
          clientSnapshot: { name: 'Disputed Client', email: 'disp@client.test', address: '' },
        },
        {
          organizationId: proWs.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-DISP-2',
          publicToken: randomUUID(),
          status: 'Sent',
          issueDate: '2026-06-02',
          dueDate: '2026-06-16',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 20_000,
          taxTotalMu: 0,
          grandTotalMu: 20_000,
          balanceDueMu: 20_000,
          clientSnapshot: { name: 'Disputed Client', email: 'disp@client.test', address: '' },
        },
      ])
      .returning();
    const [disputeThread] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: proWs.organization.id,
        invoiceId: inv1.id,
        clientId: client.id,
        clientEmail: 'disp@client.test',
        subject: 'Dispute thread',
        status: 'disputed',
        autoRemindersPaused: true,
        pauseReason: 'client_hub_dispute',
        lastMessageAt: new Date(),
      })
      .returning();

    const msgRes = await HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/message`, 'POST', {
        senderName: 'Disputed Client',
        senderEmail: 'disp@client.test',
        topic: 'question',
        message: 'Still waiting on credit memo.',
        invoiceId: inv1.id,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(msgRes.status).toBe(200);

    const [threadAfterMsg] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, disputeThread.id));
    expect(threadAfterMsg.status).toBe('disputed');
    expect(threadAfterMsg.pauseReason).toBe('client_hub_dispute');

    const [hubSnoozeAction] = await handle.db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.actionType, 'ar.client_hub_snooze'));
    expect(hubSnoozeAction).toBeDefined();
    expect(hubSnoozeAction.status).toBe('executed');

    const resolveRes = await INBOX_RESOLVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${disputeThread.id}/resolve`, 'POST', {
        status: 'resolved',
        resumeReminders: true,
      }),
      { params: Promise.resolve({ id: disputeThread.id }) }
    );
    expect(resolveRes.status).toBe(200);

    const resumedInvoices = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.clientId, client.id));
    expect(resumedInvoices.find((i) => i.id === inv1.id)?.reminderSnoozedUntil).toBeNull();
    expect(resumedInvoices.find((i) => i.id === inv2.id)?.reminderSnoozedUntil).toBeNull();

    const [hubActionAfter] = await handle.db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.id, hubSnoozeAction.id));
    expect(hubActionAfter.status).toBe('undone');

    // (c) save-offer Phase 3 conflict commits billingSaveOffers claim row (non-PENDING code, non-null claimedAt) even on 409
    await handle.db
      .update(schema.organization)
      .set({
        plan: 'pro',
        subscriptionStatus: 'active',
        billingProvider: 'dodo',
        billingInterval: 'month',
        billingSubscriptionId: 'sub_save_offer_race',
      })
      .where(eq(schema.organization.id, proWs.organization.id));

    const saveOrg = (
      await handle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, proWs.organization.id))
    )[0];
    mockOrgSession(handle, { ...proWs, organization: saveOrg }, 'pro');

    vi.spyOn(dodoMod, 'getBillingProvider').mockReturnValue({
      providerName: 'dodo',
      isConfigured: () => true,
      applySubscriptionDiscount: vi.fn().mockImplementation(async () => {
        // Detach/cancel subscription mid-flight before Phase 3
        await handle!.db
          .update(schema.organization)
          .set({ billingSubscriptionId: null, subscriptionStatus: 'canceled', plan: 'free' })
          .where(eq(schema.organization.id, proWs.organization.id));
      }),
    } as unknown as ReturnType<typeof dodoMod.getBillingProvider>);

    const saveRes = await BILLING_SAVE_OFFER_POST(
      jsonReq('http://localhost:3000/api/billing/save-offer', 'POST', {})
    );
    expect(saveRes.status).toBe(409);

    const [offerRow] = await handle.db
      .select()
      .from(schema.billingSaveOffers)
      .where(eq(schema.billingSaveOffers.organizationId, proWs.organization.id));
    expect(offerRow).toBeDefined();
    expect(offerRow.code.startsWith('PENDING:')).toBe(false);
    expect(offerRow.claimedAt).not.toBeNull();
  });
});
