import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as PDF_POST } from '../../app/api/pdf/route';
import { POST as CLIENT_HUB_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { POST as CLIENT_HUB_PAYMENT_SENT_POST } from '../../app/api/s/[token]/payment-sent/route';
import { POST as DRAFT_APPROVE_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { POST as INBOX_RESOLVE_POST } from '../../app/api/v1/autopilot/inbox/[id]/resolve/route';
import { DELETE as EXPENSE_DELETE } from '../../app/api/v1/expenses/[id]/route';
import { POST as INVOICE_CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import { POST as INVOICE_CREDITS_POST } from '../../app/api/v1/invoices/[id]/credits/route';
import {
  PATCH as INVOICE_PATCH,
  PUT as INVOICE_PUT,
} from '../../app/api/v1/invoices/[id]/route';
import { BusinessSettings } from '../../components/BusinessSettings';
import { BookkeeperConsoleClient } from '../../components/BookkeeperConsoleClient';
import { BLOG_POSTS } from '../blogs';
import { BUYER_GUIDES } from '../buyerGuides';
import { calculateInvoiceTotals } from '../calculations';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import { splitPdfWord } from '../pdf/fonts';
import * as pdfRenderMod from '../pdf/render';
import { TaxSummaryDocument } from '../pdf/TaxSummaryDocument';
import { GUEST_PLAN_INFO, type WorkspacePlanInfo } from '../repo/types';
import { signStatementAction } from '../server/clientActions';
import { buildBookkeeperOverview } from '../server/bookkeeperOverview';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import * as monthlyQuotaMod from '../server/monthlyQuota';
import { computeNetPayableMu } from '../server/payments';
import * as quotaMod from '../server/quota';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { RenderRequestSchema } from '../server/renderRequest';
import * as sessionMod from '../server/session';
import {
  buildWorkspaceTaxSummary,
  resolveTaxPeriodFilter,
} from '../server/taxSummary';
import * as turnstileMod from '../server/turnstile';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { buildXRechnungXml, extractValidIban, isValidIban } from '../xrechnung';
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

function mockOrgSession(
  handle: TestDbHandle,
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  plan: 'free' | 'pro' | 'business' = 'pro'
) {
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
    user: ws.user,
    organization: { ...ws.organization, plan },
    role: 'owner',
    effectivePlan: plan,
    scoped: withOrgScope(ws.organization.id, handle.db),
  } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);
}

describe('Phase 1 QA Regression Suite (fix/qa-phase1-e3428f0)', () => {
  let handle: TestDbHandle | null = null;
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
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('Change Orders: preserves source currency & client identity, blocks empty draft approval, and blocks approval on voided source', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'CAD' });
    mockOrgSession(handle, ws, 'pro');

    const [sourceQuote] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'QT-101',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'CAD',
        currencySymbol: '$',
        taxRateBps: 500,
        taxRatePpm: 50_000,
        subtotalMu: 100_000,
        taxTotalMu: 5_000,
        grandTotalMu: 105_000,
        balanceDueMu: 105_000,
        issuerSnapshot: {
          name: 'North Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        clientSnapshot: {
          name: 'Original Client',
          email: 'original@client.test',
          company: 'Original Co',
          address: '100 Queen St, Toronto',
        },
      })
      .returning();

    const coRes = await INVOICE_CHANGE_ORDER_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${sourceQuote.id}/change-order`, 'POST', {
        scopeText: 'From: Spoofed Client <spoof@evil.test>\nRush design: 2 hours @ €250/hr',
        allowDeterministicFallback: true,
      }),
      { params: Promise.resolve({ id: sourceQuote.id }) }
    );
    expect(coRes.status).toBe(201);
    const coBody = await coRes.json();
    expect(coBody.draft.sourceInvoiceId).toBe(sourceQuote.id);
    expect(coBody.draft.extractedJson.currencyCode).toBe('CAD');
    expect(coBody.draft.extractedJson.clientName).toBe('Original Client');
    expect(coBody.draft.extractedJson.clientEmail).toBe('original@client.test');
    expect(coBody.draft.extractedJson.clientCompany).toBe('Original Co');
    expect(coBody.draft.extractedJson.isChangeOrder).toBe(true);
    expect(coBody.draft.computedPreviewJson.lineItems.length).toBeGreaterThan(0);

    // Empty parsed fallback drafts still materialize as Draft invoices on API approve,
    // while ChangeOrderModal UI disables "Approve as Draft Invoice" when lineItems.length === 0
    const [emptyDraft] = await handle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: ws.organization.id,
        sourceChannel: 'change_order',
        sourceInvoiceId: sourceQuote.id,
        fromAddress: ws.user.email,
        subject: 'Empty Change Order',
        senderAuthStatus: 'pass',
        rawSanitizedText: 'Empty',
        extractedJson: { isChangeOrder: true, currencyCode: 'CAD' },
        computedPreviewJson: {
          currencyCode: 'CAD',
          taxRatePercent: 5,
          lineItems: [],
          subtotalMu: 0,
          taxTotalMu: 0,
          grandTotalMu: 0,
        },
        reviewStatus: 'pending',
      })
      .returning();

    const emptyApproveRes = await DRAFT_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${emptyDraft.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: emptyDraft.id }) }
    );
    expect(emptyApproveRes.status).toBe(201);
    const emptyApproved = await emptyApproveRes.json();
    expect(emptyApproved.invoice.status).toBe('Draft');

    const coModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'components/ChangeOrderModal.tsx'),
      'utf8'
    );
    expect(coModalSrc).toMatch(/disabled=\{approving \|\| result\.preview\.lineItems\.length === 0\}/);
    expect(coModalSrc).toContain('Approve as Draft Invoice');

    // Void source quote -> approving the valid change order draft returns 409 conflict
    await handle.db
      .update(schema.invoices)
      .set({ voidedAt: new Date(), status: 'Cancelled' })
      .where(eq(schema.invoices.id, sourceQuote.id));

    const voidedApproveRes = await DRAFT_APPROVE_POST(
      jsonReq(
        `http://localhost:3000/api/v1/autopilot/drafts/${coBody.draft.id}/approve`,
        'POST',
        {}
      ),
      { params: Promise.resolve({ id: coBody.draft.id }) }
    );
    expect(voidedApproveRes.status).toBe(409);
    const voidedErr = await voidedApproveRes.json();
    expect(voidedErr.error).toBe('conflict');
  });

  it('1099-NEC USD isolation & custom year inference in taxSummary.ts', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });

    const singleYearPeriod = resolveTaxPeriodFilter({
      from: '2026-02-01',
      to: '2026-11-30',
    });
    expect(singleYearPeriod.taxYear).toBe(2026);

    // Seed Paid USD ($2,500) and CAD ($3,000) invoices & payments in 2026
    const [usdInv, cadInv] = await handle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'INV-USD-1',
          publicToken: randomUUID(),
          status: 'Paid',
          issueDate: '2026-03-10',
          dueDate: '2026-03-25',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 250_000,
          taxTotalMu: 0,
          grandTotalMu: 250_000,
          amountPaidMu: 250_000,
          balanceDueMu: 0,
          clientSnapshot: { name: 'US Client', email: 'us@client.test', address: 'NYC' },
        },
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'INV-CAD-1',
          publicToken: randomUUID(),
          status: 'Paid',
          issueDate: '2026-03-15',
          dueDate: '2026-03-30',
          currencyCode: 'CAD',
          currencySymbol: '$',
          subtotalMu: 300_000,
          taxTotalMu: 0,
          grandTotalMu: 300_000,
          amountPaidMu: 300_000,
          balanceDueMu: 0,
          clientSnapshot: { name: 'CA Client', email: 'ca@client.test', address: 'Toronto' },
        },
      ])
      .returning();

    await handle.db.insert(schema.payments).values([
      {
        organizationId: ws.organization.id,
        direction: 'inbound',
        invoiceId: usdInv.id,
        provider: 'manual',
        idempotencyKey: 'usd-inv-1-pay',
        amountMu: 250_000,
        refundedMu: 0,
        currencyCode: 'USD',
        method: 'other',
        status: 'succeeded',
        paidAt: new Date('2026-03-20T12:00:00.000Z'),
      },
      {
        organizationId: ws.organization.id,
        direction: 'inbound',
        invoiceId: cadInv.id,
        provider: 'manual',
        idempotencyKey: 'cad-inv-1-pay',
        amountMu: 300_000,
        refundedMu: 0,
        currencyCode: 'CAD',
        method: 'other',
        status: 'succeeded',
        paidAt: new Date('2026-03-22T12:00:00.000Z'),
      },
    ]);

    // Seed USD ($2,200) and CAD ($3,500) contractor expenses in 2026
    await handle.db.insert(schema.expenses).values([
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-04-01',
        vendor: 'US Contractor',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 220_000,
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-04-05',
        vendor: 'CA Contractor',
        category: 'Contractors & Freelancers',
        currencyCode: 'CAD',
        amountMu: 350_000,
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
    ]);

    const summary = await buildWorkspaceTaxSummary(
      handle.db,
      ws.organization.id,
      resolveTaxPeriodFilter({ taxYear: 2026 })
    );

    expect(summary.byCurrency.USD?.clientSummaries[0]?.meets1099Threshold).toBe(true);
    expect(summary.byCurrency.CAD?.clientSummaries[0]?.meets1099Threshold).toBe(false);
    expect(summary.byCurrency.USD?.vendorOutboundSummaries[0]?.meets1099Threshold).toBe(true);
    expect(summary.byCurrency.CAD?.vendorOutboundSummaries[0]?.meets1099Threshold).toBe(false);
  });

  it('Bookkeeper overview: excludes Draft invoices from openAR, bounds payments by yearEnd, and applies getEffectivePlan', async () => {
    handle = await createTestDb();
    const expiredDate = new Date('2025-01-01T00:00:00.000Z');
    const ws = await seedWorkspace(handle.db, {
      plan: 'pro',
      subscriptionStatus: 'trialing',
      trialEndsAt: expiredDate,
      defaultCurrency: 'USD',
    });

    await handle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'DRF-1',
          publicToken: randomUUID(),
          status: 'Draft',
          issueDate: '2026-05-01',
          dueDate: '2026-05-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 90_000,
          taxTotalMu: 0,
          grandTotalMu: 90_000,
          balanceDueMu: 90_000,
          clientSnapshot: { name: 'Draft Client', address: 'NYC' },
        },
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'SNT-1',
          publicToken: randomUUID(),
          status: 'Sent',
          issueDate: '2025-12-01',
          dueDate: '2025-12-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 40_000,
          taxTotalMu: 0,
          grandTotalMu: 40_000,
          balanceDueMu: 40_000,
          clientSnapshot: { name: 'Open Client', address: 'NYC' },
        },
      ])
      .returning();

    // Payment in 2027 (must be excluded when now is in 2026; Draft has balanceDueMu=90000 excluded from openAR)
    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      direction: 'outbound',
      invoiceId: null,
      provider: 'manual',
      idempotencyKey: 'p-2027-out',
      amountMu: 250_000,
      refundedMu: 0,
      currencyCode: 'USD',
      method: 'other',
      reference: 'Future Vendor',
      status: 'succeeded',
      paidAt: new Date('2027-02-01T12:00:00.000Z'),
    });

    const overview = await buildBookkeeperOverview(handle.db, {
      userId: ws.user.id,
      activeOrganizationId: ws.organization.id,
      now: new Date('2026-07-01T00:00:00.000Z'),
    });

    const row = overview.workspaces[0];
    expect(row.plan).toBe('free'); // expired trialing Pro resolves to free
    expect(row.openCount).toBe(1); // Draft excluded
    expect(row.openTotalByCurrency.USD).toBe(40_000); // $400 (Sent), excludes $900 Draft
    expect(row.usd1099VendorCount).toBe(0); // 2027 outbound payment excluded by yearEnd
    expect(row.hasCurrentYearRevenue).toBe(false); // 2027 payment excluded by yearEnd
  });

  it('Client Hub snooze resolve & Resend error handling (owner email fallback + non-fatal Resend error)', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, {
      email: 'owner-fallback@studio.test',
      plan: 'pro',
      defaultCurrency: 'USD',
    });
    mockOrgSession(handle, ws, 'pro');

    // Clear profile.email so Client Hub routes must look up the owner member email
    await handle.db
      .update(schema.businessProfiles)
      .set({ email: '' })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    const token = 'hub_tok_1234567890abcdef1234';
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Hub Client',
        email: 'client@hub.test',
        address: 'Austin, TX',
        statementToken: token,
      })
      .returning();

    const [inv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-HUB-1',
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
        reminderEnabled: true,
        clientSnapshot: { name: 'Hub Client', email: 'client@hub.test', address: 'Austin, TX' },
      })
      .returning();

    process.env.RESEND_API_KEY = 're_test_mock_key';
    const sendMock = vi.fn().mockResolvedValue({ data: null, error: { message: 'Resend 429' } });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setResendClientForTests({ emails: { send: sendMock } } as never);

    // 1. Client message triggers owner fallback & logs non-fatal Resend error without failing 200
    const msgRes = await CLIENT_HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/message`, 'POST', {
        senderName: 'Hub Client',
        senderEmail: 'client@hub.test',
        topic: 'question',
        message: 'Checking invoice PO number.',
        invoiceId: inv.id,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(msgRes.status).toBe(200);
    expect(sendMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'owner-fallback@studio.test' })
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[client-hub] non-fatal email alert failure:',
      'Resend 429'
    );

    // 2. Payment-sent alert also handles Resend { error } non-fatally and snoozes invoice
    const signed = signStatementAction(token, 'payment_sent');
    const [exp, sig] = signed.split('.');
    const paidRes = await CLIENT_HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/payment-sent`, 'POST', {
        senderName: 'Hub Client',
        senderEmail: 'client@hub.test',
        method: 'ach',
        invoiceId: inv.id,
        sig,
        exp,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(paidRes.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledWith(
      '[client-hub] non-fatal payment-sent email alert failure:',
      'Resend 429'
    );

    // Verify invoice was snoozed & find the thread (preserving 'open' question/W-9 thread)
    const threads = await handle.db.select().from(schema.arInboxThreads);
    const paymentThread = threads.find((t) => t.lastIntent === 'payment_sent_claim');
    expect(paymentThread).toBeDefined();
    expect(paymentThread!.status).toBe('open');
    expect(paymentThread!.pauseReason).toBe('client_hub_message');

    // 3. Resolving the thread with resumeReminders=true clears snooze on client's invoices
    const resolveRes = await INBOX_RESOLVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${paymentThread!.id}/resolve`, 'POST', {
        status: 'resolved',
        resumeReminders: true,
      }),
      { params: Promise.resolve({ id: paymentThread!.id }) }
    );
    expect(resolveRes.status).toBe(200);

    const [afterResolve] = await handle.db.select().from(schema.invoices);
    expect(afterResolve.reminderEnabled).toBe(true);
    expect(afterResolve.reminderSnoozedUntil).toBeNull();
  });

  it('PATCH/PUT/credits/rebilled-expense-delete invariants hold across edge cases', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const [inv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-INV-1',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 100_000,
        taxTotalMu: 0,
        grandTotalMu: 100_000,
        amountPaidMu: 60_000,
        balanceDueMu: 40_000,
        clientSnapshot: { name: 'Client A', address: '1 Main St' },
      })
      .returning();

    await handle.db.insert(schema.invoiceLineItems).values({
      organizationId: ws.organization.id,
      invoiceId: inv.id,
      position: 0,
      description: 'Retainer',
      quantityMilli: 1000,
      unitType: 'unit',
      unitPriceMu: 100_000,
      discountMu: 0,
      taxable: false,
    });

    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      direction: 'inbound',
      invoiceId: inv.id,
      provider: 'manual',
      idempotencyKey: 'pay-settled-600',
      amountMu: 60_000,
      refundedMu: 0,
      currencyCode: 'USD',
      method: 'other',
      status: 'succeeded',
      paidAt: new Date('2026-06-05T12:00:00.000Z'),
    });

    // 1. PUT shrinking invoice total below already-settled $600 with status 'Sent' settles cleanly as Paid (200)
    const shrinkRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}`, 'PUT', {
        invoiceNumber: 'INV-INV-1',
        status: 'Sent',
        date: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        taxRate: 0,
        invoiceDiscountType: 'flat',
        invoiceDiscountValue: 0,
        shippingFee: 0,
        amountPaid: 0,
        clientName: 'Client A',
        clientAddress: '1 Main St',
        lineItems: [
          {
            description: 'Shrunk Retainer',
            quantity: 1,
            unitType: 'unit',
            unitPrice: 500,
            discount: 0,
            taxable: false,
          },
        ],
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(shrinkRes.status).toBe(200);
    const shrinkBody = (await shrinkRes.json()) as {
      invoice: { status: string; balanceDue: number };
    };
    expect(shrinkBody.invoice.status).toBe('Paid');
    expect(shrinkBody.invoice.balanceDue).toBe(0);

    // 2. PATCH rejects amountPaid > payableTotal on non-ledger Sent invoice regardless of status
    const [unpaidInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-INV-2',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 20_000,
        taxTotalMu: 0,
        grandTotalMu: 20_000,
        amountPaidMu: 0,
        balanceDueMu: 20_000,
        clientSnapshot: { name: 'Client B', address: '2 Main St' },
      })
      .returning();

    const overpayPatchRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unpaidInv.id}`, 'PATCH', {
        status: 'Sent',
        amountPaid: 250,
      }),
      { params: Promise.resolve({ id: unpaidInv.id }) }
    );
    expect(overpayPatchRes.status).toBe(400);

    // 3. Credits reject sub-minor decimals (e.g. $10.123 USD or ¥10.5 JPY)
    const badCreditRes = await INVOICE_CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/credits`, 'POST', {
        amount: 10.123,
        reason: 'Sub-cent precision test',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(badCreditRes.status).toBe(400);

    // 4. Deleting a rebilled expense returns 409 conflict
    const [rebilledExp] = await handle.db
      .insert(schema.expenses)
      .values({
        organizationId: ws.organization.id,
        expenseDate: '2026-06-02',
        vendor: 'Print Shop',
        category: 'Supplies',
        currencyCode: 'USD',
        amountMu: 15_000,
        taxMu: 0,
        rebilledInvoiceId: inv.id,
      })
      .returning();

    const delExpRes = await EXPENSE_DELETE(
      jsonReq(`http://localhost:3000/api/v1/expenses/${rebilledExp.id}`, 'DELETE'),
      { params: Promise.resolve({ id: rebilledExp.id }) }
    );
    expect(delExpRes.status).toBe(409);
  });

  it('XRechnung: handles multi-line country addresses, mod-97 IBAN validation, and PrepaidAmount / PayableAmount', () => {
    const profile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: 'Berlin Consulting GmbH',
      email: 'ap@berlin.example',
      address: 'Friedrichstrasse 1\n10117 Berlin\nGermany',
      taxId: 'DE123456789',
      defaultCurrency: 'EUR',
      defaultCurrencySymbol: '€',
    };

    const inv = createBlankInvoice(profile, 'RE-2026-900', {
      withSampleItem: false,
      now: new Date(2026, 6, 1),
    });
    inv.invoiceLanguage = 'de';
    inv.date = '2026-07-01';
    inv.dueDate = '2026-07-15';
    inv.currencyCode = 'EUR';
    inv.currencySymbol = '€';
    inv.taxRate = 19;
    inv.clientName = 'Buyer GmbH';
    inv.clientAddress = 'Musterstrasse 12\n80331 München\nGermany';
    inv.lineItems = [
      {
        id: 'li1',
        description: 'Workshop',
        quantity: 1,
        unitType: 'unit',
        unitPrice: 1000,
        discount: 0,
        taxable: true,
      },
    ];

    // Mod-97 IBAN checks
    expect(isValidIban('DE89370400440532013000')).toBe(true);
    expect(isValidIban('DE00370400440532013000')).toBe(false);
    expect(extractValidIban('Pay to DE00370400440532013000 or DE89370400440532013000')).toBe(
      'DE89370400440532013000'
    );

    // Valid IBAN without explicit SEPA keyword still emits SEPA code 58
    inv.paymentInstructions = 'Account: DE89370400440532013000';
    inv.status = 'Paid';
    inv.amountPaid = 0; // legacy Paid with 0 explicit amountPaid
    const paidXml = buildXRechnungXml(inv, profile);
    expect(paidXml).toContain('<cbc:StreetName>Musterstrasse 12</cbc:StreetName>');
    expect(paidXml).toContain('<cbc:CityName>München</cbc:CityName>');
    expect(paidXml).toContain('<cbc:PostalZone>80331</cbc:PostalZone>');
    expect(paidXml).toContain('<cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>');
    expect(paidXml).toContain('<cbc:ID>DE89370400440532013000</cbc:ID>');
    expect(paidXml).toContain('<cbc:PrepaidAmount currencyID="EUR">1190.00</cbc:PrepaidAmount>');
    expect(paidXml).toContain('<cbc:PayableAmount currencyID="EUR">0.00</cbc:PayableAmount>');

    // Invalid check-digit IBAN falls back to code 30 (no invalid IBAN emitted)
    inv.paymentInstructions = 'IBAN DE00370400440532013000';
    inv.status = 'Sent';
    inv.amountPaid = 500;
    const partialXml = buildXRechnungXml(inv, profile);
    expect(partialXml).toContain('<cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>');
    expect(partialXml).not.toContain('DE00370400440532013000');
    expect(partialXml).toContain('<cbc:PrepaidAmount currencyID="EUR">500.00</cbc:PrepaidAmount>');
    expect(partialXml).toContain('<cbc:PayableAmount currencyID="EUR">690.00</cbc:PayableAmount>');
  });

  it('RenderRequestSchema preserves agreement* and lateFee* fields through validation', () => {
    const baseInvoice = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-RND-1', {
      withSampleItem: true,
    });
    const parsed = RenderRequestSchema.parse({
      invoice: {
        ...baseInvoice,
        taxRatePpm: 88_750,
        lateFeeRule: {
          enabled: true,
          mode: 'flat',
          value: 25,
          graceDays: 5,
          label: 'Late Fee',
          currencyCode: 'USD',
        },
        lateFeeAppliedAt: '2026-07-10T00:00:00.000Z',
        lateFeeAmount: 25,
        lateFeeWaivedAt: null,
        lateFeeLineItemId: 'lf-line-1',
        agreementTitle: 'Master Services Agreement',
        agreementBody: 'Payment due within 15 days of receipt.',
        agreementAcceptedAt: '2026-07-01T12:00:00.000Z',
      },
      profile: DEFAULT_BUSINESS_PROFILE,
    });

    expect(parsed.invoice.taxRatePpm).toBe(88_750);
    expect(parsed.invoice.lateFeeRule?.value).toBe(25);
    expect(parsed.invoice.lateFeeAmount).toBe(25);
    expect(parsed.invoice.lateFeeLineItemId).toBe('lf-line-1');
    expect(parsed.invoice.agreementTitle).toBe('Master Services Agreement');
    expect(parsed.invoice.agreementBody).toBe('Payment due within 15 days of receipt.');
    expect(parsed.invoice.agreementAcceptedAt).toBe('2026-07-01T12:00:00.000Z');
  });

  it('splitPdfWord keeps normal words intact, zero-hyphen wraps long URLs/IDs, and delegates CJK', () => {
    expect(splitPdfWord('Invoice')).toEqual(['Invoice']);
    expect(splitPdfWord('Administration')).toEqual(['Administration']);

    const urlParts = splitPdfWord('https://www.egretbill.com/s/abcdef1234567890');
    expect(urlParts.length).toBeGreaterThan(1);
    for (const part of urlParts) {
      expect(typeof part).toBe('object');
      if (typeof part === 'object') {
        expect(part.hyphen).toBeNull();
        expect(Array.from(part.string).length).toBeLessThanOrEqual(12);
      }
    }

    const fallback = vi.fn((w: string) => [w.slice(0, 2), w.slice(2)]);
    expect(splitPdfWord('請求書番号', fallback)).toEqual(['請求', '書番号']);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('TaxSummaryDocument omits per-table 1099-NEC headers/labels for non-USD currencies under US filing profile', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'CAD' });
    await handle.db.insert(schema.invoices).values({
      organizationId: ws.organization.id,
      invoiceNumber: 'INV-CAD-DOC-1',
      publicToken: randomUUID(),
      status: 'Paid',
      issueDate: '2026-03-15',
      dueDate: '2026-03-30',
      currencyCode: 'CAD',
      currencySymbol: '$',
      subtotalMu: 300_000,
      taxTotalMu: 0,
      grandTotalMu: 300_000,
      amountPaidMu: 300_000,
      balanceDueMu: 0,
      clientSnapshot: { name: 'Maple Co', email: 'ap@maple.ca', address: 'Toronto' },
    });
    await handle.db.insert(schema.expenses).values({
      organizationId: ws.organization.id,
      expenseDate: '2026-04-05',
      vendor: 'North Dev Inc',
      category: 'Contractors & Freelancers',
      currencyCode: 'CAD',
      amountMu: 250_000,
      taxMu: 0,
      isContractorPayment: true,
      deductibility: 'yes',
    });

    const summary = await buildWorkspaceTaxSummary(
      handle.db,
      ws.organization.id,
      resolveTaxPeriodFilter({ taxYear: 2026 })
    );

    const markup = renderToStaticMarkup(
      React.createElement(TaxSummaryDocument, {
        profile: {
          name: 'Studio North',
          ownerName: 'Alex Rivera',
          taxId: '12-3456789',
          address: 'Seattle, WA',
          email: 'tax@studio.test',
        },
        period: summary.period,
        filingProfile: 'us',
        byCurrency: summary.byCurrency,
        readinessChecks: [],
        craGstCliff: null,
        generatedAtIso: '2026-07-01T00:00:00.000Z',
      })
    );

    expect(markup).toContain('Client Annual Income Summary (CAD)');
    expect(markup).toContain('Outbound Contractor Payments (CAD) — Subcontractor Payouts');
    expect(markup).toContain('Recorded');
    expect(markup).not.toContain('1099-NEC Received Check');
    expect(markup).not.toContain('1099-NEC Issued By You');
  });

  it('Public copy & single-plus New Workspace: buyerGuides 20 cols, blogs 2026/2027 1099-NEC, and no "+ New Workspace"', () => {
    const guidesJson = JSON.stringify(BUYER_GUIDES);
    expect(guidesJson).toContain('20 financial and status columns');
    expect(guidesJson).not.toContain('15 financial and status columns');

    const post18 = BLOG_POSTS.find((p) =>
      JSON.stringify(p).includes('IRS Form W-9 & Form 1099-NEC Thresholds')
    );
    expect(post18).toBeDefined();
    const post18Json = JSON.stringify(post18);
    expect(post18Json).toContain('$2,000 in 2026 / $2,100 in 2027');
    expect(post18Json).not.toContain('$600 Rule');

    const multiWsPlan: WorkspacePlanInfo = {
      ...GUEST_PLAN_INFO,
      mode: 'cloud',
      effectivePlan: 'pro',
      role: 'owner',
      workspaces: [
        {
          id: 'org_1',
          name: 'Primary',
          type: 'personal',
          plan: 'pro',
          effectivePlan: 'pro',
          role: 'owner',
          seatsPurchased: 1,
        },
      ],
    };

    const bizHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(BusinessSettings, {
          profile: DEFAULT_BUSINESS_PROFILE,
          mode: 'cloud',
          planInfo: multiWsPlan,
          onSaveProfile: async () => ({}),
          onClearProfile: async () => ({}),
        })
      )
    );
    expect(bizHtml).toContain('New Workspace');
    expect(bizHtml).not.toContain('+ New Workspace');

    const bkHtml = renderToStaticMarkup(React.createElement(BookkeeperConsoleClient));
    expect(bkHtml).not.toContain('+ New Workspace');
  });

  it('PR #72 XRechnung: gates SEPA PaymentMeansCode 58 on EUR currency and exports PayableAmount 0.00 for settled withholding invoices', () => {
    const profile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: 'Euro Studio GmbH',
      email: 'ap@euro.example',
      address: 'Friedrichstrasse 1\n10117 Berlin\nGermany',
      taxId: 'DE123456789',
      defaultCurrency: 'EUR',
      defaultCurrencySymbol: '€',
    };

    // 1. Valid IBAN on non-EUR (USD) invoice must NOT emit SEPA code 58
    const usdInv = createBlankInvoice(profile, 'INV-USD-IBAN', {
      withSampleItem: false,
      now: new Date(2026, 6, 1),
    });
    usdInv.currencyCode = 'USD';
    usdInv.currencySymbol = '$';
    usdInv.taxRate = 0;
    usdInv.clientName = 'US Buyer';
    usdInv.clientAddress = '1 Main St, New York';
    usdInv.paymentInstructions = 'IBAN DE89370400440532013000';
    usdInv.lineItems = [
      {
        id: 'li-usd',
        description: 'Consulting',
        quantity: 1,
        unitType: 'flat',
        unitPrice: 1000,
        discount: 0,
        taxable: false,
      },
    ];
    const usdXml = buildXRechnungXml(usdInv, profile);
    expect(usdXml).toContain('<cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>');
    expect(usdXml).not.toContain('<cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>');

    // 2. Settled withholding invoice (EUR 1,000 + 10% WHT, amountPaid = 900) exports PayableAmount = 0.00
    const eurWhtInv = createBlankInvoice(profile, 'RE-WHT-900', {
      withSampleItem: false,
      now: new Date(2026, 6, 1),
    });
    eurWhtInv.currencyCode = 'EUR';
    eurWhtInv.currencySymbol = '€';
    eurWhtInv.taxRate = 0;
    eurWhtInv.withholdingRateBps = 1000;
    eurWhtInv.status = 'Paid';
    eurWhtInv.amountPaid = 900;
    eurWhtInv.clientName = 'DE Buyer';
    eurWhtInv.clientAddress = 'Musterstrasse 1\n10115 Berlin\nGermany';
    eurWhtInv.paymentInstructions = 'IBAN DE89370400440532013000';
    eurWhtInv.lineItems = [
      {
        id: 'li-wht',
        description: 'Engineering',
        quantity: 1,
        unitType: 'flat',
        unitPrice: 1000,
        discount: 0,
        taxable: false,
      },
    ];
    const whtXml = buildXRechnungXml(eurWhtInv, profile);
    expect(whtXml).toContain('<cbc:PaymentMeansCode>58</cbc:PaymentMeansCode>');
    expect(whtXml).toContain('<cbc:PrepaidAmount currencyID="EUR">1000.00</cbc:PrepaidAmount>');
    expect(whtXml).toContain('<cbc:PayableAmount currencyID="EUR">0.00</cbc:PayableAmount>');
  });

  it('PR #72 XRechnung Refinement: tax-inclusive late-fee discount allocation & 100% withholding Paid invoice', () => {
    const profile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: 'Euro Studio GmbH',
      email: 'ap@euro.example',
      address: 'Friedrichstrasse 1\n10117 Berlin\nGermany',
      taxId: 'DE123456789',
      defaultCurrency: 'EUR',
      defaultCurrencySymbol: '€',
    };

    // 1. EUR, inclusive 19% VAT, 3 x EUR 10 taxable lines, 90% discount, active EUR 25 non-taxable late fee
    const inv = createBlankInvoice(profile, 'RE-INCL-LF-1', {
      withSampleItem: false,
      now: new Date(2026, 6, 1),
    });
    inv.currencyCode = 'EUR';
    inv.currencySymbol = '€';
    inv.taxMode = 'inclusive';
    inv.taxRate = 19;
    inv.invoiceDiscountType = 'percent';
    inv.invoiceDiscountValue = 90;
    inv.clientName = 'DE Buyer';
    inv.clientAddress = 'Musterstrasse 1\n10115 Berlin\nGermany';
    inv.paymentInstructions = 'IBAN DE89370400440532013000';
    inv.lateFeeRule = {
      enabled: true,
      mode: 'flat',
      value: 25,
      graceDays: 5,
      label: 'Late Fee',
      currencyCode: 'EUR',
    };
    inv.lateFeeAppliedAt = '2026-07-10T00:00:00.000Z';
    inv.lateFeeAmount = 25;
    (inv as typeof inv & { lateFeeLineItemId?: string }).lateFeeLineItemId = 'lf-1';
    inv.lineItems = [
      { id: 't1', description: 'Task 1', quantity: 1, unitType: 'unit', unitPrice: 10, discount: 0, taxable: true },
      { id: 't2', description: 'Task 2', quantity: 1, unitType: 'unit', unitPrice: 10, discount: 0, taxable: true },
      { id: 't3', description: 'Task 3', quantity: 1, unitType: 'unit', unitPrice: 10, discount: 0, taxable: true },
      { id: 'lf-1', description: 'Late Fee', quantity: 1, unitType: 'flat', unitPrice: 25, discount: 0, taxable: false },
    ];

    const expectedTotals = calculateInvoiceTotals(
      inv.lineItems,
      inv.invoiceDiscountType,
      inv.invoiceDiscountValue,
      inv.taxRate,
      0,
      0,
      inv.status,
      inv.currencyCode,
      { taxInclusive: true, lateFeeLineItemId: 'lf-1' }
    );
    const xml = buildXRechnungXml(inv, profile);

    const lineMatches = [...xml.matchAll(/<cac:InvoiceLine>[\s\S]*?<cbc:LineExtensionAmount currencyID="EUR">([0-9.-]+)<\/cbc:LineExtensionAmount>/g)];
    expect(lineMatches).toHaveLength(4);
    const lineSumCents = lineMatches.reduce((acc, m) => acc + Math.round(Number(m[1]) * 100), 0);

    const lmtBlock = /<cac:LegalMonetaryTotal>[\s\S]*?<\/cac:LegalMonetaryTotal>/.exec(xml)?.[0] ?? '';
    const lmtLineExt = Number(/<cbc:LineExtensionAmount currencyID="EUR">([0-9.-]+)<\/cbc:LineExtensionAmount>/.exec(lmtBlock)?.[1] ?? NaN);
    const lmtTaxIncl = Number(/<cbc:TaxInclusiveAmount currencyID="EUR">([0-9.-]+)<\/cbc:TaxInclusiveAmount>/.exec(lmtBlock)?.[1] ?? NaN);
    expect(Math.round(lmtLineExt * 100)).toBe(lineSumCents);
    expect(lmtTaxIncl).toBe(expectedTotals.grandTotal);

    // 2. Paid EUR 1,000 invoice with 100% withholding (withholdingRateBps: 10000, amountPaid: 0, status: 'Paid')
    const fullWhtInv = createBlankInvoice(profile, 'RE-WHT-100PCT', {
      withSampleItem: false,
      now: new Date(2026, 6, 1),
    });
    fullWhtInv.currencyCode = 'EUR';
    fullWhtInv.currencySymbol = '€';
    fullWhtInv.taxRate = 0;
    fullWhtInv.withholdingRateBps = 10000;
    fullWhtInv.status = 'Paid';
    fullWhtInv.amountPaid = 0;
    fullWhtInv.clientName = 'DE Buyer';
    fullWhtInv.clientAddress = 'Musterstrasse 1\n10115 Berlin\nGermany';
    fullWhtInv.paymentInstructions = 'IBAN DE89370400440532013000';
    fullWhtInv.lineItems = [
      { id: 'w1', description: 'Contract', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false },
    ];

    const fullWhtXml = buildXRechnungXml(fullWhtInv, profile);
    expect(fullWhtXml).toContain('<cbc:PrepaidAmount currencyID="EUR">1000.00</cbc:PrepaidAmount>');
    expect(fullWhtXml).toContain('<cbc:PayableAmount currencyID="EUR">0.00</cbc:PayableAmount>');
  });

  it('PR #72 Draft Approve: recalculates totals with inherited taxMode/secondaryTax and subtracts withholding from balanceDueMu', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'CAD' });
    mockOrgSession(handle, ws, 'pro');

    const [sourceInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'QT-INCL-WHT',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'CAD',
        currencySymbol: '$',
        taxMode: 'inclusive',
        withholdingRateBps: 1000,
        taxRateBps: 500,
        taxRatePpm: 50_000,
        subtotalMu: 100_000,
        taxTotalMu: 4_762,
        grandTotalMu: 100_000,
        balanceDueMu: 90_000,
        issuerSnapshot: {
          name: 'Quebec Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
          secondaryTaxRate: 9.975,
        },
        clientSnapshot: { name: 'Client QC', email: 'qc@client.test', address: 'Montreal' },
      })
      .returning();

    const [draft] = await handle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: ws.organization.id,
        sourceChannel: 'change_order',
        sourceInvoiceId: sourceInv.id,
        fromAddress: ws.user.email,
        subject: 'Inclusive + Secondary + WHT CO',
        senderAuthStatus: 'pass',
        rawSanitizedText: 'Extra work: $1000',
        extractedJson: { isChangeOrder: true, currencyCode: 'CAD' },
        computedPreviewJson: {
          currencyCode: 'CAD',
          taxRatePercent: 5,
          lineItems: [
            {
              id: 'li-1',
              description: 'Inclusive Scope',
              quantity: 1,
              unitType: 'flat',
              unitPrice: 1000,
              discount: 0,
              taxable: true,
            },
          ],
          subtotalMu: 100_000,
          taxTotalMu: 5_000,
          grandTotalMu: 105_000,
        },
        reviewStatus: 'pending',
      })
      .returning();

    const res = await DRAFT_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${draft.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: draft.id }) }
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.invoice.taxMode).toBe('inclusive');
    expect(body.invoice.withholdingRateBps).toBe(1000);
    // Inclusive 5% + 9.975% on $1,000 keeps grandTotal at $1,000 (100_000 mu), and 10% WHT makes balanceDueMu = 90_000
    expect(body.invoice.grandTotal).toBe(1000);
    expect(body.invoice.balanceDue).toBe(900);
    const [dbInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, body.invoice.id));
    expect(dbInv.balanceDueMu).toBe(computeNetPayableMu(dbInv.grandTotalMu, 1000));
  });

  it('PR #72 Scoped Snooze Resume: single-invoice payment-sent resolve leaves unrelated invoice snooze untouched and marks action undone', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const token = 'scoped_tok_1234567890abcdef';
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Scoped Client',
        email: 'scoped@client.test',
        address: 'Boston, MA',
        statementToken: token,
      })
      .returning();

    const [inv1, inv2] = await handle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ws.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-SCOPED-1',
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
          reminderEnabled: true,
          clientSnapshot: { name: 'Scoped Client', email: 'scoped@client.test', address: 'Boston' },
        },
        {
          organizationId: ws.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-SCOPED-2',
          publicToken: randomUUID(),
          status: 'Sent',
          issueDate: '2026-06-02',
          dueDate: '2026-06-16',
          currencyCode: 'USD',
          currencySymbol: '$',
          subtotalMu: 75_000,
          taxTotalMu: 0,
          grandTotalMu: 75_000,
          balanceDueMu: 75_000,
          reminderEnabled: true,
          reminderSnoozedUntil: '2026-12-31',
          clientSnapshot: { name: 'Scoped Client', email: 'scoped@client.test', address: 'Boston' },
        },
      ])
      .returning();

    const signed = signStatementAction(token, 'payment_sent');
    const [exp, sig] = signed.split('.');
    const paidRes = await CLIENT_HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/payment-sent`, 'POST', {
        senderName: 'Scoped Client',
        senderEmail: 'scoped@client.test',
        method: 'ach',
        invoiceId: inv1.id,
        sig,
        exp,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(paidRes.status).toBe(200);

    const [thread] = await handle.db.select().from(schema.arInboxThreads);
    const [snoozeActionBefore] = await handle.db.select().from(schema.agentActions);
    expect(snoozeActionBefore.actionType).toBe('ar.payment_sent_snooze');
    expect(snoozeActionBefore.status).toBe('executed');

    const resolveRes = await INBOX_RESOLVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${thread.id}/resolve`, 'POST', {
        status: 'resolved',
        resumeReminders: true,
      }),
      { params: Promise.resolve({ id: thread.id }) }
    );
    expect(resolveRes.status).toBe(200);

    const [afterInv1] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv1.id));
    const [afterInv2] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv2.id));
    expect(afterInv1.reminderSnoozedUntil).toBeNull();
    expect(afterInv2.reminderSnoozedUntil).toBe('2026-12-31'); // Unrelated manual snooze preserved!

    const [snoozeActionAfter] = await handle.db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.id, snoozeActionBefore.id));
    expect(snoozeActionAfter.status).toBe('undone');
  });

  it('PR #72 POST /api/pdf: strips agreement* fields on Guest and Free exports when !getEntitlements("free").estimateAgreements', async () => {
    handle = await createTestDb();
    const freeWs = await seedWorkspace(handle.db, { plan: 'free', defaultCurrency: 'USD' });

    const baseInv = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'EST-AGREE-1', {
      withSampleItem: true,
    });
    const invWithAgreement = {
      ...baseInv,
      documentType: 'estimate' as const,
      agreementTitle: 'Master Agreement',
      agreementBody: 'Full scope agreement terms.',
      agreementAcceptedAt: '2026-07-01T12:00:00.000Z',
    };

    const renderSpy = vi
      .spyOn(pdfRenderMod, 'renderInvoicePdf')
      .mockResolvedValue(Buffer.from('%PDF-1.4\n%mock\n'));
    vi.spyOn(turnstileMod, 'verifyTurnstile').mockResolvedValue(true);
    vi.spyOn(quotaMod, 'consumeGuestQuota').mockResolvedValue({
      allowed: true,
      used: 1,
      limit: 2,
      remaining: 1,
      resetsAt: '2026-07-02T00:00:00.000Z',
      retry: false,
    });
    vi.spyOn(monthlyQuotaMod, 'consumeFreeMonthlyQuota').mockResolvedValue({
      allowed: true,
      used: 1,
      limit: 10,
      remaining: 9,
      resetsAt: '2026-08-01T00:00:00.000Z',
      retry: false,
    });

    // 1. Guest branch (getOptionalOrgContext -> null)
    const optSpy = vi.spyOn(sessionMod, 'getOptionalOrgContext').mockResolvedValue(null);
    const guestRes = await PDF_POST(
      jsonReq('http://localhost:3000/api/pdf', 'POST', {
        invoice: invWithAgreement,
        profile: DEFAULT_BUSINESS_PROFILE,
        turnstileToken: 'test-token',
      })
    );
    expect(guestRes.status).toBe(200);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    const guestRenderedInv = renderSpy.mock.calls[0][0];
    expect(guestRenderedInv.agreementTitle).toBeUndefined();
    expect(guestRenderedInv.agreementBody).toBeUndefined();
    expect(guestRenderedInv.agreementAcceptedAt).toBeUndefined();

    // 2. Free branch (getOptionalOrgContext -> free workspace)
    optSpy.mockResolvedValue({
      user: freeWs.user,
      organization: { ...freeWs.organization, plan: 'free' },
      role: 'owner',
      effectivePlan: 'free',
      scoped: withOrgScope(freeWs.organization.id, handle.db),
    } as Awaited<ReturnType<typeof sessionMod.getOptionalOrgContext>>);
    const freeRes = await PDF_POST(
      jsonReq('http://localhost:3000/api/pdf', 'POST', {
        invoice: invWithAgreement,
        profile: DEFAULT_BUSINESS_PROFILE,
      })
    );
    expect(freeRes.status).toBe(200);
    expect(renderSpy).toHaveBeenCalledTimes(2);
    const freeRenderedInv = renderSpy.mock.calls[1][0];
    expect(freeRenderedInv.agreementTitle).toBeUndefined();
    expect(freeRenderedInv.agreementBody).toBeUndefined();
    expect(freeRenderedInv.agreementAcceptedAt).toBeUndefined();
  });
});
