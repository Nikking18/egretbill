import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as HUB_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { POST as APPROVE_POST } from '../../app/api/i/[token]/approve/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import {
  GET as LATE_FEE_GET,
  PUT as LATE_FEE_PUT,
} from '../../app/api/v1/late-fees/config/route';
import { POST as WAIVE_LATE_FEE_POST } from '../../app/api/v1/invoices/[id]/late-fee/waive/route';
import {
  GET as AGREEMENTS_GET,
  PUT as AGREEMENTS_PUT,
} from '../../app/api/v1/agreements/templates/route';
import { getEntitlements } from '../entitlements';
import { createBlankInvoice } from '../invoiceDefaults';
import { policyFor, renderInvoicePdf } from '../pdf/render';
import {
  mergeAgreementTemplatesMetadata,
  parseAgreementTemplates,
  STARTER_AGREEMENT_TEMPLATES,
} from '../server/agreementTemplates';
import { runArAutomation } from '../server/arAutomation';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { mergeDualApprovalMetadata, parseDualApprovalPolicy } from '../server/dualApproval';
import {
  applyLateFeeToInvoice,
  computeLateFeeAmountMu,
  DEFAULT_LATE_FEE_POLICY,
  formatLateFeeTermsNotice,
  mergeLateFeeMetadata,
  parseLateFeePolicy,
  waiveLateFeeOnInvoice,
} from '../server/lateFees';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { loadPublicStatementByToken } from '../server/statements';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Wave 3 Release 1 — Client Hub, Auto Late Fees & Estimate Agreements', () => {
  let handle: TestDbHandle;

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    handle = await createTestDb();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await handle.close();
  });

  it('grants clientHub, autoLateFees, and estimateAgreements only on Pro and Business', () => {
    for (const plan of ['guest', 'free'] as const) {
      const e = getEntitlements(plan);
      expect(e.clientHub).toBe(false);
      expect(e.autoLateFees).toBe(false);
      expect(e.estimateAgreements).toBe(false);
    }
    for (const plan of ['pro', 'business'] as const) {
      const e = getEntitlements(plan);
      expect(e.clientHub).toBe(true);
      expect(e.autoLateFees).toBe(true);
      expect(e.estimateAgreements).toBe(true);
    }
  });

  it('filters Client Hub paid receipts by year, exposes late fee indicator, and handles POST /api/s/[token]/message', async () => {
    const ws = await seedWorkspace(handle.db, {
      email: 'hub-owner@example.com',
      plan: 'pro',
    });

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Acme Client',
        email: 'ap@acme.example',
        statementToken: 'hub_tok_valid_1234567890abcdef',
      })
      .returning();

    const now = new Date('2026-12-30T12:00:00.000Z');
    const [paid2025] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-2025-001',
        clientSnapshot: { name: 'Acme Client', address: '1 Main St' },
        publicToken: 'pub_2025_paid_token_123456',
        status: 'Paid',
        issueDate: '2025-05-10',
        dueDate: '2025-05-25',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 10000,
        amountPaidMu: 10000,
        balanceDueMu: 0,
        subtotalMu: 10000,
        sentAt: new Date('2025-05-10T10:00:00.000Z'),
        updatedAt: new Date('2025-05-15T10:00:00.000Z'),
      })
      .returning();

    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      direction: 'inbound',
      invoiceId: paid2025.id,
      provider: 'manual',
      idempotencyKey: 'pay_2025_1',
      amountMu: 10000,
      currencyCode: 'USD',
      method: 'bank_transfer',
      status: 'succeeded',
      paidAt: new Date('2025-05-15T10:00:00.000Z'),
    });

    const [paid2026] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-2026-001',
        clientSnapshot: { name: 'Acme Client', address: '1 Main St' },
        publicToken: 'pub_2026_paid_token_123456',
        status: 'Paid',
        issueDate: '2026-03-10',
        dueDate: '2026-03-25',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 20000,
        amountPaidMu: 20000,
        balanceDueMu: 0,
        subtotalMu: 20000,
        sentAt: new Date('2026-03-10T10:00:00.000Z'),
        updatedAt: new Date('2026-03-12T10:00:00.000Z'),
      })
      .returning();

    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      direction: 'inbound',
      invoiceId: paid2026.id,
      provider: 'manual',
      idempotencyKey: 'pay_2026_1',
      amountMu: 20000,
      currencyCode: 'USD',
      method: 'interac',
      status: 'succeeded',
      paidAt: new Date('2026-03-12T10:00:00.000Z'),
    });

    const [openInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-2026-OPEN',
        clientSnapshot: { name: 'Acme Client', address: '1 Main St' },
        publicToken: 'pub_2026_open_token_123456',
        status: 'Overdue',
        issueDate: '2026-11-01',
        dueDate: '2026-11-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 52500,
        amountPaidMu: 0,
        balanceDueMu: 52500,
        subtotalMu: 52500,
        sentAt: now,
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'hub-owner@example.com',
          phone: '',
          website: '',
          address: '',
          lateFeeAppliedAt: now.toISOString(),
          lateFeeAmountMu: 2500,
        },
      })
      .returning();

    const hubAll = await loadPublicStatementByToken(client.statementToken!);
    expect(hubAll?.availablePaidYears).toEqual([2026, 2025]);
    expect(hubAll?.totalPaidCount).toBe(2);
    expect(hubAll?.paidInvoices).toHaveLength(2);
    expect(hubAll?.openInvoices[0].hasLateFee).toBe(true);
    expect(hubAll?.openInvoices[0].lateFeeAmount).toBe(25);

    const hub2025 = await loadPublicStatementByToken(client.statementToken!, { paidYear: 2025 });
    expect(hub2025?.totalPaidCount).toBe(2);
    expect(hub2025?.paidInvoices.map((i) => i.invoiceNumber)).toEqual(['INV-2025-001']);

    // Bad token -> 404
    const notFoundRes = await HUB_MESSAGE_POST(
      jsonReq('http://localhost:3000/api/s/invalid_token_1234567890/message', 'POST', {
        senderName: 'Alex',
        topic: 'w9',
        message: 'Please send your W-9 form.',
      }),
      { params: Promise.resolve({ token: 'invalid_token_1234567890' }) }
    );
    expect(notFoundRes.status).toBe(404);

    // Invalid body -> 400
    const badBodyRes = await HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${client.statementToken}/message`, 'POST', {
        senderName: '',
        topic: 'question',
        message: 'hi',
      }),
      { params: Promise.resolve({ token: client.statementToken! }) }
    );
    expect(badBodyRes.status).toBe(400);

    // Valid message -> creates thread + message, snoozes open invoice, logs audit & notification
    const okRes = await HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${client.statementToken}/message`, 'POST', {
        senderName: 'Jordan AP',
        senderEmail: 'jordan@acme.example',
        topic: 'w9',
        message: 'Can you share your signed W-9 before we issue payment?',
        invoiceId: openInv.id,
      }),
      { params: Promise.resolve({ token: client.statementToken! }) }
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; pausedInvoiceCount: number };
    expect(okJson.ok).toBe(true);
    expect(okJson.pausedInvoiceCount).toBe(1);

    const threads = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.organizationId, ws.organization.id));
    expect(threads).toHaveLength(1);
    expect(threads[0].autoRemindersPaused).toBe(true);

    const messages = await handle.db
      .select()
      .from(schema.arThreadMessages)
      .where(eq(schema.arThreadMessages.threadId, threads[0].id));
    expect(messages).toHaveLength(1);

    const [reloadedOpen] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, openInv.id));
    expect(reloadedOpen.reminderSnoozedUntil).toBeTruthy();

    const notifs = await handle.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.eventType, 'client_hub.message'));
    expect(notifs).toHaveLength(1);
  });

  it('enforces safe late fee math, metadata preservation, new-only snapshot, idempotent cron, waive undo, and PUT preservation', async () => {
    // 1. Default disabled + metadata merge preserves dualApproval & agreementTemplates
    expect(DEFAULT_LATE_FEE_POLICY.enabled).toBe(false);
    expect(parseLateFeePolicy(null).enabled).toBe(false);

    let meta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 250000,
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    meta = mergeAgreementTemplatesMetadata(meta, [
      { id: 't1', name: 'MSA', title: 'MSA Terms', body: 'Binding terms here.' },
    ]);
    meta = mergeLateFeeMetadata(meta, {
      enabled: true,
      mode: 'percent',
      value: 500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    expect(parseDualApprovalPolicy(meta).enabled).toBe(true);
    expect(parseAgreementTemplates(meta)).toHaveLength(1);
    expect(parseLateFeePolicy(meta)).toMatchObject({ enabled: true, mode: 'percent', value: 500 });

    // 2. Math guards: percent cap 25%, JPY zero-decimal flat skip, cross-currency flat skip
    expect(computeLateFeeAmountMu({ mode: 'percent', value: 5000 }, 10000, 'USD')).toBe(2500);
    expect(computeLateFeeAmountMu({ mode: 'flat', value: 2500, currencyCode: 'USD' }, 50000, 'JPY')).toBe(0);
    expect(computeLateFeeAmountMu({ mode: 'flat', value: 2500, currencyCode: 'USD' }, 50000, 'EUR')).toBe(0);
    expect(computeLateFeeAmountMu({ mode: 'flat', value: 2500, currencyCode: 'USD' }, 50000, 'USD')).toBe(2500);
    const flatNotice = formatLateFeeTermsNotice({
      mode: 'flat',
      value: 2500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    expect(flatNotice).toContain('$25.00');
    expect(flatNotice).not.toContain('USD25.00');

    // 3. Seed Pro workspace & mock session
    const ws = await seedWorkspace(handle.db, {
      email: 'latefee-owner@example.com',
      plan: 'pro',
    });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      user: ws.user,
      organization: ws.organization,
      role: 'owner',
      effectivePlan: 'pro',
      scoped: withOrgScope(ws.organization.id, handle.db),
    } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);

    // Create an OLD overdue invoice BEFORE enabling late fees -> must stay untouched
    const [oldInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-OLD-001',
        clientSnapshot: { name: 'Old Client', address: '1 Main St' },
        publicToken: 'pub_old_inv_token_1234567',
        status: 'Overdue',
        issueDate: '2026-10-01',
        dueDate: '2026-10-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 100000,
        amountPaidMu: 0,
        balanceDueMu: 100000,
        subtotalMu: 100000,
        sentAt: new Date('2026-10-01T10:00:00.000Z'),
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'latefee-owner@example.com',
          phone: '',
          website: '',
          address: '',
        },
      })
      .returning();

    // Enable 5% late fee with 7-day grace via API
    const cfgRes = await LATE_FEE_PUT(
      jsonReq('http://localhost:3000/api/v1/late-fees/config', 'PUT', {
        enabled: true,
        mode: 'percent',
        value: 500,
        graceDays: 7,
        label: 'Late fee',
        currencyCode: 'USD',
      })
    );
    expect(cfgRes.status).toBe(200);

    // Re-mock session with updated metadata before GET & POST calls
    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      user: ws.user,
      organization: orgUpdated,
      role: 'owner',
      effectivePlan: 'pro',
      scoped: withOrgScope(ws.organization.id, handle.db),
    } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);

    const cfgGet = await LATE_FEE_GET(jsonReq('http://localhost:3000/api/v1/late-fees/config', 'GET'));
    expect(((await cfgGet.json()) as { policy: { enabled: boolean } }).policy.enabled).toBe(true);

    const basePayload = {
      date: '2026-11-01',
      dueDate: '2026-11-15',
      paymentTerms: 'Net 14',
      status: 'Sent' as const,
      clientName: 'Beta Co',
      clientAddress: '1 Main St',
      currencyCode: 'USD',
      lineItems: [{ description: 'Design', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false }],
      invoiceDiscountType: 'flat' as const,
      invoiceDiscountValue: 0,
      taxRate: 0,
      shippingFee: 0,
      amountPaid: 0,
      notes: '',
      paymentInstructions: '',
      paymentLink: '',
      terms: 'Thank you.',
    };

    // New invoice (opted in) snapshots lateFeeRule & appends notice
    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        ...basePayload,
        invoiceNumber: 'INV-NEW-001',
        documentType: 'invoice',
      })
    );
    expect(createRes.status).toBe(201);
    const newInvDto = ((await createRes.json()) as { invoice: { id: string; terms: string; lateFeeRule?: { enabled: boolean } } }).invoice;
    expect(newInvDto.lateFeeRule?.enabled).toBe(true);
    expect(newInvDto.terms).toContain('5% applies to unpaid balances 7+ days past due.');

    // Opted-out invoice does NOT snapshot lateFeeRule
    const optOutRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        ...basePayload,
        invoiceNumber: 'INV-OPTOUT-001',
        documentType: 'invoice',
        lateFeeOptOut: true,
      })
    );
    expect(optOutRes.status).toBe(201);
    const optOutDto = ((await optOutRes.json()) as { invoice: { id: string; lateFeeRule?: unknown } }).invoice;
    expect(optOutDto.lateFeeRule).toBeUndefined();

    // Run AR automation on 2026-12-01 (16 days past due -> eligible)
    const run1 = await runArAutomation(new Date('2026-12-01T12:00:00.000Z'));
    expect(run1.lateFees?.applied).toBe(1);

    // Re-run cron -> idempotent, never double-applies
    const run2 = await runArAutomation(new Date('2026-12-02T12:00:00.000Z'));
    expect(run2.lateFees?.applied).toBe(0);

    // Verify OLD invoice remained untouched ($1,000.00)
    const [oldAfter] = await handle.db.select().from(schema.invoices).where(eq(schema.invoices.id, oldInv.id));
    expect(oldAfter.grandTotalMu).toBe(100000);

    // Verify NEW invoice got exactly 5% ($50.00 = 5000 mu) non-taxable line item
    const [newAfter] = await handle.db.select().from(schema.invoices).where(eq(schema.invoices.id, newInvDto.id));
    expect(newAfter.grandTotalMu).toBe(105000);
    expect(newAfter.balanceDueMu).toBe(105000);
    expect(newAfter.issuerSnapshot?.lateFeeAppliedAt).toBeTruthy();

    // PUT edit in Builder preserves server-managed late-fee snapshot fields!
    const putRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${newInvDto.id}`, 'PUT', {
        ...basePayload,
        invoiceNumber: 'INV-NEW-001',
        lineItems: [
          { description: 'Design', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false },
          { description: 'Late fee (7+ days overdue)', quantity: 1, unitType: 'item', unitPrice: 50, discount: 0, taxable: false },
        ],
        notes: 'Edited note',
      }),
      { params: Promise.resolve({ id: newInvDto.id }) }
    );
    expect(putRes.status).toBe(200);
    const [afterPut] = await handle.db.select().from(schema.invoices).where(eq(schema.invoices.id, newInvDto.id));
    expect(afterPut.issuerSnapshot?.lateFeeRule?.enabled).toBe(true);
    expect(afterPut.issuerSnapshot?.lateFeeAppliedAt).toBeTruthy();
    expect(afterPut.issuerSnapshot?.lateFeeLineItemId).toBe(newAfter.issuerSnapshot?.lateFeeLineItemId);
    expect(afterPut.issuerSnapshot?.lateFeeAmountMu).toBe(5000);

    // 1-click Waive restores exact totals and stamps lateFeeWaivedAt
    const waiveRes = await WAIVE_LATE_FEE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${newInvDto.id}/late-fee/waive`, 'POST'),
      { params: Promise.resolve({ id: newInvDto.id }) }
    );
    expect(waiveRes.status).toBe(200);
    const [afterWaive] = await handle.db.select().from(schema.invoices).where(eq(schema.invoices.id, newInvDto.id));
    expect(afterWaive.grandTotalMu).toBe(100000);
    expect(afterWaive.balanceDueMu).toBe(100000);
    expect(afterWaive.issuerSnapshot?.lateFeeWaivedAt).toBeTruthy();

    // Snoozed invoice is suppressed cleanly
    const [snoozedInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-SNOOZE-LF',
        clientSnapshot: { name: 'Snooze Client', address: '1 Main St' },
        publicToken: 'pub_snooze_lf_token_12345',
        status: 'Overdue',
        issueDate: '2026-11-01',
        dueDate: '2026-11-15',
        reminderSnoozedUntil: '2026-12-20',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 50000,
        amountPaidMu: 0,
        balanceDueMu: 50000,
        subtotalMu: 50000,
        sentAt: new Date('2026-11-01T10:00:00.000Z'),
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'latefee-owner@example.com',
          phone: '',
          website: '',
          address: '',
          lateFeeRule: {
            enabled: true,
            mode: 'flat',
            value: 2500,
            graceDays: 7,
            label: 'Late fee',
            currencyCode: 'USD',
          },
        },
      })
      .returning();
    const snoozedAttempt = await applyLateFeeToInvoice(
      handle.db,
      ws.organization.id,
      snoozedInv.id,
      new Date('2026-12-01T12:00:00.000Z')
    );
    expect(snoozedAttempt).toEqual({ applied: false, reason: 'snoozed' });

    // Re-waive fails with conflict
    const secondWaive = await waiveLateFeeOnInvoice(handle.db, ws.organization.id, newInvDto.id, ws.user.id);
    expect(secondWaive).toEqual({ waived: false, reason: 'already_waived' });
  });

  it('saves agreement templates safely, enforces acceptance on approve, and renders agreement PDF page', async () => {
    const ws = await seedWorkspace(handle.db, {
      email: 'agreements-owner@example.com',
      plan: 'pro',
    });

    // Seed existing dualApproval + lateFee metadata and ensure template PUT preserves them
    let seededMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 500000,
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    seededMeta = mergeLateFeeMetadata(seededMeta, {
      enabled: true,
      mode: 'flat',
      value: 3000,
      graceDays: 10,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: seededMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [orgRow] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      user: ws.user,
      organization: orgRow,
      role: 'owner',
      effectivePlan: 'pro',
      scoped: withOrgScope(ws.organization.id, handle.db),
    } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);

    const getTpls = await AGREEMENTS_GET(
      jsonReq('http://localhost:3000/api/v1/agreements/templates', 'GET')
    );
    expect(getTpls.status).toBe(200);
    expect(STARTER_AGREEMENT_TEMPLATES.length).toBeGreaterThanOrEqual(2);

    const putTpls = await AGREEMENTS_PUT(
      jsonReq('http://localhost:3000/api/v1/agreements/templates', 'PUT', {
        templates: [
          {
            id: 'custom-1',
            name: 'Agency Retainer Terms',
            title: 'Monthly Retainer Agreement',
            body: 'Client approves deliverables and net-15 billing terms.',
          },
        ],
      })
    );
    expect(putTpls.status).toBe(200);

    const [orgAfter] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    expect(parseAgreementTemplates(orgAfter.metadata)).toHaveLength(1);
    expect(parseDualApprovalPolicy(orgAfter.metadata).enabled).toBe(true);
    expect(parseLateFeePolicy(orgAfter.metadata).enabled).toBe(true);

    // Seed sent estimate with agreementBody
    const [est] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'EST-AGR-001',
        clientSnapshot: { name: 'Morgan Buyer', address: '1 Main St' },
        publicToken: 'pub_est_agr_token_123456',
        status: 'Sent',
        issueDate: '2026-12-20',
        dueDate: '2027-01-20',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 300000,
        amountPaidMu: 0,
        balanceDueMu: 300000,
        subtotalMu: 300000,
        sentAt: new Date('2026-12-20T10:00:00.000Z'),
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'agreements-owner@example.com',
          phone: '',
          website: '',
          address: '',
          documentType: 'estimate',
          agreementTitle: 'Monthly Retainer Agreement',
          agreementBody: '1. Scope covers 20 design hours.\n2. Deposit is non-refundable once started.',
        },
      })
      .returning();

    // Reject approval without agreementAccepted: true
    const rejectRes = await APPROVE_POST(
      jsonReq(`http://localhost:3000/api/i/${est.publicToken}/approve`, 'POST', {
        approverName: 'Morgan Buyer',
        signatureType: 'typed',
        signatureData: 'Morgan Buyer',
      }),
      { params: Promise.resolve({ token: est.publicToken }) }
    );
    expect(rejectRes.status).toBe(400);

    // Accept with agreementAccepted: true -> stamps agreementAcceptedAt
    const acceptRes = await APPROVE_POST(
      jsonReq(`http://localhost:3000/api/i/${est.publicToken}/approve`, 'POST', {
        approverName: 'Morgan Buyer',
        signatureType: 'typed',
        signatureData: 'Morgan Buyer',
        agreementAccepted: true,
      }),
      { params: Promise.resolve({ token: est.publicToken }) }
    );
    expect(acceptRes.status).toBe(200);

    const [estAfter] = await handle.db
      .select()
      .from(schema.invoices)
      .where(and(eq(schema.invoices.id, est.id), eq(schema.invoices.organizationId, ws.organization.id)));
    expect(estAfter.estimateApprovedAt).toBeTruthy();
    expect(estAfter.issuerSnapshot?.agreementAcceptedAt).toBeTruthy();

    // Render PDF cleanly with Scope & Agreement cover page
    const pdfInvoice = {
      ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'EST-AGR-001'),
      documentType: 'estimate' as const,
      agreementTitle: 'Monthly Retainer Agreement',
      agreementBody: '1. Scope covers 20 design hours.\n2. Deposit is non-refundable once started.',
      agreementAcceptedAt: estAfter.issuerSnapshot?.agreementAcceptedAt ?? null,
      estimateApprovedAt: estAfter.estimateApprovedAt?.toISOString() ?? null,
      estimateApprovedBy: 'Morgan Buyer',
    };
    const buf = await renderInvoicePdf(pdfInvoice, DEFAULT_BUSINESS_PROFILE, policyFor('pro'));
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(buf.byteLength).toBeGreaterThan(2000);
  });
});
