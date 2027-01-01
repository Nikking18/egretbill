import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as CANCEL_POST } from '../../app/api/billing/cancel/route';
import { POST as CLIENT_HUB_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { POST as CLIENT_HUB_PAYMENT_SENT_POST } from '../../app/api/s/[token]/payment-sent/route';
import { POST as AUTOPILOT_UNDO_POST } from '../../app/api/v1/autopilot/actions/[id]/undo/route';
import { POST as DRAFT_APPROVE_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { POST as INBOX_RESOLVE_POST } from '../../app/api/v1/autopilot/inbox/[id]/resolve/route';
import { GET as CREDITS_GET } from '../../app/api/v1/credits/route';
import { DELETE as EXPENSE_RECEIPT_DELETE } from '../../app/api/v1/expenses/[id]/receipt/route';
import { GET as EXPORT_PACK_GET } from '../../app/api/v1/exports/pack/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as INVOICE_CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import { POST as INVOICE_CREDITS_POST } from '../../app/api/v1/invoices/[id]/credits/route';
import { GET as INVOICE_PDF_GET } from '../../app/api/v1/invoices/[id]/pdf/route';
import {
  PATCH as INVOICE_PATCH,
  PUT as INVOICE_PUT,
} from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as INVOICE_SHARE_EVENT_POST } from '../../app/api/v1/invoices/[id]/share-event/route';
import { POST as INVOICES_BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { GET as TAX_SUMMARY_GET } from '../../app/api/v1/reports/tax-summary/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { ClassicTemplate } from '../../components/templates/ClassicTemplate';
import { normalizeDodoSubscription, setBillingProviderForTests } from '../billing/dodo';
import { applySubscriptionSnapshot } from '../billing/sync';
import { calculateInvoiceTotals } from '../calculations';
import { createBlankInvoice } from '../invoiceDefaults';
import { LanguageProvider } from '../i18n/LanguageContext';
import { InvoiceDocument } from '../pdf/InvoiceDocument';
import * as pdfRenderMod from '../pdf/render';
import {
  getLatestInvoiceApprovals,
  isNonMaterialStatusOrPaymentAuditRow,
} from '../server/approvals';
import { signStatementAction } from '../server/clientActions';
import * as dbMod from '../server/db';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import {
  checkDualApprovalForSend,
  getInvoiceMaterialEditorUserIds,
  getLatestInvoiceEditorUserId,
  mergeDualApprovalMetadata,
  parseDualApprovalPolicy,
} from '../server/dualApproval';
import * as emailMod from '../server/email';
import { setResendClientForTests } from '../server/email';
import { runArAutomation, utcIsoDate } from '../server/arAutomation';
import * as remindersEmailMod from '../server/remindersEmail';
import { ApiError } from '../server/http';
import {
  buildOrgInboundAddress,
  handleArInboundEmailReply,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { matchDepositsToOpenInvoices } from '../server/paymentMatcher';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { serializeInvoice } from '../server/serializers';
import * as sessionMod from '../server/session';
import * as storageMod from '../server/storage';
import { buildWorkspaceTaxSummary } from '../server/taxSummary';
import { convertTimeEntriesToInvoice } from '../server/timeTracking';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { buildXRechnungXml } from '../xrechnung';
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
  plan: 'free' | 'pro' | 'business' = 'pro',
  overrides?: {
    user?: Partial<typeof ws.user>;
    organization?: Partial<typeof ws.organization>;
    role?: typeof ws.role;
  }
) {
  const user = { ...ws.user, emailVerified: true, ...overrides?.user };
  const organization = { ...ws.organization, plan, ...overrides?.organization };
  const role = overrides?.role ?? ws.role;
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
    user,
    organization,
    role,
    effectivePlan: plan,
    scoped: withOrgScope(organization.id, handle.db),
  } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);
}

describe('Phase 1 QA PR #72 & #73 Regression Suite', () => {
  let handle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    setBillingProviderForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    setBillingProviderForTests(null);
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

  it('Change Orders: inherits inclusive taxMode + secondaryTaxRate, preserves 3-decimal KWD, and supersedes prior pending draft', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'KWD' });
    mockOrgSession(handle, ws, 'pro');

    const [sourceInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-KWD-1',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'KWD',
        currencySymbol: 'KD',
        taxMode: 'inclusive',
        taxRateBps: 500,
        taxRatePpm: 50_000,
        subtotalMu: 100_000,
        taxTotalMu: 5_000,
        grandTotalMu: 105_000,
        balanceDueMu: 105_000,
        issuerSnapshot: {
          name: 'Kuwait Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          secondaryTaxRate: 2,
          secondaryTaxLabel: 'Local Fee',
        },
        clientSnapshot: { name: 'Gulf Corp', email: 'gulf@corp.test', address: 'Kuwait City' },
      })
      .returning();

    const firstRes = await INVOICE_CHANGE_ORDER_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${sourceInv.id}/change-order`, 'POST', {
        scopeText: '10 hours of Extra consulting at 12.50/hr',
        allowDeterministicFallback: true,
      }),
      { params: Promise.resolve({ id: sourceInv.id }) }
    );
    expect(firstRes.status).toBe(201);
    const firstBody = await firstRes.json();
    const firstPreview = firstBody.draft.computedPreviewJson;
    expect(firstPreview.currencyCode).toBe('KWD');
    expect(firstPreview.taxMode).toBe('inclusive');
    expect(firstPreview.secondaryTaxRate).toBe(2);
    expect(firstPreview.secondaryTaxLabel).toBe('Local Fee');
    expect(firstPreview.grandTotalMu).toBe(125_000); // 10 * 12.500 KWD = 125.000 KWD = 125,000 fils
    expect(firstPreview.secondaryTaxTotalMu).toBeGreaterThan(0);

    // Re-submit with supersedeDraftId -> marks first pending draft rejected + writes audit log
    const secondRes = await INVOICE_CHANGE_ORDER_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${sourceInv.id}/change-order`, 'POST', {
        scopeText: '4 hours of Updated consulting at 15.00/hr',
        allowDeterministicFallback: true,
        supersedeDraftId: firstBody.draft.id,
      }),
      { params: Promise.resolve({ id: sourceInv.id }) }
    );
    expect(secondRes.status).toBe(201);
    const secondBody = await secondRes.json();
    expect(secondBody.draft.id).not.toBe(firstBody.draft.id);

    const [priorDraft] = await handle.db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.id, firstBody.draft.id));
    expect(priorDraft.reviewStatus).toBe('rejected');

    const auditRows = await handle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.action, 'autopilot.change_order_superseded'));
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].entityId).toBe(firstBody.draft.id);
  });

  it('approve/route.ts: preserves quantity: 0 line items and blocks queueSendWithCancelWindow up front on Dual Approval', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'business', defaultCurrency: 'USD' });
    const policyMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 10_000, // $100
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: policyMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });

    const [qtyZeroDraft] = await handle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: ws.organization.id,
        sourceChannel: 'paste',
        fromAddress: ws.user.email,
        subject: 'Zero-qty retainer line',
        senderAuthStatus: 'pass',
        rawSanitizedText: 'Placeholder item qty 0',
        extractedJson: {
          currencyCode: 'USD',
          clientName: 'Acme Zero',
          clientEmail: 'acme@zero.test',
          lineItems: [
            { description: 'Optional Phase', quantity: 0, unitType: 'unit', unitPrice: 500, taxable: false },
          ],
        },
        computedPreviewJson: {
          currencyCode: 'USD',
          taxRatePercent: 0,
          lineItems: [
            { id: '1', description: 'Optional Phase', quantity: 0, unitType: 'unit', unitPrice: 500, discount: 0, taxable: false },
          ],
          subtotalMu: 0,
          taxTotalMu: 0,
          grandTotalMu: 0,
        },
        reviewStatus: 'pending',
      })
      .returning();

    const zeroApproveRes = await DRAFT_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${qtyZeroDraft.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: qtyZeroDraft.id }) }
    );
    expect(zeroApproveRes.status).toBe(201);
    const zeroApproved = await zeroApproveRes.json();
    expect(zeroApproved.invoice.lineItems[0].quantity).toBe(0);
    expect(zeroApproved.invoice.grandTotal).toBe(0);

    // Above-threshold draft with queueSendWithCancelWindow=true fails up front with dual_approval_required
    const [dualDraft] = await handle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: ws.organization.id,
        sourceChannel: 'paste',
        fromAddress: ws.user.email,
        subject: 'High value draft',
        senderAuthStatus: 'pass',
        rawSanitizedText: 'Big project $500',
        extractedJson: {
          currencyCode: 'USD',
          clientName: 'Big Client',
          clientEmail: 'big@client.test',
          lineItems: [
            { description: 'Build', quantity: 1, unitType: 'item', unitPrice: 500, taxable: false },
          ],
        },
        computedPreviewJson: {
          currencyCode: 'USD',
          taxRatePercent: 0,
          lineItems: [
            { id: '1', description: 'Build', quantity: 1, unitType: 'item', unitPrice: 500, discount: 0, taxable: false },
          ],
          subtotalMu: 50_000,
          taxTotalMu: 0,
          grandTotalMu: 50_000,
        },
        reviewStatus: 'pending',
      })
      .returning();

    const blockedRes = await DRAFT_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${dualDraft.id}/approve`, 'POST', {
        queueSendWithCancelWindow: true,
        sendToEmail: 'big@client.test',
      }),
      { params: Promise.resolve({ id: dualDraft.id }) }
    );
    expect(blockedRes.status).toBe(403);
    const blockedBody = await blockedRes.json();
    expect(blockedBody.error).toBe('dual_approval_required');

    // Rolled back cleanly: no invoice or autopilot job created
    const [stillPending] = await handle.db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.id, dualDraft.id));
    expect(stillPending.reviewStatus).toBe('pending');
    const jobs = await handle.db.select().from(schema.autopilotJobs);
    expect(jobs.length).toBe(0);
  });

  it('inboundRouting.ts boundary match (INV-10 vs INV-100) and paymentMatcher.ts Pass 2 non-overlapping allocations', async () => {
    handle = await createTestDb();
    process.env.INBOUND_ROUTING_SECRET = 'test_inbound_routing_secret_1234';
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Boundary Client',
        email: 'ap@boundary.test',
        address: '1 Boundary Rd',
      })
      .returning();

    const [inv10] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-10',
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
        clientSnapshot: { name: 'Boundary Client', email: 'ap@boundary.test', address: '1 Boundary Rd' },
      })
      .returning();

    const [inv100] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-100',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-02',
        dueDate: '2026-06-16',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 80_000,
        taxTotalMu: 0,
        grandTotalMu: 80_000,
        balanceDueMu: 80_000,
        reminderEnabled: true,
        clientSnapshot: { name: 'Boundary Client', email: 'ap@boundary.test', address: '1 Boundary Rd' },
      })
      .returning();

    await handle.db
      .update(schema.organization)
      .set({ inboundAddressSlug: ws.organization.slug })
      .where(eq(schema.organization.id, ws.organization.id));

    const toAddress = buildOrgInboundAddress('ar', ws.organization.slug);
    const routing = parseInboundRoutingAddress([toAddress]);
    expect(routing).not.toBeNull();

    const inboundRes = await handleArInboundEmailReply(handle.db, {
      routing: routing!,
      emailId: 'inbound_boundary_1',
      from: 'Boundary Client <ap@boundary.test>',
      subject: 'Re: Question regarding INV-100',
      text: 'Can you confirm the PO on INV-100?',
      headers: { 'Authentication-Results': 'mx.example.com; dkim=pass; spf=pass; dmarc=pass' },
    });
    expect(inboundRes.handled).toBe(true);

    const [afterInv10] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv10.id));
    const [afterInv100] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv100.id));
    expect(afterInv10.reminderEnabled).toBe(true); // INV-10 NOT matched by substring of INV-100
    expect(afterInv100.reminderEnabled).toBe(false);

    // paymentMatcher Pass 2: two partial deposits for the same invoice do not over-allocate remaining balance
    const matchRes = matchDepositsToOpenInvoices(
      [
        {
          fingerprint: 'fp-1',
          dateIso: '2026-06-10',
          amountMu: 30_000,
          currencyCode: 'USD',
          description: 'ACH INV-10 partial 1',
          reference: 'ACH-1',
          method: 'ach',
          payerHint: null,
          invoiceHints: ['INV-10'],
        },
        {
          fingerprint: 'fp-2',
          dateIso: '2026-06-11',
          amountMu: 30_000,
          currencyCode: 'USD',
          description: 'ACH INV-10 partial 2',
          reference: 'ACH-2',
          method: 'ach',
          payerHint: null,
          invoiceHints: ['INV-10'],
        },
        {
          fingerprint: 'fp-3',
          dateIso: '2026-06-12',
          amountMu: 20_000,
          currencyCode: 'USD',
          description: 'ACH INV-10 final 200',
          reference: 'ACH-3',
          method: 'ach',
          payerHint: null,
          invoiceHints: ['INV-10'],
        },
      ],
      [
        {
          id: inv10.id,
          invoiceNumber: 'INV-10',
          status: 'Sent',
          issueDate: '2026-06-01',
          dueDate: '2026-06-15',
          currencyCode: 'USD',
          balanceDueMu: 50_000,
          clientId: client.id,
          clientName: 'Boundary Client',
          clientCompany: '',
          clientEmail: 'ap@boundary.test',
        },
      ],
      new Set<string>()
    );

    expect(matchRes[0].bucket).toBe('split_or_partial');
    expect(matchRes[0].allocations.map((a) => a.invoiceId)).toEqual([inv10.id]);
    // Remaining on INV-10 is 20,000, so dep-2 (30,000 > 20,000) must NOT match INV-10, while dep-3 (20,000 <= 20,000) CAN match
    expect(matchRes[1].bucket).toBe('unmatched');
    expect(matchRes[2].bucket).toBe('split_or_partial');
    expect(matchRes[2].allocations.map((a) => a.invoiceId)).toEqual([inv10.id]);
  });

  it('Client Hub: undo for ar.payment_sent_snooze & ar.client_hub_snooze, resolve preserves sibling payment-sent snooze, no snooze shortening, and 200-char senderName', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const token = 'hub_tok_regression_1234567890';
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Hub Co',
        email: 'ap@hubco.test',
        address: '10 Hub Way',
        statementToken: token,
      })
      .returning();

    const [inv1] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-H1',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 40_000,
        taxTotalMu: 0,
        grandTotalMu: 40_000,
        balanceDueMu: 40_000,
        reminderEnabled: true,
        reminderSnoozedUntil: '2099-12-31',
        clientSnapshot: { name: 'Hub Co', email: 'ap@hubco.test', address: '10 Hub Way' },
      })
      .returning();

    const [inv2] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-H2',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 60_000,
        taxTotalMu: 0,
        grandTotalMu: 60_000,
        balanceDueMu: 60_000,
        reminderEnabled: true,
        clientSnapshot: { name: 'Hub Co', email: 'ap@hubco.test', address: '10 Hub Way' },
      })
      .returning();

    const longName = 'A'.repeat(200);
    // 1. 200-char senderName accepted + does NOT shorten inv1's 2099-12-31 snooze
    const msgRes = await CLIENT_HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/message`, 'POST', {
        senderName: longName,
        senderEmail: 'ap@hubco.test',
        topic: 'question',
        message: 'Checking INV-H1 PO.',
        invoiceId: inv1.id,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(msgRes.status).toBe(200);

    const [inv1AfterMsg] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv1.id));
    expect(inv1AfterMsg.reminderSnoozedUntil).toBe('2099-12-31');

    // 2. Payment-sent on inv2 with 200-char senderName creates sibling snoozed thread
    const signed = signStatementAction(token, 'payment_sent');
    const [exp, sig] = signed.split('.');
    const paidRes = await CLIENT_HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/payment-sent`, 'POST', {
        senderName: longName,
        senderEmail: 'ap@hubco.test',
        method: 'bank_transfer',
        invoiceId: inv2.id,
        sig,
        exp,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(paidRes.status).toBe(200);

    // 3. Resolving inv1's client_hub_message thread preserves inv2's sibling payment-sent snooze
    const threads = await handle.db.select().from(schema.arInboxThreads);
    const msgThread = threads.find((t) => t.invoiceId === inv1.id);
    const payThread = threads.find((t) => t.invoiceId === inv2.id);
    expect(msgThread).toBeDefined();
    expect(payThread).toBeDefined();

    const resolveMsgRes = await INBOX_RESOLVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${msgThread!.id}/resolve`, 'POST', {
        status: 'resolved',
        resumeReminders: true,
      }),
      { params: Promise.resolve({ id: msgThread!.id }) }
    );
    expect(resolveMsgRes.status).toBe(200);

    const [inv1AfterResolve] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv1.id));
    const [inv2AfterResolve] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv2.id));
    expect(inv1AfterResolve.reminderSnoozedUntil).toBeNull();
    expect(inv2AfterResolve.reminderSnoozedUntil).not.toBeNull();

    // 4. Undo ar.payment_sent_snooze resolves payThread & clears inv2 snooze;
    //    and a fresh client_hub_message snooze can be undone via ar.client_hub_snooze
    const actions = await handle.db.select().from(schema.agentActions);
    const payAction = actions.find((a) => a.actionType === 'ar.payment_sent_snooze');
    expect(payAction).toBeDefined();

    const undoPayRes = await AUTOPILOT_UNDO_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/actions/${payAction!.id}/undo`, 'POST', {}),
      { params: Promise.resolve({ id: payAction!.id }) }
    );
    expect(undoPayRes.status).toBe(200);
    const undoPayBody = await undoPayRes.json();
    expect(undoPayBody.undone).toBe(true);

    const [inv2AfterUndo] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv2.id));
    expect(inv2AfterUndo.reminderSnoozedUntil).toBeNull();

    // Create a fresh client_hub_message snooze on inv1 and undo it directly via ar.client_hub_snooze
    const msg2Res = await CLIENT_HUB_MESSAGE_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/message`, 'POST', {
        senderName: longName,
        senderEmail: 'ap@hubco.test',
        topic: 'w9',
        message: 'Need W-9 form for INV-H1.',
        invoiceId: inv1.id,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(msg2Res.status).toBe(200);
    const freshActions = await handle.db
      .select()
      .from(schema.agentActions)
      .orderBy(desc(schema.agentActions.createdAt));
    const hubAction = freshActions.find(
      (a) => a.actionType === 'ar.client_hub_snooze' && a.status === 'executed'
    );
    expect(hubAction).toBeDefined();

    const undoHubRes = await AUTOPILOT_UNDO_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/actions/${hubAction!.id}/undo`, 'POST', {}),
      { params: Promise.resolve({ id: hubAction!.id }) }
    );
    expect(undoHubRes.status).toBe(200);
    const undoHubBody = await undoHubRes.json();
    expect(undoHubBody.undone).toBe(true);
    const [inv1AfterUndo] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv1.id));
    expect(inv1AfterUndo.reminderSnoozedUntil).toBeNull();
  });

  it('Batch Draft PDF renders Sent status, PUT status/Paid by Approver avoids self-taint, and send-email/share-event return dual_approval_required', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, {
      email: 'creator@biz.test',
      plan: 'business',
      defaultCurrency: 'USD',
    });

    const policyMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 100_000, // $1,000
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: policyMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const approverId = `usr_approver_${randomUUID().slice(0, 8)}`;
    await handle.db.insert(schema.user).values({
      id: approverId,
      name: 'Approver User',
      email: 'approver@biz.test',
      emailVerified: true,
    });
    await handle.db.insert(schema.member).values({
      id: `mem_approver_${randomUUID().slice(0, 8)}`,
      organizationId: ws.organization.id,
      userId: approverId,
      role: 'admin',
    });

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Enterprise Client',
        email: 'ap@ent.test',
        address: '100 Ent Ave',
        statementToken: 'stmt_ent_1234567890abcdef',
      })
      .returning();

    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });

    const basePayload = {
      invoiceNumber: 'INV-DUAL-1',
      status: 'Draft',
      date: '2026-06-01',
      dueDate: '2026-06-15',
      currencyCode: 'USD',
      currencySymbol: '$',
      taxRate: 0,
      invoiceDiscountType: 'flat',
      invoiceDiscountValue: 0,
      shippingFee: 0,
      amountPaid: 0,
      clientId: client.id,
      clientName: 'Enterprise Client',
      clientEmail: 'ap@ent.test',
      clientAddress: '100 Ent Ave',
      lineItems: [
        {
          description: 'Enterprise License',
          quantity: 1,
          unitType: 'item',
          unitPrice: 2000,
          discount: 0,
          taxable: false,
        },
      ],
    };
    const createDualRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', basePayload)
    );
    expect(createDualRes.status).toBe(201);
    const { invoice: unapprovedInv } = await createDualRes.json();

    // 1. send-email & share-event return dual_approval_required error code when unapproved
    const sendErrRes = await INVOICE_SEND_EMAIL_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unapprovedInv.id}/send-email`, 'POST', {
        to: 'ap@ent.test',
      }),
      { params: Promise.resolve({ id: unapprovedInv.id }) }
    );
    expect(sendErrRes.status).toBe(403);
    expect((await sendErrRes.json()).error).toBe('dual_approval_required');

    const shareErrRes = await INVOICE_SHARE_EVENT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unapprovedInv.id}/share-event`, 'POST', {
        channel: 'link',
      }),
      { params: Promise.resolve({ id: unapprovedInv.id }) }
    );
    expect(shareErrRes.status).toBe(403);
    expect((await shareErrRes.json()).error).toBe('dual_approval_required');

    // 2. Approver approves invoice, then executes PUT status='Sent' (and later Paid) without self-tainting
    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver@biz.test', name: 'Approver User' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });

    const approveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unapprovedInv.id}/approve`, 'POST', {
        note: 'Verified',
      }),
      { params: Promise.resolve({ id: unapprovedInv.id }) }
    );
    expect(approveRes.status).toBe(200);

    const putSentRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unapprovedInv.id}`, 'PUT', {
        ...basePayload,
        status: 'Sent',
      }),
      { params: Promise.resolve({ id: unapprovedInv.id }) }
    );
    expect(putSentRes.status).toBe(200);

    const putPaidRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${unapprovedInv.id}`, 'PUT', {
        ...basePayload,
        status: 'Paid',
        amountPaid: 2000,
      }),
      { params: Promise.resolve({ id: unapprovedInv.id }) }
    );
    expect(putPaidRes.status).toBe(200);

    const latestEditorId = await getLatestInvoiceEditorUserId(
      handle.db,
      ws.organization.id,
      unapprovedInv.id
    );
    expect(latestEditorId).toBeNull(); // Approver status/Paid PUTs did NOT taint Dual Approval

    expect(
      isNonMaterialStatusOrPaymentAuditRow({
        action: 'invoice.updated',
        diffJson: {
          previousStatus: 'Sent',
          nextStatus: 'Paid',
          previousAmountPaidMu: 0,
          nextAmountPaidMu: 200_000,
          previousGrandTotalMu: 200_000,
          nextGrandTotalMu: 200_000,
          statusOrPaymentOnly: true,
        },
      })
    ).toBe(true);
    expect(
      isNonMaterialStatusOrPaymentAuditRow({
        action: 'invoice.updated',
        diffJson: {
          previousStatus: 'Sent',
          nextStatus: 'Paid',
          previousAmountPaidMu: 0,
          nextAmountPaidMu: 200_000,
          previousGrandTotalMu: 200_000,
          nextGrandTotalMu: 200_000,
          statusOrPaymentOnly: false,
        },
      })
    ).toBe(false);

    // 3. batch/route.ts renders Draft PDF with status 'Sent' and forwards clientHubUrl
    const [batchDraftInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        clientId: client.id,
        invoiceNumber: 'INV-BATCH-DRAFT',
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
        clientSnapshot: { name: 'Enterprise Client', email: 'ap@ent.test', address: '100 Ent Ave' },
      })
      .returning();

    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });

    const renderSpy = vi
      .spyOn(pdfRenderMod, 'renderInvoicePdf')
      .mockResolvedValue(Buffer.from('%PDF-1.4 mock'));
    const sendSpy = vi
      .spyOn(emailMod, 'sendInvoiceEmail')
      .mockResolvedValue({ id: 're_batch_1' });

    const batchRes = await INVOICES_BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'send',
        invoiceIds: [batchDraftInv.id],
      })
    );
    expect(batchRes.status).toBe(200);
    const batchBody = await batchRes.json();
    expect(batchBody.succeeded).toEqual([batchDraftInv.id]);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy.mock.calls[0][0].status).toBe('Sent');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        clientHubUrl: expect.stringContaining('/s/stmt_ent_1234567890abcdef'),
      })
    );

    // Ensure checkDualApprovalForSend recognizes non-tainted approval
    const dualPolicy = parseDualApprovalPolicy(policyMeta);
    const approvalsMap = await getLatestInvoiceApprovals(
      handle.db,
      ws.organization.id,
      [unapprovedInv.id]
    );
    const [updatedDualInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, unapprovedInv.id));
    const lines = await handle.db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, unapprovedInv.id));
    const dualCheck = checkDualApprovalForSend({
      policy: dualPolicy,
      invoice: updatedDualInv,
      defaultCurrencyCode: 'USD',
      lineItems: lines,
      latestApproval: approvalsMap.get(unapprovedInv.id),
      lastEditorUserId: latestEditorId,
    });
    expect(dualCheck.ok).toBe(true);

    // 4. CWE-863: Mixed PUT changing a line-item description AND status while keeping grandTotalMu unchanged
    //    must set statusOrPaymentOnly: false, keep actor in getLatestInvoiceEditorUserId, and block self-approval
    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });
    const mixedCreateRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        ...basePayload,
        invoiceNumber: 'INV-DUAL-MIXED',
      })
    );
    expect(mixedCreateRes.status).toBe(201);
    const { invoice: mixedInv } = await mixedCreateRes.json();

    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver@biz.test', name: 'Approver User' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    const mixedApproveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${mixedInv.id}/approve`, 'POST', {
        note: 'Initial approval',
      }),
      { params: Promise.resolve({ id: mixedInv.id }) }
    );
    expect(mixedApproveRes.status).toBe(200);

    // Creator sends the approved invoice
    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });
    const mixedSentRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${mixedInv.id}`, 'PUT', {
        ...basePayload,
        invoiceNumber: 'INV-DUAL-MIXED',
        status: 'Sent',
      }),
      { params: Promise.resolve({ id: mixedInv.id }) }
    );
    expect(mixedSentRes.status).toBe(200);

    // Approver executes mixed PUT changing status (Sent -> Draft) AND line-item description while keeping grandTotalMu unchanged
    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver@biz.test', name: 'Approver User' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    const mixedPutRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${mixedInv.id}`, 'PUT', {
        ...basePayload,
        invoiceNumber: 'INV-DUAL-MIXED',
        status: 'Draft',
        lineItems: [
          {
            description: 'Enterprise License (Amended Scope)',
            quantity: 1,
            unitType: 'item',
            unitPrice: 2000,
            discount: 0,
            taxable: false,
          },
        ],
      }),
      { params: Promise.resolve({ id: mixedInv.id }) }
    );
    expect(mixedPutRes.status).toBe(200);

    const [mixedAudit] = await handle.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, 'invoice.updated'),
          eq(schema.auditLogs.entityId, mixedInv.id)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt))
      .limit(1);
    expect(mixedAudit).toBeDefined();
    expect((mixedAudit.diffJson as Record<string, unknown>).statusOrPaymentOnly).toBe(false);
    expect(isNonMaterialStatusOrPaymentAuditRow(mixedAudit)).toBe(false);

    const mixedEditorId = await getLatestInvoiceEditorUserId(
      handle.db,
      ws.organization.id,
      mixedInv.id
    );
    expect(mixedEditorId).toBe(approverId);

    // Approver is blocked from self-approving their own mixed edit
    const selfApproveAfterMixedRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${mixedInv.id}/approve`, 'POST', {
        note: 'Self-approve amended invoice',
      }),
      { params: Promise.resolve({ id: mixedInv.id }) }
    );
    expect(selfApproveAfterMixedRes.status).toBe(403);

    const mixedApprovals = await getLatestInvoiceApprovals(
      handle.db,
      ws.organization.id,
      [mixedInv.id]
    );
    const [mixedUpdatedInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, mixedInv.id));
    const mixedLines = await handle.db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, mixedInv.id));
    const mixedDualCheck = checkDualApprovalForSend({
      policy: dualPolicy,
      invoice: mixedUpdatedInv,
      defaultCurrencyCode: 'USD',
      lineItems: mixedLines,
      latestApproval: mixedApprovals.get(mixedInv.id),
      lastEditorUserId: mixedEditorId,
    });
    expect(mixedDualCheck.ok).toBe(false);

    const mixedSendRes = await INVOICE_SEND_EMAIL_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${mixedInv.id}/send-email`, 'POST', {
        to: 'ap@ent.test',
      }),
      { params: Promise.resolve({ id: mixedInv.id }) }
    );
    expect(mixedSendRes.status).toBe(403);
    expect((await mixedSendRes.json()).error).toBe('dual_approval_required');

    // 5. CWE-200: batch/route.ts omits clientHubUrl when clientSnapshot.email differs from clients.email
    mockOrgSession(handle, ws, 'business', {
      organization: { metadata: policyMeta },
    });
    const [batchMismatchInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        clientId: client.id,
        invoiceNumber: 'INV-BATCH-MISMATCH',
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
        clientSnapshot: { name: 'Other Contact', email: 'other@ent.test', address: '100 Ent Ave' },
      })
      .returning();

    sendSpy.mockClear();
    const mismatchBatchRes = await INVOICES_BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'send',
        invoiceIds: [batchMismatchInv.id],
      })
    );
    expect(mismatchBatchRes.status).toBe(200);
    expect((await mismatchBatchRes.json()).succeeded).toEqual([batchMismatchInv.id]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].clientHubUrl).toBeUndefined();
  });

  it('Credits (?invoiceId= filter + Draft/quote/estimate guards), Time Tracking (by_project qty & defaultPaymentInstructions), and Expense receipt DELETE audit log', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    await handle.db
      .update(schema.businessProfiles)
      .set({
        defaultNotes: 'Thank you for your prompt business.',
        defaultPaymentInstructions: 'ACH Routing 111000025',
      })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Time Client',
        email: 'time@client.test',
        address: '123 Time St',
      })
      .returning();

    const [sentInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-CN-1',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 100_000,
        taxTotalMu: 0,
        grandTotalMu: 100_000,
        balanceDueMu: 100_000,
        clientSnapshot: { name: 'Time Client', address: '123 Time St' },
      })
      .returning();

    const [otherInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-CN-2',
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
        clientSnapshot: { name: 'Time Client', address: '123 Time St' },
      })
      .returning();

    const [draftInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-DRAFT-1',
        publicToken: randomUUID(),
        status: 'Draft',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 30_000,
        taxTotalMu: 0,
        grandTotalMu: 30_000,
        balanceDueMu: 30_000,
        clientSnapshot: { name: 'Time Client', address: '123 Time St' },
      })
      .returning();

    const [quoteInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'QT-1',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 30_000,
        taxTotalMu: 0,
        grandTotalMu: 30_000,
        balanceDueMu: 30_000,
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        clientSnapshot: { name: 'Time Client', address: '123 Time St' },
      })
      .returning();

    // Blocking credits on Draft (409) & quote (400)
    const draftCreditRes = await INVOICE_CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/credits`, 'POST', {
        amount: 50,
        reason: 'Discount',
      }),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(draftCreditRes.status).toBe(409);

    const quoteCreditRes = await INVOICE_CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${quoteInv.id}/credits`, 'POST', {
        amount: 50,
        reason: 'Discount',
      }),
      { params: Promise.resolve({ id: quoteInv.id }) }
    );
    expect(quoteCreditRes.status).toBe(400);

    // Issue credits on sentInv and otherInv, then verify GET /api/v1/credits?invoiceId=
    const c1 = await INVOICE_CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}/credits`, 'POST', {
        amount: 25,
        reason: 'Credit 1',
      }),
      { params: Promise.resolve({ id: sentInv.id }) }
    );
    expect(c1.status).toBe(201);

    const c2 = await INVOICE_CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${otherInv.id}/credits`, 'POST', {
        amount: 10,
        reason: 'Credit 2',
      }),
      { params: Promise.resolve({ id: otherInv.id }) }
    );
    expect(c2.status).toBe(201);

    const filteredRes = await CREDITS_GET(
      new Request(`http://localhost:3000/api/v1/credits?invoiceId=${sentInv.id}`)
    );
    expect(filteredRes.status).toBe(200);
    const filteredBody = await filteredRes.json();
    expect(filteredBody.credits).toHaveLength(1);
    expect(filteredBody.credits[0].invoiceId).toBe(sentInv.id);

    // convertTimeEntriesToInvoice: 10 min + 10 min = 20 min = 0.333 hrs (333 milli), NOT 167+167=334 milli
    // Also defaultPaymentInstructions mapped cleanly to paymentInstructions (not defaultNotes)
    const [t1, t2] = await handle.db
      .insert(schema.timeEntries)
      .values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          clientId: client.id,
          projectName: 'Sprint A',
          description: 'Part 1',
          entryDate: '2026-06-05',
          durationMinutes: 10,
          hourlyRateMu: 10_000,
          currencyCode: 'USD',
          isBillable: true,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          clientId: client.id,
          projectName: 'Sprint A',
          description: 'Part 2',
          entryDate: '2026-06-06',
          durationMinutes: 10,
          hourlyRateMu: 10_000,
          currencyCode: 'USD',
          isBillable: true,
        },
      ])
      .returning();

    const ctx = await sessionMod.requireOrgContext(new Request('http://localhost:3000'));
    const conv = await convertTimeEntriesToInvoice(
      handle.db,
      ctx,
      [t1.id, t2.id],
      'by_project'
    );
    const [convInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, conv.invoiceId));
    const convLines = await handle.db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, conv.invoiceId));
    expect(convLines[0].quantityMilli).toBe(333);
    expect(convInv.paymentInstructions).toBe('ACH Routing 111000025');
    expect(convInv.notes).toContain('Thank you for your prompt business.');

    // DELETE /api/v1/expenses/[id]/receipt writes expense.receipt_deleted audit log
    vi.spyOn(storageMod, 'getObjectStorage').mockReturnValue({
      put: vi.fn(),
      get: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof storageMod.getObjectStorage>);

    const [expense] = await handle.db
      .insert(schema.expenses)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'AWS',
        description: 'Cloud hosting',
        category: 'software',
        expenseDate: '2026-06-10',
        amountMu: 5_000,
        currencyCode: 'USD',
        receiptStorageKey: 'org/receipts/test.pdf',
        receiptFileName: 'test.pdf',
        receiptContentType: 'application/pdf',
        receiptSizeBytes: 1024,
      })
      .returning();

    const delReceiptRes = await EXPENSE_RECEIPT_DELETE(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expense.id}/receipt`, 'DELETE'),
      { params: Promise.resolve({ id: expense.id }) }
    );
    expect(delReceiptRes.status).toBe(200);

    const receiptAudits = await handle.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, 'expense.receipt_deleted'),
          eq(schema.auditLogs.entityId, expense.id)
        )
      );
    expect(receiptAudits).toHaveLength(1);
    expect(receiptAudits[0].diffJson).toMatchObject({
      fileName: 'test.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
    });
  });

  it('Public/PDF/Export/XRechnung: lateFeeLineItemId exemption, Cancelled balanceDue=0 & hidden signature, Free PDF 503 forwarding, exportVolume.exceedsLimits, exports/pack 413, XRechnung S/Z subtotals', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    // 1. serializeInvoice emits lateFeeLineItemId for custom-labeled late fee exemption on ClassicTemplate (/i/[token]) & InvoiceDocument (PDF)
    const customFeeLineId = randomUUID();
    const [lfRow] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-LF-CUSTOM',
        publicToken: randomUUID(),
        status: 'Overdue',
        issueDate: '2026-05-01',
        dueDate: '2026-05-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        discountType: 'percent',
        discountValue: 1_000,
        subtotalMu: 11_000,
        discountTotalMu: 1_000, // 10% of $100 service only ($10 late fee exempt)
        taxableSubtotalMu: 0,
        taxTotalMu: 0,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          lateFeeAppliedAt: '2026-05-20T00:00:00.000Z',
          lateFeeAmountMu: 1_000,
          lateFeeLineItemId: customFeeLineId,
          lateFeeRule: { enabled: true, mode: 'flat', value: 10, graceDays: 3, label: 'Admin Late Charge' },
        },
        clientSnapshot: { name: 'Client', address: '1 Main St' },
      })
      .returning();

    const lfLines = await handle.db
      .insert(schema.invoiceLineItems)
      .values([
        {
          id: randomUUID(),
          organizationId: ws.organization.id,
          invoiceId: lfRow.id,
          position: 0,
          description: 'Design Work',
          quantityMilli: 1000,
          unitType: 'unit',
          unitPriceMu: 10_000,
          discountMu: 0,
          taxable: false,
        },
        {
          id: customFeeLineId,
          organizationId: ws.organization.id,
          invoiceId: lfRow.id,
          position: 1,
          description: 'Overdue Penalty (Custom Label)',
          quantityMilli: 1000,
          unitType: 'unit',
          unitPriceMu: 1_000,
          discountMu: 0,
          taxable: false,
        },
      ])
      .returning();

    const serializedLf = serializeInvoice(lfRow, lfLines);
    expect((serializedLf as typeof serializedLf & { lateFeeLineItemId?: string }).lateFeeLineItemId).toBe(
      customFeeLineId
    );
    const tplHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(ClassicTemplate, {
          invoice: serializedLf,
          businessProfile: DEFAULT_BUSINESS_PROFILE,
        })
      )
    );
    // $100 - 10% ($10) + $10 exempt custom late fee = $100.00 (NOT $99.00 unexempted, NOT $109.90)
    expect(tplHtml).toContain('-$10.00');
    expect(tplHtml).not.toContain('-$11.00');
    expect(tplHtml).toMatch(/Total<\/span><span[^>]*>\$100\.00<\/span>/);
    expect(tplHtml).not.toContain('$99.00');
    expect(tplHtml).not.toContain('$109.90');
    expect(tplHtml).not.toContain('$109.89');

    // Without lateFeeLineItemId exemption, 10% applies to $110 -> -$11.00 discount & $99.00 Total
    const { lateFeeLineItemId: _omittedLfId, ...unexemptLf } = serializedLf as typeof serializedLf & {
      lateFeeLineItemId?: string;
    };
    void _omittedLfId;
    const unexemptHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(ClassicTemplate, {
          invoice: unexemptLf,
          businessProfile: DEFAULT_BUSINESS_PROFILE,
        })
      )
    );
    expect(unexemptHtml).toContain('-$11.00');
    expect(unexemptHtml).toMatch(/Total<\/span><span[^>]*>\$99\.00<\/span>/);

    // 2. Cancelled invoice: balanceDue === 0 and signature block hidden in InvoiceDocument
    const cancelledTotals = calculateInvoiceTotals(
      [{ id: '1', description: 'Work', quantity: 1, unitType: 'unit', unitPrice: 100, discount: 0, taxable: false }],
      'flat',
      0,
      0,
      0,
      0,
      'Cancelled',
      'USD'
    );
    expect(cancelledTotals.balanceDue).toBe(0);

    const cancelledInv = {
      ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-VOID-1'),
      status: 'Cancelled' as const,
      estimateApprovedAt: '2026-06-01T10:00:00.000Z',
      estimateApprovedBy: 'Jane Doe',
      agreementBody: 'Full Terms',
      agreementAcceptedAt: '2026-06-01T10:00:00.000Z',
      lineItems: [{ id: '1', description: 'Work', quantity: 1, unitType: 'unit' as const, unitPrice: 100, discount: 0, taxable: false }],
    };
    const voidMarkup = renderToStaticMarkup(
      React.createElement(InvoiceDocument, {
        invoice: cancelledInv,
        profile: DEFAULT_BUSINESS_PROFILE,
        totals: cancelledTotals,
        templateStyle: 'classic',
        currency: { code: 'USD', symbol: '$' },
        watermark: false,
        showLogo: false,
      })
    );
    expect(voidMarkup).not.toContain('Approved &amp; Signed');

    // 3. Free PDF 503 forwarding in /api/v1/invoices/[id]/pdf
    mockOrgSession(handle, ws, 'free');
    vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockRejectedValueOnce(
      new ApiError(503, 'service_unavailable', 'Renderer overloaded')
    );
    const pdf503Res = await INVOICE_PDF_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${lfRow.id}/pdf`),
      { params: Promise.resolve({ id: lfRow.id }) }
    );
    expect(pdf503Res.status).toBe(503);
    expect((await pdf503Res.json()).error).toBe('service_unavailable');

    // 4. exportVolume.exceedsLimits === true when partitionedParts.length > 1 (5,000 receipts + 1 invoice => 2 parts)
    mockOrgSession(handle, ws, 'pro');
    const [taxInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-TAX-1',
        publicToken: randomUUID(),
        status: 'Paid',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 10_000,
        taxTotalMu: 0,
        grandTotalMu: 10_000,
        amountPaidMu: 10_000,
        balanceDueMu: 0,
        clientSnapshot: { name: 'Tax Client', address: '1 Main St' },
      })
      .returning();

    const receiptRows = Array.from({ length: 5000 }, (_, i) => ({
      organizationId: ws.organization.id,
      createdByUserId: ws.user.id,
      vendor: `Vendor ${i}`,
      description: 'Receipt',
      category: 'other',
      expenseDate: '2026-06-05',
      amountMu: 100,
      currencyCode: 'USD',
      receiptStorageKey: `r/${i}.pdf`,
      receiptFileName: `${i}.pdf`,
      receiptContentType: 'application/pdf',
      receiptSizeBytes: 10,
    }));
    for (let i = 0; i < receiptRows.length; i += 1000) {
      await handle.db.insert(schema.expenses).values(receiptRows.slice(i, i + 1000));
    }

    const summary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
      taxYear: '2026',
      regime: 'calendar',
    });
    expect(summary.exportVolume.invoicePdfCount).toBe(2);
    expect(summary.exportVolume.suggestedParts.length).toBe(2);
    expect(summary.exportVolume.exceedsLimits).toBe(true);

    // 5. exports/pack pdfLineRows overflow 413
    const realSelect = handle.db.select.bind(handle.db);
    vi.spyOn(dbMod, 'ensureDbReady').mockResolvedValue({
      ...handle.db,
      select: ((fields?: unknown) => {
        if (fields === undefined) {
          const qb = realSelect();
          const realFrom = qb.from.bind(qb);
          return {
            ...qb,
            from: (table: unknown) => {
              if (table === schema.invoiceLineItems) {
                return {
                  where: () => ({
                    orderBy: async () => new Array(250_001).fill({ id: 'li', invoiceId: taxInv.id }),
                  }),
                };
              }
              return realFrom(table as never);
            },
          };
        }
        return realSelect(fields as never);
      }) as typeof handle.db.select,
    } as typeof handle.db);

    const pack413Res = await EXPORT_PACK_GET(
      new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=calendar')
    );
    expect(pack413Res.status).toBe(413);
    expect((await pack413Res.json()).error).toBe('payload_too_large');

    // 6. XRechnung S/Z subtotal edge cases
    const baseProfile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: 'DE Studio',
      address: 'Friedrichstr. 1, 10117 Berlin, Germany',
      taxId: 'DE123456789',
      email: 'billing@destudio.de',
    };
    const zeroValueSWithShipping = {
      ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'XR-S-0'),
      currencyCode: 'EUR',
      currencySymbol: '€',
      taxRate: 19,
      shippingFee: 10,
      clientName: 'Kunde GmbH',
      clientAddress: 'Hauptstr. 2, 80331 Munich, Germany',
      lineItems: [
        { id: 's1', description: 'Free Taxable Item', quantity: 1, unitType: 'unit' as const, unitPrice: 0, discount: 0, taxable: true },
      ],
    };
    const xml1 = buildXRechnungXml(zeroValueSWithShipping, baseProfile);
    expect(xml1).toContain('<cbc:ID>S</cbc:ID>');
    expect(xml1).toContain('<cbc:ID>Z</cbc:ID>');

    const mixedWithZeroNonTaxable = {
      ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'XR-Z-0'),
      currencyCode: 'EUR',
      currencySymbol: '€',
      taxRate: 19,
      clientName: 'Kunde GmbH',
      clientAddress: 'Hauptstr. 2, 80331 Munich, Germany',
      lineItems: [
        { id: 's1', description: 'Taxed Work', quantity: 1, unitType: 'unit' as const, unitPrice: 100, discount: 0, taxable: true },
        { id: 'z1', description: 'Zero Non-Taxable', quantity: 1, unitType: 'unit' as const, unitPrice: 0, discount: 0, taxable: false },
      ],
    };
    const xml2 = buildXRechnungXml(mixedWithZeroNonTaxable, baseProfile);
    expect(xml2).toContain('<cbc:ID>S</cbc:ID>');
    expect(xml2).toContain('<cbc:ID>Z</cbc:ID>');
  });

  it('Billing/Dodo: switching_to_alternative -> switched_service, past_due saveOffer.eligible=false, applySubscriptionSnapshot clears saveOfferCode on cancel, 12h anchor tolerance', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, {
      plan: 'pro',
      subscriptionStatus: 'past_due',
      defaultCurrency: 'USD',
    });

    await handle.db
      .update(schema.organization)
      .set({
        billingProvider: 'dodo',
        billingCustomerId: 'cus_dodo_r1',
        billingSubscriptionId: 'sub_dodo_r1',
        billingInterval: 'month',
        saveOfferCode: 'STAY50M',
      })
      .where(eq(schema.organization.id, ws.organization.id));

    mockOrgSession(handle, ws, 'pro', {
      organization: {
        billingProvider: 'dodo',
        billingCustomerId: 'cus_dodo_r1',
        billingSubscriptionId: 'sub_dodo_r1',
        billingInterval: 'month',
        subscriptionStatus: 'past_due',
        saveOfferCode: 'STAY50M',
      },
    });

    // 1. workspace GET reports saveOffer.eligible === false when past_due
    const wsRes = await WORKSPACE_GET(new Request('http://localhost:3000/api/v1/workspace'));
    expect(wsRes.status).toBe(200);
    const wsBody = await wsRes.json();
    expect(wsBody.saveOffer.eligible).toBe(false);

    // 2. /api/billing/cancel maps switching_to_alternative -> switched_service
    const cancelSpy = vi.fn().mockResolvedValue({
      provider: 'dodo',
      organizationId: ws.organization.id,
      customerId: 'cus_dodo_r1',
      subscriptionId: 'sub_dodo_r1',
      sourceSubscriptionId: 'sub_dodo_r1',
      plan: 'pro',
      subscriptionStatus: 'past_due',
      billingInterval: 'month',
      seatsPurchased: 1,
      seatItemId: null,
      currentPeriodEnd: new Date('2026-07-01T00:00:00.000Z'),
      cancelAtPeriodEnd: true,
    });
    setBillingProviderForTests({
      providerName: 'dodo',
      isConfigured: () => true,
      cancelSubscriptionAtPeriodEnd: cancelSpy,
    } as never);

    const cancelRes = await CANCEL_POST(
      jsonReq('http://localhost:3000/api/billing/cancel', 'POST', {
        action: 'cancel',
        feedback: 'switching_to_alternative',
      })
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ feedback: 'switched_service' })
    );

    // 3. applySubscriptionSnapshot clears saveOfferCode when canceled
    const [currentOrg] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    await applySubscriptionSnapshot(handle.db, currentOrg, {
      provider: 'dodo',
      organizationId: ws.organization.id,
      customerId: 'cus_dodo_r1',
      subscriptionId: null,
      sourceSubscriptionId: 'sub_dodo_r1',
      plan: 'free',
      subscriptionStatus: 'canceled',
      billingInterval: null,
      seatsPurchased: 1,
      seatItemId: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });

    const [afterCancelOrg] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    expect(afterCancelOrg.saveOfferCode).toBeNull();
    expect(afterCancelOrg.subscriptionStatus).toBe('canceled');

    // 4. normalizeDodoSubscription 12h anchor tolerance: next_billing_date 6h after trial end stays trialing
    const nowMs = Date.now();
    const createdAt = new Date(nowMs - 86_400_000); // 1 day ago
    const computedTrialEndMs = createdAt.getTime() + 7 * 86_400_000;
    const nextBillingWithin12h = new Date(computedTrialEndMs + 6 * 3_600_000);
    const nextBillingBeyond12h = new Date(computedTrialEndMs + 14 * 3_600_000);

    const subWithin = normalizeDodoSubscription({
      subscription_id: 'sub_anchor_1',
      status: 'active',
      created_at: createdAt.toISOString(),
      next_billing_date: nextBillingWithin12h.toISOString(),
      previous_billing_date: createdAt.toISOString(),
      trial_period_days: 7,
      payment_frequency_interval: 'Month',
      product_id: 'prod_x',
      quantity: 1,
      recurring_pre_tax_amount: 1900,
      currency: 'USD',
      cancel_at_next_billing_date: false,
      customer: { customer_id: 'cus_1', email: 'a@b.test', name: 'A' },
      metadata: { organizationId: ws.organization.id, plan: 'pro', interval: 'month' },
    } as never);
    expect(subWithin.subscriptionStatus).toBe('trialing');

    const subBeyond = normalizeDodoSubscription({
      subscription_id: 'sub_anchor_2',
      status: 'active',
      created_at: createdAt.toISOString(),
      next_billing_date: nextBillingBeyond12h.toISOString(),
      previous_billing_date: createdAt.toISOString(),
      trial_period_days: 7,
      payment_frequency_interval: 'Month',
      product_id: 'prod_x',
      quantity: 1,
      recurring_pre_tax_amount: 1900,
      currency: 'USD',
      cancel_at_next_billing_date: false,
      customer: { customer_id: 'cus_1', email: 'a@b.test', name: 'A' },
      metadata: { organizationId: ws.organization.id, plan: 'pro', interval: 'month' },
    } as never);
    expect(subBeyond.subscriptionStatus).toBe('active');
  });

  it('Client Hub & Autopilot PR #74 regressions: payment-sent pauseReason, undo activity/sibling/previousSnooze guards, and resolve reminderEnabled with timed snooze', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const token = 'hub_tok_pr74_1234567890abcdef';
    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'PR74 Hub Co',
        email: 'ap@pr74hub.test',
        address: '42 Hub St',
        statementToken: token,
      })
      .returning();

    // 1. payment-sent on an open thread with pauseReason: null sets client_reported_payment (not client_hub_message),
    //    and undo refuses to resolve an open thread for ar.payment_sent_snooze
    const [invOpen] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-PR74-OPEN',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 20_000,
        taxTotalMu: 0,
        grandTotalMu: 20_000,
        balanceDueMu: 20_000,
        reminderEnabled: true,
        clientSnapshot: { name: 'PR74 Hub Co', email: 'ap@pr74hub.test', address: '42 Hub St' },
      })
      .returning();

    const [openThreadNullPause] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: invOpen.id,
        clientId: client.id,
        clientEmail: 'ap@pr74hub.test',
        subject: 'Question on INV-PR74-OPEN',
        status: 'open',
        lastIntent: 'general_question',
        autoRemindersPaused: false,
        pauseReason: null,
        lastMessageAt: new Date(Date.now() - 10_000),
      })
      .returning();

    const signed1 = signStatementAction(token, 'payment_sent');
    const [exp1, sig1] = signed1.split('.');
    const payOpenRes = await CLIENT_HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/payment-sent`, 'POST', {
        senderName: 'AP Team',
        senderEmail: 'ap@pr74hub.test',
        method: 'ach',
        invoiceId: invOpen.id,
        sig: sig1,
        exp: exp1,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(payOpenRes.status).toBe(200);

    const [updatedOpenThread] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, openThreadNullPause.id));
    expect(updatedOpenThread.status).toBe('open');
    expect(updatedOpenThread.pauseReason).toBe('client_reported_payment');

    const [openPayAction] = await handle.db
      .select()
      .from(schema.agentActions)
      .where(
        and(
          eq(schema.agentActions.entityId, openThreadNullPause.id),
          eq(schema.agentActions.actionType, 'ar.payment_sent_snooze')
        )
      )
      .orderBy(desc(schema.agentActions.createdAt))
      .limit(1);
    expect(openPayAction).toBeDefined();

    const undoOpenRes = await AUTOPILOT_UNDO_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/actions/${openPayAction.id}/undo`, 'POST', {}),
      { params: Promise.resolve({ id: openPayAction.id }) }
    );
    expect(undoOpenRes.status).toBe(200);
    expect((await undoOpenRes.json()).undone).toBe(false);

    const [threadStillOpen] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, openThreadNullPause.id));
    expect(threadStillOpen.status).toBe('open');

    // Close openThreadNullPause so subsequent client-level tests start clean
    await handle.db
      .update(schema.arInboxThreads)
      .set({ status: 'resolved', snoozedUntil: null, pauseReason: null })
      .where(eq(schema.arInboxThreads.id, openThreadNullPause.id));
    await handle.db
      .update(schema.agentActions)
      .set({ status: 'undone' })
      .where(eq(schema.agentActions.id, openPayAction.id));
    await handle.db
      .update(schema.invoices)
      .set({ status: 'Paid', balanceDueMu: 0, reminderSnoozedUntil: null })
      .where(eq(schema.invoices.id, invOpen.id));

    // 2. undo refuses when thread has a newer client message, checks sibling resumeInvoiceIds,
    //    and restores previousSnoozeByInvoiceId when not extended
    const priorThreeDaysIso = utcIsoDate(new Date(Date.now() + 3 * 86_400_000));
    const [invRestore] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-PR74-RESTORE',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 30_000,
        taxTotalMu: 0,
        grandTotalMu: 30_000,
        balanceDueMu: 30_000,
        reminderEnabled: true,
        reminderSnoozedUntil: priorThreeDaysIso,
        clientSnapshot: { name: 'PR74 Hub Co', email: 'ap@pr74hub.test', address: '42 Hub St' },
      })
      .returning();

    const [invSibling] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-PR74-SIBLING',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 25_000,
        taxTotalMu: 0,
        grandTotalMu: 25_000,
        balanceDueMu: 25_000,
        reminderEnabled: true,
        clientSnapshot: { name: 'PR74 Hub Co', email: 'ap@pr74hub.test', address: '42 Hub St' },
      })
      .returning();

    const signed2 = signStatementAction(token, 'payment_sent');
    const [exp2, sig2] = signed2.split('.');
    const payRestoreRes = await CLIENT_HUB_PAYMENT_SENT_POST(
      jsonReq(`http://localhost:3000/api/s/${token}/payment-sent`, 'POST', {
        senderName: 'AP Team',
        senderEmail: 'ap@pr74hub.test',
        method: 'bank_transfer',
        sig: sig2,
        exp: exp2,
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(payRestoreRes.status).toBe(200);

    const [restoreAction] = await handle.db
      .select()
      .from(schema.agentActions)
      .where(
        and(
          eq(schema.agentActions.organizationId, ws.organization.id),
          eq(schema.agentActions.actionType, 'ar.payment_sent_snooze'),
          eq(schema.agentActions.status, 'executed')
        )
      )
      .orderBy(desc(schema.agentActions.createdAt))
      .limit(1);
    expect(restoreAction).toBeDefined();
    const restorePayload = restoreAction.undoPayloadJson as {
      threadId: string;
      appliedSnoozeUntil: string;
      previousSnoozeByInvoiceId: Record<string, string | null>;
      resumeInvoiceIds: string[];
    };
    expect(restorePayload.previousSnoozeByInvoiceId[invRestore.id]).toBe(priorThreeDaysIso);
    expect(restorePayload.resumeInvoiceIds).toContain(invRestore.id);
    expect(restorePayload.resumeInvoiceIds).toContain(invSibling.id);

    // Backdate restoreAction slightly and post a newer client message on the same thread -> undo must refuse
    const pastActionTime = new Date(Date.now() - 5_000);
    await handle.db
      .update(schema.agentActions)
      .set({ createdAt: pastActionTime })
      .where(eq(schema.agentActions.id, restoreAction.id));
    const [otherPauseThread] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: null,
        clientId: client.id,
        clientEmail: 'ap@pr74hub.test',
        subject: 'Sibling active pause thread',
        status: 'open',
        lastIntent: 'general_question',
        autoRemindersPaused: true,
        pauseReason: 'client_hub_message',
      })
      .returning();
    const [siblingPauseAction] = await handle.db
      .insert(schema.agentActions)
      .values({
        organizationId: ws.organization.id,
        actionType: 'ar.auto_pause_on_reply',
        entityType: 'ar_inbox_thread',
        entityId: otherPauseThread.id,
        status: 'executed',
        undoPayloadJson: {
          threadId: otherPauseThread.id,
          resumeInvoiceIds: [invSibling.id],
        },
        createdAt: pastActionTime,
      })
      .returning();

    // Update restore thread's lastMessageAt to simulate a newer client message after restoreAction
    await handle.db
      .update(schema.arInboxThreads)
      .set({ lastMessageAt: new Date(Date.now() + 1_000) })
      .where(eq(schema.arInboxThreads.id, restorePayload.threadId));

    const blockedByNewMsgRes = await AUTOPILOT_UNDO_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/actions/${restoreAction.id}/undo`, 'POST', {}),
      { params: Promise.resolve({ id: restoreAction.id }) }
    );
    expect(blockedByNewMsgRes.status).toBe(200);
    expect((await blockedByNewMsgRes.json()).undone).toBe(false);

    // Now set lastMessageAt <= restoreAction.createdAt so undo succeeds, and verify:
    // - invRestore gets priorThreeDaysIso restored (not null, since not extended)
    // - invSibling stays snoozed because siblingPauseAction's resumeInvoiceIds covers invSibling.id
    await handle.db
      .update(schema.arInboxThreads)
      .set({ lastMessageAt: new Date(pastActionTime.getTime() - 1_000) })
      .where(eq(schema.arInboxThreads.id, restorePayload.threadId));

    const allowedUndoRes = await AUTOPILOT_UNDO_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/actions/${restoreAction.id}/undo`, 'POST', {}),
      { params: Promise.resolve({ id: restoreAction.id }) }
    );
    expect(allowedUndoRes.status).toBe(200);
    expect((await allowedUndoRes.json()).undone).toBe(true);

    const [invRestoreAfter] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invRestore.id));
    const [invSiblingAfter] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invSibling.id));
    expect(invRestoreAfter.reminderSnoozedUntil).toBe(priorThreeDaysIso);
    expect(invSiblingAfter.reminderSnoozedUntil).toBe(restorePayload.appliedSnoozeUntil);

    // Clean up siblingPauseAction so it doesn't interfere with resolve test
    await handle.db
      .update(schema.agentActions)
      .set({ status: 'undone' })
      .where(eq(schema.agentActions.id, siblingPauseAction.id));
    await handle.db
      .update(schema.arInboxThreads)
      .set({ status: 'resolved', autoRemindersPaused: false, pauseReason: null })
      .where(eq(schema.arInboxThreads.id, otherPauseThread.id));

    // 3. resolve restores reminderEnabled: true while keeping reminderSnoozedUntil
    //    when only a timed non-auto-paused snooze thread remains
    const [invTimed] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-PR74-TIMED',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 15_000,
        taxTotalMu: 0,
        grandTotalMu: 15_000,
        balanceDueMu: 15_000,
        reminderEnabled: false,
        reminderSnoozedUntil: '2099-06-01',
        clientSnapshot: { name: 'PR74 Hub Co', email: 'ap@pr74hub.test', address: '42 Hub St' },
      })
      .returning();

    const [threadToResolve] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: invTimed.id,
        clientId: client.id,
        clientEmail: 'ap@pr74hub.test',
        subject: 'Auto-paused thread to resolve',
        status: 'open',
        lastIntent: 'dispute',
        autoRemindersPaused: true,
        pauseReason: 'inbound_reply',
      })
      .returning();

    await handle.db.insert(schema.arInboxThreads).values({
      organizationId: ws.organization.id,
      invoiceId: invTimed.id,
      clientId: client.id,
      clientEmail: 'ap@pr74hub.test',
      subject: 'Timed non-auto-paused snooze thread',
      status: 'snoozed',
      snoozedUntil: '2099-06-01',
      lastIntent: 'payment_sent_claim',
      autoRemindersPaused: false,
      pauseReason: 'client_reported_payment',
    });

    const resolveTimedRes = await INBOX_RESOLVE_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/inbox/${threadToResolve.id}/resolve`, 'POST', {
        status: 'resolved',
        resumeReminders: true,
      }),
      { params: Promise.resolve({ id: threadToResolve.id }) }
    );
    expect(resolveTimedRes.status).toBe(200);

    const [invTimedAfter] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invTimed.id));
    expect(invTimedAfter.reminderEnabled).toBe(true);
    expect(invTimedAfter.reminderSnoozedUntil).toBe('2099-06-01');
  });

  it('GET /api/v1/reports/tax-summary returns accurate expensesByCurrency via SQL aggregation', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const [usdInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-TAX-USD-1',
        publicToken: randomUUID(),
        status: 'Paid',
        issueDate: '2026-06-01',
        dueDate: '2026-06-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 100_000,
        taxTotalMu: 0,
        grandTotalMu: 100_000,
        amountPaidMu: 100_000,
        balanceDueMu: 0,
        clientSnapshot: { name: 'USD Client', address: '1 Main St' },
      })
      .returning();

    await handle.db.insert(schema.invoices).values({
      organizationId: ws.organization.id,
      invoiceNumber: 'INV-TAX-EUR-1',
      publicToken: randomUUID(),
      status: 'Paid',
      issueDate: '2026-06-02',
      dueDate: '2026-06-16',
      currencyCode: 'EUR',
      currencySymbol: '€',
      subtotalMu: 50_000,
      taxTotalMu: 0,
      grandTotalMu: 50_000,
      amountPaidMu: 50_000,
      balanceDueMu: 0,
      clientSnapshot: { name: 'EUR Client', address: '2 Main Str' },
    });

    await handle.db.insert(schema.expenses).values([
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'Figma',
        description: 'Design seats',
        category: 'Software & Subscriptions',
        expenseDate: '2026-06-05',
        amountMu: 10_000,
        taxMu: 800,
        currencyCode: 'USD',
        deductibility: 'yes',
        isContractorPayment: false,
        isBillable: true,
        rebilledInvoiceId: null,
        receiptStorageKey: 'org/r1.pdf',
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'Bistro',
        description: 'Client lunch',
        category: 'Travel & Meals',
        expenseDate: '2026-06-06',
        amountMu: 5_001, // 50% rounded => 2_501
        taxMu: 0,
        currencyCode: 'USD',
        deductibility: '50_meals',
        isContractorPayment: false,
        isBillable: false,
        rebilledInvoiceId: null,
        receiptStorageKey: null,
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'Dev Contractor',
        description: 'Sprint subcontract',
        category: 'Contractors & Freelancers',
        expenseDate: '2026-06-07',
        amountMu: 20_000,
        taxMu: 0,
        currencyCode: 'USD',
        deductibility: 'no',
        isContractorPayment: true,
        isBillable: true,
        rebilledInvoiceId: usdInv.id,
        receiptStorageKey: 'org/r3.pdf',
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'EU Legal',
        description: 'VAT advisory',
        category: 'Professional Services',
        expenseDate: '2026-06-08',
        amountMu: 12_000,
        taxMu: 2_000,
        currencyCode: 'EUR',
        deductibility: 'yes',
        isContractorPayment: true,
        isBillable: false,
        rebilledInvoiceId: null,
        receiptStorageKey: null,
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        vendor: 'Prior Year Vendor',
        description: 'Excluded 2025 expense',
        category: 'Other',
        expenseDate: '2025-12-31',
        amountMu: 99_900,
        taxMu: 9_900,
        currencyCode: 'USD',
        deductibility: 'yes',
        isContractorPayment: false,
        isBillable: false,
        rebilledInvoiceId: null,
        receiptStorageKey: 'org/r5.pdf',
      },
    ]);

    const res = await TAX_SUMMARY_GET(
      new Request('http://localhost:3000/api/v1/reports/tax-summary?taxYear=2026&regime=calendar')
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.expensesByCurrency.USD).toMatchObject({
      currencyCode: 'USD',
      count: 3,
      totalMu: 35_001,
      total: 350.01,
      deductibleTotalMu: 12_501,
      deductibleTotal: 125.01,
      contractorCount: 1,
      contractorTotalMu: 20_000,
      contractorTotal: 200,
      taxMu: 800,
      tax: 8,
      billableUnbilledCount: 1,
      billableUnbilledMu: 10_000,
      billableUnbilled: 100,
      receiptCount: 2,
    });
    expect(body.expensesByCurrency.USD.byCategory['Software & Subscriptions']).toEqual({
      count: 1,
      totalMu: 10_000,
      total: 100,
    });
    expect(body.expensesByCurrency.EUR).toMatchObject({
      currencyCode: 'EUR',
      count: 1,
      totalMu: 12_000,
      total: 120,
      deductibleTotalMu: 12_000,
      deductibleTotal: 120,
      contractorCount: 1,
      contractorTotalMu: 12_000,
      taxMu: 2_000,
      billableUnbilledCount: 0,
      receiptCount: 0,
    });
    expect(body.byCurrency.USD.expenseSummary).toEqual(body.expensesByCurrency.USD);
    expect(body.byCurrency.EUR.expenseSummary).toEqual(body.expensesByCurrency.EUR);
  });

  it('Dual Approval final regressions: currencySymbol mixed PUT taints materialEditorUserIds; no-op PATCH Sent retry preserves approval', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, {
      email: 'creator-final@biz.test',
      plan: 'business',
      defaultCurrency: 'USD',
    });

    const policyMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 100_000,
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: policyMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const approverId = `usr_approver_${randomUUID().slice(0, 8)}`;
    await handle.db.insert(schema.user).values({
      id: approverId,
      name: 'Approver Final',
      email: 'approver-final@biz.test',
      emailVerified: true,
    });
    await handle.db.insert(schema.member).values({
      id: `mem_approver_${randomUUID().slice(0, 8)}`,
      organizationId: ws.organization.id,
      userId: approverId,
      role: 'admin',
    });

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Final Ent Client',
        email: 'ap@finalent.test',
        address: '200 Ent Blvd',
      })
      .returning();

    const basePayload = {
      invoiceNumber: 'INV-CUR-MIX',
      status: 'Draft',
      date: '2026-06-01',
      dueDate: '2026-06-15',
      currencyCode: 'USD',
      currencySymbol: '$',
      taxRate: 0,
      invoiceDiscountType: 'flat',
      invoiceDiscountValue: 0,
      shippingFee: 0,
      amountPaid: 0,
      clientId: client.id,
      clientName: 'Final Ent Client',
      clientEmail: 'ap@finalent.test',
      clientAddress: '200 Ent Blvd',
      lineItems: [
        {
          description: 'Annual Platform',
          quantity: 1,
          unitType: 'item',
          unitPrice: 2000,
          discount: 0,
          taxable: false,
        },
      ],
    };

    // 1. Mixed PUT changing currencySymbol ('$' -> 'US$') + status while keeping grandTotalMu unchanged
    mockOrgSession(handle, ws, 'business', { organization: { metadata: policyMeta } });
    const curCreateRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', basePayload)
    );
    expect(curCreateRes.status).toBe(201);
    const { invoice: curInv } = await curCreateRes.json();

    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver-final@biz.test', name: 'Approver Final' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${curInv.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: curInv.id }) }
        )
      ).status
    ).toBe(200);

    mockOrgSession(handle, ws, 'business', { organization: { metadata: policyMeta } });
    expect(
      (
        await INVOICE_PUT(
          jsonReq(`http://localhost:3000/api/v1/invoices/${curInv.id}`, 'PUT', {
            ...basePayload,
            status: 'Sent',
          }),
          { params: Promise.resolve({ id: curInv.id }) }
        )
      ).status
    ).toBe(200);

    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver-final@biz.test', name: 'Approver Final' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    const curMixedPutRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${curInv.id}`, 'PUT', {
        ...basePayload,
        status: 'Draft',
        currencySymbol: 'US$',
      }),
      { params: Promise.resolve({ id: curInv.id }) }
    );
    expect(curMixedPutRes.status).toBe(200);

    const [curAudit] = await handle.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, 'invoice.updated'),
          eq(schema.auditLogs.entityId, curInv.id)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id))
      .limit(1);
    expect((curAudit.diffJson as Record<string, unknown>).statusOrPaymentOnly).toBe(false);
    expect((curAudit.diffJson as Record<string, unknown>).previousGrandTotalMu).toBe(200_000);
    expect((curAudit.diffJson as Record<string, unknown>).nextGrandTotalMu).toBe(200_000);
    expect(isNonMaterialStatusOrPaymentAuditRow(curAudit)).toBe(false);

    expect(await getLatestInvoiceEditorUserId(handle.db, ws.organization.id, curInv.id)).toBe(
      approverId
    );
    const curEditors = await getInvoiceMaterialEditorUserIds(
      handle.db,
      ws.organization.id,
      curInv.id
    );
    expect(curEditors.has(approverId)).toBe(true);
    const curApprovals = await getLatestInvoiceApprovals(handle.db, ws.organization.id, [
      curInv.id,
    ]);
    expect(curApprovals.get(curInv.id)?.materialEditorUserIds).toContain(approverId);

    // 2. No-op PATCH retry setting an already-Sent invoice to Sent by the approver
    //    logs statusOrPaymentOnly: true and does NOT taint materialEditorUserIds
    mockOrgSession(handle, ws, 'business', { organization: { metadata: policyMeta } });
    const noopCreateRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        ...basePayload,
        invoiceNumber: 'INV-NOOP-PATCH',
      })
    );
    expect(noopCreateRes.status).toBe(201);
    const { invoice: noopInv } = await noopCreateRes.json();

    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver-final@biz.test', name: 'Approver Final' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${noopInv.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: noopInv.id }) }
        )
      ).status
    ).toBe(200);

    // Creator transitions to Sent, then approver sends a no-op PATCH { status: 'Sent' } retry
    mockOrgSession(handle, ws, 'business', { organization: { metadata: policyMeta } });
    expect(
      (
        await INVOICE_PATCH(
          jsonReq(`http://localhost:3000/api/v1/invoices/${noopInv.id}`, 'PATCH', {
            status: 'Sent',
          }),
          { params: Promise.resolve({ id: noopInv.id }) }
        )
      ).status
    ).toBe(200);

    mockOrgSession(handle, ws, 'business', {
      user: { id: approverId, email: 'approver-final@biz.test', name: 'Approver Final' },
      organization: { metadata: policyMeta },
      role: 'admin',
    });
    const noopRetryRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${noopInv.id}`, 'PATCH', {
        status: 'Sent',
      }),
      { params: Promise.resolve({ id: noopInv.id }) }
    );
    expect(noopRetryRes.status).toBe(200);

    const [noopAudit] = await handle.db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.action, 'invoice.updated'),
          eq(schema.auditLogs.entityId, noopInv.id)
        )
      )
      .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id))
      .limit(1);
    expect((noopAudit.diffJson as Record<string, unknown>).previousStatus).toBe('Sent');
    expect((noopAudit.diffJson as Record<string, unknown>).nextStatus).toBe('Sent');
    expect((noopAudit.diffJson as Record<string, unknown>).statusOrPaymentOnly).toBe(true);
    expect(isNonMaterialStatusOrPaymentAuditRow(noopAudit)).toBe(true);

    expect(await getLatestInvoiceEditorUserId(handle.db, ws.organization.id, noopInv.id)).toBeNull();
    const noopEditors = await getInvoiceMaterialEditorUserIds(
      handle.db,
      ws.organization.id,
      noopInv.id
    );
    expect(noopEditors.has(approverId)).toBe(false);

    const dualPolicy = parseDualApprovalPolicy(policyMeta);
    const noopApprovals = await getLatestInvoiceApprovals(handle.db, ws.organization.id, [
      noopInv.id,
    ]);
    expect(noopApprovals.get(noopInv.id)?.materialEditorUserIds).not.toContain(approverId);

    const [noopInvRow] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, noopInv.id));
    const noopLines = await handle.db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, noopInv.id));
    expect(
      checkDualApprovalForSend({
        policy: dualPolicy,
        invoice: noopInvRow,
        defaultCurrencyCode: 'USD',
        lineItems: noopLines,
        latestApproval: noopApprovals.get(noopInv.id),
        lastEditorUserId: null,
        materialEditorUserIds: noopEditors,
      }).ok
    ).toBe(true);

    mockOrgSession(handle, ws, 'business', { organization: { metadata: policyMeta } });
    vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockResolvedValue(Buffer.from('%PDF-1.4 mock'));
    vi.spyOn(emailMod, 'sendInvoiceEmail').mockResolvedValue({ id: 're_noop_ok' });
    const sendOkRes = await INVOICE_SEND_EMAIL_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${noopInv.id}/send-email`, 'POST', {
        to: 'ap@finalent.test',
      }),
      { params: Promise.resolve({ id: noopInv.id }) }
    );
    expect(sendOkRes.status).toBe(200);
  });

  it('PATCH reminderSnoozedUntil: null resolves non-auto-paused snoozed thread for arAutomation while keeping disputed/autoRemindersPaused threads intact', async () => {
    handle = await createTestDb();
    delete process.env.DISABLE_AR_CRON;
    const ws = await seedWorkspace(handle.db, { plan: 'pro', defaultCurrency: 'USD' });
    mockOrgSession(handle, ws, 'pro');

    const now = new Date();
    const yesterdayIso = utcIsoDate(new Date(now.getTime() - 86_400_000));
    const futureSnoozeIso = utcIsoDate(new Date(now.getTime() + 7 * 86_400_000));

    const [client] = await handle.db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'AR Thread Client',
        email: 'ap@arthread.test',
        address: '50 AR St',
      })
      .returning();

    const [invEligible] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-UNSNOOZE-OK',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: yesterdayIso,
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 25_000,
        taxTotalMu: 0,
        grandTotalMu: 25_000,
        balanceDueMu: 25_000,
        reminderEnabled: true,
        reminderSnoozedUntil: futureSnoozeIso,
        clientSnapshot: { name: 'AR Thread Client', email: 'ap@arthread.test', address: '50 AR St' },
      })
      .returning();

    const [invProtected] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-DISPUTED-HOLD',
        publicToken: randomUUID(),
        status: 'Sent',
        issueDate: '2026-06-01',
        dueDate: yesterdayIso,
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 35_000,
        taxTotalMu: 0,
        grandTotalMu: 35_000,
        balanceDueMu: 35_000,
        reminderEnabled: true,
        reminderSnoozedUntil: futureSnoozeIso,
        clientSnapshot: { name: 'AR Thread Client', email: 'ap@arthread.test', address: '50 AR St' },
      })
      .returning();

    const [snoozedThread] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: invEligible.id,
        clientId: client.id,
        clientEmail: 'ap@arthread.test',
        subject: 'Client Hub payment sent snooze',
        status: 'snoozed',
        snoozedUntil: futureSnoozeIso,
        lastIntent: 'payment_sent_claim',
        autoRemindersPaused: false,
        pauseReason: 'client_reported_payment',
      })
      .returning();

    const [disputedThread] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: invProtected.id,
        clientId: client.id,
        clientEmail: 'ap@arthread.test',
        subject: 'Disputed charge',
        status: 'disputed',
        lastIntent: 'dispute',
        autoRemindersPaused: false,
        pauseReason: 'dispute',
      })
      .returning();

    const [autoPausedSnoozedThread] = await handle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ws.organization.id,
        invoiceId: invProtected.id,
        clientId: client.id,
        clientEmail: 'ap@arthread.test',
        subject: 'Auto-paused snoozed thread',
        status: 'snoozed',
        snoozedUntil: futureSnoozeIso,
        lastIntent: 'general_question',
        autoRemindersPaused: true,
        pauseReason: 'inbound_reply',
      })
      .returning();

    expect(
      (
        await INVOICE_PATCH(
          jsonReq(`http://localhost:3000/api/v1/invoices/${invEligible.id}`, 'PATCH', {
            reminderSnoozedUntil: null,
          }),
          { params: Promise.resolve({ id: invEligible.id }) }
        )
      ).status
    ).toBe(200);

    expect(
      (
        await INVOICE_PATCH(
          jsonReq(`http://localhost:3000/api/v1/invoices/${invProtected.id}`, 'PATCH', {
            reminderSnoozedUntil: null,
          }),
          { params: Promise.resolve({ id: invProtected.id }) }
        )
      ).status
    ).toBe(200);

    const [afterSnoozedThread] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, snoozedThread.id));
    expect(afterSnoozedThread.status).toBe('resolved');
    expect(afterSnoozedThread.snoozedUntil).toBeNull();
    expect(afterSnoozedThread.pauseReason).toBeNull();

    const [afterDisputedThread] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, disputedThread.id));
    expect(afterDisputedThread.status).toBe('disputed');
    expect(afterDisputedThread.pauseReason).toBe('dispute');

    const [afterAutoPausedThread] = await handle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, autoPausedSnoozedThread.id));
    expect(afterAutoPausedThread.status).toBe('snoozed');
    expect(afterAutoPausedThread.snoozedUntil).toBe(futureSnoozeIso);
    expect(afterAutoPausedThread.autoRemindersPaused).toBe(true);

    const reminderSpy = vi
      .spyOn(remindersEmailMod, 'sendReminderEmail')
      .mockResolvedValue({ id: 'rem_unsnoozed_1', delivered: true });

    const arResult = await runArAutomation(now);
    expect(arResult.skipped).toBe(false);
    expect(arResult.reminders.sent).toBe(1);
    expect(reminderSpy).toHaveBeenCalledTimes(1);
    expect(reminderSpy.mock.calls[0][0].invoiceNumber).toBe('INV-UNSNOOZE-OK');
  });
});
