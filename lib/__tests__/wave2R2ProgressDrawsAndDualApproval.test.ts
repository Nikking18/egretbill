import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as APPROVE_INVOICE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as CONVERT_POST } from '../../app/api/v1/invoices/[id]/convert/route';
import {
  GET as PROGRESS_DRAW_GET,
  POST as PROGRESS_DRAW_POST,
} from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { POST as SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { PATCH as APPROVAL_POLICY_PATCH } from '../../app/api/v1/team/approval-policy/route';
import { enqueueAutopilotJob, executeAutopilotJob } from '../server/autopilotJobs';
import * as schema from '../server/db/schema';
import {
  DEFAULT_DUAL_APPROVAL_POLICY,
  mergeDualApprovalMetadata,
  parseDualApprovalPolicy,
  requiresDualApproval,
} from '../server/dualApproval';
import { setResendClientForTests } from '../server/email';
import {
  computeProgressDrawLineItems,
  computeProgressDrawSummary,
} from '../server/progressDraws';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

describe('Wave 2 R2: Progress / Milestone Draws & Dual Approval Guardrail', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_API_KEY = 're_test_mock_key';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('computes penny-exact 33.33% + 33.33% + 33.34% draws, mixed taxable/exempt splits, and rejects over-billing', () => {
    const quote = {
      id: 'q-1',
      invoiceNumber: 'Q-100',
      projectTitle: 'Kitchen Remodel',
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
      issuerSnapshot: {
        name: 'Builder',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        documentType: 'quote' as const,
      },
    };

    const d1 = computeProgressDrawLineItems({
      sourceQuote: quote,
      priorDraws: [],
      requestedPercentBps: 3333,
      drawIndex: 1,
      label: 'Deposit',
    });
    const d2 = computeProgressDrawLineItems({
      sourceQuote: quote,
      priorDraws: [
        {
          percentBps: 3333,
          subtotalMu: d1.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: d1.taxableSubtotalMu,
          shippingFeeMu: d1.shippingFeeMu,
        },
      ],
      requestedPercentBps: 3333,
      drawIndex: 2,
    });
    const d3 = computeProgressDrawLineItems({
      sourceQuote: quote,
      priorDraws: [
        {
          percentBps: 3333,
          subtotalMu: d1.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: d1.taxableSubtotalMu,
          shippingFeeMu: d1.shippingFeeMu,
        },
        {
          percentBps: 3333,
          subtotalMu: d2.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: d2.taxableSubtotalMu,
          shippingFeeMu: d2.shippingFeeMu,
        },
      ],
      requestedPercentBps: 3334,
      drawIndex: 3,
      label: 'Final',
    });
    expect(d1.grandTotalMu + d2.grandTotalMu + d3.grandTotalMu).toBe(10_000);

    // Mixed taxable & non-taxable emits 2 line items
    const mixed = computeProgressDrawLineItems({
      sourceQuote: {
        ...quote,
        subtotalMu: 30_000,
        taxableSubtotalMu: 10_000,
        taxTotalMu: 1_000,
        grandTotalMu: 31_000,
        taxRateBps: 1000,
        taxRatePpm: 100_000,
      },
      priorDraws: [],
      requestedPercentBps: 5000,
      drawIndex: 1,
    });
    expect(mixed.lineItems).toHaveLength(2);
    expect(mixed.taxableSubtotalMu).toBe(5_000);

    // Over-billing rejected
    expect(() =>
      computeProgressDrawLineItems({
        sourceQuote: quote,
        priorDraws: [{ percentBps: 7000, subtotalMu: 7000, discountTotalMu: 0, taxableSubtotalMu: 7000, shippingFeeMu: 0 }],
        requestedPercentBps: 4000,
        drawIndex: 2,
      })
    ).toThrow(RangeError);

    const summary = computeProgressDrawSummary(quote, []);
    expect(summary.remainingPercentBps).toBe(10_000);
    expect(summary.fullyConverted).toBe(false);
  });

  it('parses/merges dual approval metadata safely without losing unrelated keys', () => {
    expect(parseDualApprovalPolicy(null)).toEqual(DEFAULT_DUAL_APPROVAL_POLICY);
    expect(parseDualApprovalPolicy('{bad-json')).toEqual(DEFAULT_DUAL_APPROVAL_POLICY);

    const merged = mergeDualApprovalMetadata('{"otherFlag":true}', {
      enabled: true,
      thresholdMu: 100_000,
      requireDifferentApprover: true,
    });
    expect(JSON.parse(merged)).toMatchObject({ otherFlag: true });
    expect(parseDualApprovalPolicy(merged)).toEqual({
      enabled: true,
      thresholdMu: 100_000,
      requireDifferentApprover: true,
    });
    expect(requiresDualApproval(parseDualApprovalPolicy(merged), 100_000, 'invoice')).toBe(true);
    expect(requiresDualApproval(parseDualApprovalPolicy(merged), 99_999, 'invoice')).toBe(false);
    expect(requiresDualApproval(parseDualApprovalPolicy(merged), 250_000, 'quote')).toBe(false);
  });

  it('enforces quote -> 30%/40%/30% draws, blocks over-draw and conflicting full convert in PGlite', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'draws@test.local', plan: 'pro' });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);

    const [quote] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'Q-2026-01',
        publicToken: 'tok_draw_q1_abcdef',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Build Co', email: 'ap@build.test', address: '' },
        issuerSnapshot: {
          name: 'Contractor',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        subtotalMu: 100_000,
        taxableSubtotalMu: 100_000,
        grandTotalMu: 100_000,
        balanceDueMu: 100_000,
      })
      .returning();

    const draw1Res = await PROGRESS_DRAW_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ percent: 30, label: 'Deposit' }),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(draw1Res.status).toBe(201);
    const draw1 = (await draw1Res.json()) as {
      invoice: { grandTotal: number; convertedFromId: string; progressDraw: { drawIndex: number; percentBps: number } };
      summary: { billedPercentBps: number; remainingTotalMu: number };
    };
    expect(draw1.invoice.grandTotal).toBe(300);
    expect(draw1.invoice.convertedFromId).toBe(quote.id);
    expect(draw1.invoice.progressDraw).toMatchObject({ drawIndex: 1, percentBps: 3000 });
    expect(draw1.summary.remainingTotalMu).toBe(70_000);

    // Full convert blocked with 409 after a progress draw exists
    const conflictConvert = await CONVERT_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(conflictConvert.status).toBe(409);

    // 40% Draw #2
    const draw2Res = await PROGRESS_DRAW_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ percent: 40, label: 'Midpoint' }),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(draw2Res.status).toBe(201);

    // Over-draw (35% > 30% remaining) blocked with 400
    const overDrawRes = await PROGRESS_DRAW_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ percent: 35 }),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(overDrawRes.status).toBe(400);

    // Final 30% Draw #3
    const draw3Res = await PROGRESS_DRAW_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ percent: 30, label: 'Final' }),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(draw3Res.status).toBe(201);

    const getRes = await PROGRESS_DRAW_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`),
      { params: Promise.resolve({ id: quote.id }) }
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      billedPercentBps: 10_000,
      remainingPercentBps: 0,
      billedTotalMu: 100_000,
      remainingTotalMu: 0,
    });

    // Separate quote: full convert blocks progress-draw with 409
    const [quote2] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'Q-2026-02',
        publicToken: 'tok_draw_q2_abcdef',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Build Co', address: '' },
        issuerSnapshot: {
          name: 'Contractor',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        subtotalMu: 20_000,
        taxableSubtotalMu: 20_000,
        grandTotalMu: 20_000,
        balanceDueMu: 20_000,
      })
      .returning();

    const okConvert = await CONVERT_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote2.id}/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: quote2.id }) }
    );
    expect(okConvert.status).toBe(201);

    const drawAfterConvert = await PROGRESS_DRAW_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${quote2.id}/progress-draw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ percent: 50 }),
      }),
      { params: Promise.resolve({ id: quote2.id }) }
    );
    expect(drawAfterConvert.status).toBe(409);

    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, ctx.organization.id));
    expect(audits.filter((a) => a.action === 'estimate.progress_draw_created')).toHaveLength(3);
  });

  it('enforces Dual Approval policy across approve, send-email, Autopilot delayed send, and invoice mutations', async () => {
    dbHandle = await createTestDb();
    const ownerCtx = await seedWorkspace(dbHandle.db, { email: 'owner@da.test', plan: 'business' });
    const [approverUser] = await dbHandle.db
      .insert(schema.user)
      .values({
        id: 'usr_approver_b',
        name: 'Approver Bob',
        email: 'bob@da.test',
        emailVerified: true,
      })
      .returning();
    await dbHandle.db.insert(schema.member).values({
      id: 'mem_approver_b',
      organizationId: ownerCtx.organization.id,
      userId: approverUser.id,
      role: 'approver',
    });

    // Member cannot PATCH approval policy (403)
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce({
      ...ownerCtx,
      role: 'member',
    });
    const deniedPolicy = await APPROVAL_POLICY_PATCH(
      new Request('http://localhost:3000/api/v1/team/approval-policy', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ enabled: true, thresholdDollars: 1000 }),
      })
    );
    expect(deniedPolicy.status).toBe(403);

    // Owner enables Dual Approval >= $1,000, different approver required
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ownerCtx);
    const enableRes = await APPROVAL_POLICY_PATCH(
      new Request('http://localhost:3000/api/v1/team/approval-policy', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          enabled: true,
          thresholdDollars: 1000,
          requireDifferentApprover: true,
        }),
      })
    );
    expect(enableRes.status).toBe(200);

    const [updatedOrg] = await dbHandle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ownerCtx.organization.id));
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ownerCtx.organization.id));
    const ownerWithMeta = {
      ...ownerCtx,
      organization: updatedOrg,
      user: { ...ownerCtx.user, emailVerified: true },
    };
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ownerWithMeta);

    const [smallInv, bigInv] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'INV-DA-SMALL',
          publicToken: 'tok_da_small_abcdef',
          status: 'Draft',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Small Client', email: 'small@client.test', address: '' },
          issuerSnapshot: { name: 'Biz', ownerName: '', email: 'owner@da.test', phone: '', website: '', address: '', documentType: 'invoice' },
          subtotalMu: 50_000,
          taxableSubtotalMu: 50_000,
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
        },
        {
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'INV-DA-BIG',
          publicToken: 'tok_da_big_abcdef',
          status: 'Draft',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Big Client', email: 'big@client.test', address: '' },
          issuerSnapshot: { name: 'Biz', ownerName: '', email: 'owner@da.test', phone: '', website: '', address: '', documentType: 'invoice' },
          subtotalMu: 250_000,
          taxableSubtotalMu: 250_000,
          grandTotalMu: 250_000,
          balanceDueMu: 250_000,
        },
      ])
      .returning();

    await dbHandle.db.insert(schema.invoiceLineItems).values([
      {
        invoiceId: smallInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'Small job',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 50_000,
        discountMu: 0,
        taxable: true,
      },
      {
        invoiceId: bigInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'Big project',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 250_000,
        discountMu: 0,
        taxable: true,
      },
    ]);

    const sendSpy = vi.fn(async () => ({ data: { id: 'em_da_1' }, error: null, headers: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);

    // $500 sends freely
    const smallSend = await SEND_EMAIL_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${smallInv.id}/send-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ to: 'small@client.test' }),
      }),
      { params: Promise.resolve({ id: smallInv.id }) }
    );
    expect(smallSend.status).toBe(200);

    // $2,500 creator self-approval blocked (403)
    const selfApprove = await APPROVE_INVOICE_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${bigInv.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: bigInv.id }) }
    );
    expect(selfApprove.status).toBe(403);

    // $2,500 unapproved send-email blocked (403)
    const blockedSend = await SEND_EMAIL_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${bigInv.id}/send-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ to: 'big@client.test' }),
      }),
      { params: Promise.resolve({ id: bigInv.id }) }
    );
    expect(blockedSend.status).toBe(403);

    // $2,500 unapproved Autopilot delayed_invoice_send cancelled/skipped
    const enq = await enqueueAutopilotJob(dbHandle.db, {
      organizationId: ownerCtx.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'da_blocked_job_1',
      payloadJson: { invoiceId: bigInv.id, to: 'big@client.test' },
      delaySeconds: 0,
    });
    const jobRes = await executeAutopilotJob(dbHandle.db, enq.job);
    expect(jobRes.status).toBe('skipped');
    const [cancelledJob] = await dbHandle.db
      .select()
      .from(schema.autopilotJobs)
      .where(eq(schema.autopilotJobs.id, enq.job.id));
    expect(cancelledJob.status).toBe('cancelled');

    // Teammate Approver Bob approves (200) -> send-email now passes gate (200)
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce({
      ...ownerWithMeta,
      user: {
        id: approverUser.id,
        name: approverUser.name,
        email: approverUser.email,
        image: null,
        emailVerified: true,
        trialClaimedAt: null,
      },
      role: 'approver',
    });
    const bobApprove = await APPROVE_INVOICE_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${bigInv.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ note: 'Verified scope' }),
      }),
      { params: Promise.resolve({ id: bigInv.id }) }
    );
    expect(bobApprove.status).toBe(200);

    const allowedSend = await SEND_EMAIL_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${bigInv.id}/send-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ to: 'big@client.test' }),
      }),
      { params: Promise.resolve({ id: bigInv.id }) }
    );
    expect(allowedSend.status).toBe(200);

    // Mutating invoice invalidates approval fingerprint -> send-email blocked again (403)
    await dbHandle.db
      .update(schema.invoices)
      .set({ grandTotalMu: 300_000, balanceDueMu: 300_000 })
      .where(eq(schema.invoices.id, bigInv.id));
    const invalidatedSend = await SEND_EMAIL_POST(
      new Request(`http://localhost:3000/api/v1/invoices/${bigInv.id}/send-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ to: 'big@client.test' }),
      }),
      { params: Promise.resolve({ id: bigInv.id }) }
    );
    expect(invalidatedSend.status).toBe(403);
  });
});
