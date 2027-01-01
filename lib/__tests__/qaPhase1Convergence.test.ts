import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Document, Link as PdfLink, Page, Text, renderToBuffer } from '@react-pdf/renderer';
import { and, desc, eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockHeaders, mockNotFound } = vi.hoisted(() => {
  class NextNotFoundSentinel extends Error {
    digest = 'NEXT_HTTP_ERROR_FALLBACK;404';
    constructor() {
      super('NEXT_NOT_FOUND');
    }
  }
  return {
    mockHeaders: vi.fn(async () => new Headers()),
    mockNotFound: vi.fn((): never => {
      throw new NextNotFoundSentinel();
    }),
  };
});

vi.mock('next/headers', () => ({
  headers: () => mockHeaders(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => mockNotFound(),
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => '/',
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => ({ userId: null }),
  currentUser: async () => null,
}));

import { POST as ESTIMATE_APPROVE_POST } from '../../app/api/i/[token]/approve/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { PATCH as INVOICE_PATCH, PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as INVOICE_PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { POST as SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import {
  DELETE as TEAM_MEMBER_DELETE,
  PATCH as TEAM_MEMBER_PATCH,
} from '../../app/api/v1/team/members/[id]/route';
import PublicInvoicePage from '../../app/i/[token]/page';
import { HeroLiveInvoiceSheet } from '../../components/HeroLiveInvoiceSheet';
import { HomeWorkspaceClient } from '../../components/HomeWorkspaceClient';
import { PublicEstimateApproveCard } from '../../components/PublicEstimateApproveCard';
import { getEffectivePlan, getTrialInfo } from '../entitlements';
import { LanguageProvider } from '../i18n/LanguageContext';
import { getLatestInvoiceApprovals, isInvoiceApprovalValid } from '../server/approvals';
import { validateAttachmentBuffer } from '../server/attachments';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { checkDualApprovalForSend, getLatestInvoiceEditorUserId, mergeDualApprovalMetadata } from '../server/dualApproval';
import { setResendClientForTests } from '../server/email';
import { ApiError } from '../server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
  handleArInboundEmailReply,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { applyLateFeeToInvoice } from '../server/lateFees';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import type { OrgContext, OrgRole } from '../server/session';
import { buildClientStatementData } from '../server/statements';
import { computeCraGstCliff, resolveTaxPeriodFilter } from '../server/taxSummary';
import { parseSmartPasteText } from '../smartPasteParser';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function jsonReq(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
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

async function addOrgMember(
  db: TestDbHandle['db'],
  baseCtx: OrgContext,
  opts: { idSuffix: string; role: OrgRole }
): Promise<OrgContext> {
  const userId = `usr_${opts.idSuffix}`;
  const memberId = `mem_${opts.idSuffix}`;
  const email = `${opts.idSuffix}@phase1qa.test`;
  const [userRow] = await db
    .insert(schema.user)
    .values({
      id: userId,
      name: `Member ${opts.idSuffix}`,
      email,
      emailVerified: true,
    })
    .returning();

  await db.insert(schema.member).values({
    id: memberId,
    organizationId: baseCtx.organization.id,
    userId,
    role: opts.role,
  });

  return {
    user: {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      image: userRow.image,
      trialClaimedAt: userRow.trialClaimedAt,
    },
    sessionId: `sess_${opts.idSuffix}`,
    organization: baseCtx.organization,
    role: opts.role,
    effectivePlan: getEffectivePlan(baseCtx.organization),
    trial: getTrialInfo(baseCtx.organization),
    scoped: withOrgScope(baseCtx.organization.id, db),
  };
}

describe('Phase 1 QA Convergence Regressions', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    mockHeaders.mockImplementation(async () => new Headers());
    process.env.RESEND_API_KEY = 're_test_phase1_convergence';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  // =========================================================================
  // 1. validateAttachmentBuffer: real @react-pdf/renderer + safe vs malicious PDFs
  // =========================================================================
  it('1. validateAttachmentBuffer accepts real @react-pdf/renderer PDFs with benign JS/svg/AA/Launch strings and safe OpenAction/ExtGState, while rejecting malicious active PDFs with 400', async () => {
    const reactPdfBuf = await renderToBuffer(
      React.createElement(
        Document,
        null,
        React.createElement(
          Page,
          { size: 'A4' },
          React.createElement(Text, null, 'Studio React/JS <svg>'),
          React.createElement(Text, null, 'INV/AA-001'),
          React.createElement(
            PdfLink,
            { src: 'https://pay.example.com/Launch/123' },
            'https://pay.example.com/Launch/123'
          )
        )
      )
    );

    const validatedReactPdf = await validateAttachmentBuffer(Buffer.from(reactPdfBuf));
    expect(validatedReactPdf.contentType).toBe('application/pdf');
    expect(validatedReactPdf.sizeBytes).toBeGreaterThan(0);

    const safeOpenActionFit = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /Fit] >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      'latin1'
    );
    const validatedFit = await validateAttachmentBuffer(safeOpenActionFit);
    expect(validatedFit.contentType).toBe('application/pdf');

    const safeExtGStateAa = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n4 0 obj\n<< /Type /Page /Resources << /ExtGState << /AA 6 0 R >> >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      'latin1'
    );
    const validatedExtGState = await validateAttachmentBuffer(safeExtGStateAa);
    expect(validatedExtGState.contentType).toBe('application/pdf');

    const maliciousPayloads = [
      makeMinimalPdf('/Names << /JavaScript << /Names [(x) << /S /JavaScript /JS (app.alert(1)) >>] >> >>'),
      makeMinimalPdf('/Names << /#4aS 2 0 R >>'),
      makeMinimalPdf('/OpenAction << /S /JavaScript /JS (1) >>'),
      makeMinimalPdf('/OpenAction << /S /Launch /F (cmd.exe) >>'),
    ];

    for (const payload of maliciousPayloads) {
      await expect(validateAttachmentBuffer(payload)).rejects.toSatisfy(
        (err: unknown) => err instanceof ApiError && err.status === 400
      );
    }
  });

  // =========================================================================
  // 2. parseSmartPasteText: PO numbers
  // =========================================================================
  it('2. parseSmartPasteText parses PO-ACME-2026-01 and PO-ENG-4821 cleanly', () => {
    const res1 = parseSmartPasteText(
      'Client: Acme Industrial\nPO-ACME-2026-01\nEngineering Audit: $1,200.00'
    );
    expect(res1.poNumber).toBe('PO-ACME-2026-01');

    const res2 = parseSmartPasteText(
      'Purchase Order: PO-ENG-4821\nConsulting Hours: $450.00'
    );
    expect(res2.poNumber).toBe('PO-ENG-4821');

    const res3 = parseSmartPasteText('PO-ENG-4821\nQA Review: $300.00');
    expect(res3.poNumber).toBe('PO-ENG-4821');
  });

  // =========================================================================
  // 3. Dual-approval post-approval PATCH & Draft approver demotion/removal
  // =========================================================================
  it('3. Dual-approval post-approval PATCH by approving Admin B does not deadlock send/payment/re-approve, and demoting/removing a Draft approver invalidates pending Draft approval', async () => {
    dbHandle = await createTestDb();
    const ownerCtx = await seedWorkspace(dbHandle.db, {
      email: 'owner@dual-p1.test',
      plan: 'business',
      role: 'owner',
    });

    const dualMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 100_000, // $1,000.00
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await dbHandle.db
      .update(schema.organization)
      .set({ metadata: dualMeta, seatsPurchased: 5 })
      .where(eq(schema.organization.id, ownerCtx.organization.id));
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ownerCtx.organization.id));

    ownerCtx.organization = { ...ownerCtx.organization, metadata: dualMeta, seatsPurchased: 5 };

    const adminA = await addOrgMember(dbHandle.db, ownerCtx, { idSuffix: 'admin_a', role: 'admin' });
    const adminB = await addOrgMember(dbHandle.db, ownerCtx, { idSuffix: 'admin_b', role: 'admin' });
    const approverC = await addOrgMember(dbHandle.db, ownerCtx, { idSuffix: 'approver_c', role: 'approver' });

    const [clientRow] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: ownerCtx.organization.id,
        name: 'Dual Approval Client',
        email: 'ap@dualclient.test',
      })
      .returning();

    let activeCtx: OrgContext = adminA;
    vi.spyOn(sessionMod, 'requireOrgContext').mockImplementation(async () => activeCtx);
    const sendMock = vi.fn(async () => ({ data: { id: 're_dual_ok' }, error: null }));
    setResendClientForTests({ emails: { send: sendMock } } as never);

    // Admin A creates Draft above dual-approval threshold ($1,500)
    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        invoiceNumber: 'INV-DUAL-P1-1',
        date: '2027-01-05',
        dueDate: '2027-01-20',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        lineItems: [
          { description: 'Retainer', quantity: 1, unitType: 'flat', unitPrice: 1500, discount: 0, taxable: false },
        ],
      })
    );
    expect(createRes.status).toBe(201);
    const { invoice: createdInv } = (await createRes.json()) as { invoice: { id: string } };

    // Admin B approves Draft
    activeCtx = adminB;
    const approveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${createdInv.id}/approve`, 'POST', { note: 'Verified' }),
      { params: Promise.resolve({ id: createdInv.id }) }
    );
    expect(approveRes.status).toBe(200);

    // Admin B performs post-approval PATCH status & partial payment updates (must NOT hijack lastEditorUserId)
    const patchSentRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${createdInv.id}`, 'PATCH', { status: 'Sent' }),
      { params: Promise.resolve({ id: createdInv.id }) }
    );
    expect(patchSentRes.status).toBe(200);

    const patchPayRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${createdInv.id}`, 'PATCH', { amountPaid: 500 }),
      { params: Promise.resolve({ id: createdInv.id }) }
    );
    expect(patchPayRes.status).toBe(200);

    expect(
      await getLatestInvoiceEditorUserId(dbHandle.db, ownerCtx.organization.id, createdInv.id)
    ).not.toBe(adminB.user.id);

    // Subsequent send-email and payment recording succeed without 403 self-approval deadlock
    const emailRes = await SEND_EMAIL_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${createdInv.id}/send-email`, 'POST', {
        to: 'ap@dualclient.test',
        note: 'Please review',
      }),
      { params: Promise.resolve({ id: createdInv.id }) }
    );
    expect(emailRes.status).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(1);

    const paymentRes = await INVOICE_PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${createdInv.id}/payments`, 'POST', {
        amount: 250,
        method: 'bank_transfer',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: createdInv.id }) }
    );
    expect(paymentRes.status).toBe(201);

    // Re-approval by Admin B after a post-approval PATCH + material edit by Admin A is NOT deadlocked
    activeCtx = adminA;
    const draft1bRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        invoiceNumber: 'INV-DUAL-P1-1B',
        date: '2027-01-05',
        dueDate: '2027-01-20',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        lineItems: [
          { description: 'Retainer B', quantity: 1, unitType: 'flat', unitPrice: 1500, discount: 0, taxable: false },
        ],
      })
    );
    expect(draft1bRes.status).toBe(201);
    const { invoice: draft1b } = (await draft1bRes.json()) as { invoice: { id: string } };

    activeCtx = adminB;
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${draft1b.id}/approve`, 'POST', { note: 'Initial' }),
          { params: Promise.resolve({ id: draft1b.id }) }
        )
      ).status
    ).toBe(200);
    expect(
      (
        await INVOICE_PATCH(
          jsonReq(`http://localhost:3000/api/v1/invoices/${draft1b.id}`, 'PATCH', { amountPaid: 200 }),
          { params: Promise.resolve({ id: draft1b.id }) }
        )
      ).status
    ).toBe(200);

    activeCtx = adminA;
    const putEditRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draft1b.id}`, 'PUT', {
        invoiceNumber: 'INV-DUAL-P1-1B',
        date: '2027-01-05',
        dueDate: '2027-01-20',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        notes: 'Updated scope note',
        lineItems: [
          { description: 'Retainer B', quantity: 1, unitType: 'flat', unitPrice: 1600, discount: 0, taxable: false },
        ],
      }),
      { params: Promise.resolve({ id: draft1b.id }) }
    );
    expect(putEditRes.status).toBe(200);
    expect(
      await getLatestInvoiceEditorUserId(dbHandle.db, ownerCtx.organization.id, draft1b.id)
    ).toBe(adminA.user.id);

    activeCtx = adminB;
    const reApproveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draft1b.id}/approve`, 'POST', { note: 'Re-approved' }),
      { params: Promise.resolve({ id: draft1b.id }) }
    );
    expect(reApproveRes.status).toBe(200);

    // Demoting a Draft's approver invalidates the pending Draft approval
    activeCtx = adminA;
    const draft2Res = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        invoiceNumber: 'INV-DUAL-P1-2',
        date: '2027-01-06',
        dueDate: '2027-01-21',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        lineItems: [
          { description: 'Phase 2', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      })
    );
    expect(draft2Res.status).toBe(201);
    const { invoice: draft2 } = (await draft2Res.json()) as { invoice: { id: string } };

    activeCtx = adminB;
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${draft2.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: draft2.id }) }
        )
      ).status
    ).toBe(200);

    const [adminBMember] = await dbHandle.db
      .select()
      .from(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, ownerCtx.organization.id),
          eq(schema.member.userId, adminB.user.id)
        )
      );
    activeCtx = ownerCtx;
    const demoteRes = await TEAM_MEMBER_PATCH(
      jsonReq(`http://localhost:3000/api/v1/team/members/${adminBMember.id}`, 'PATCH', { role: 'viewer' }),
      { params: Promise.resolve({ id: adminBMember.id }) }
    );
    expect(demoteRes.status).toBe(200);

    const approvalsAfterDemote = await getLatestInvoiceApprovals(
      dbHandle.db,
      ownerCtx.organization.id,
      [draft2.id]
    );
    expect(approvalsAfterDemote.get(draft2.id)).toBeUndefined();

    // Removing a Draft's approver invalidates the pending Draft approval
    activeCtx = approverC;
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${draft2.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: draft2.id }) }
        )
      ).status
    ).toBe(200);

    const [approverCMember] = await dbHandle.db
      .select()
      .from(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, ownerCtx.organization.id),
          eq(schema.member.userId, approverC.user.id)
        )
      );
    activeCtx = ownerCtx;
    const removeRes = await TEAM_MEMBER_DELETE(
      jsonReq(`http://localhost:3000/api/v1/team/members/${approverCMember.id}`, 'DELETE'),
      { params: Promise.resolve({ id: approverCMember.id }) }
    );
    expect(removeRes.status).toBe(200);

    const approvalsAfterRemove = await getLatestInvoiceApprovals(
      dbHandle.db,
      ownerCtx.organization.id,
      [draft2.id]
    );
    expect(isInvoiceApprovalValid(approvalsAfterRemove.get(draft2.id), {
      invoiceNumber: 'INV-DUAL-P1-2',
      issueDate: '2027-01-06',
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: null,
      issuerSnapshot: null,
      discountType: 'fixed',
      discountValue: 0,
      taxRateBps: 0,
      shippingFeeMu: 0,
      grandTotalMu: 200_000,
      notes: '',
      paymentInstructions: '',
      terms: '',
      status: 'Draft',
    }, [])).toBe(false);

    // Confirm invalidated Draft cannot be promoted to Sent without fresh approval
    const blockedPatch = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draft2.id}`, 'PATCH', { status: 'Sent' }),
      { params: Promise.resolve({ id: draft2.id }) }
    );
    expect(blockedPatch.status).toBe(403);

    // Post-approval material PUT edit by the approver (Admin B) is detected by getLatestInvoiceApprovals
    activeCtx = adminA;
    const draft3bRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
        invoiceNumber: 'INV-DUAL-P1-3B',
        date: '2027-01-07',
        dueDate: '2027-01-22',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        lineItems: [
          { description: 'Phase 3B', quantity: 1, unitType: 'flat', unitPrice: 1500, discount: 0, taxable: false },
        ],
      })
    );
    expect(draft3bRes.status).toBe(201);
    const { invoice: draft3b } = (await draft3bRes.json()) as { invoice: { id: string } };

    // Promote Admin B back from viewer before testing approver post-approval PUT edit
    activeCtx = ownerCtx;
    expect(
      (
        await TEAM_MEMBER_PATCH(
          jsonReq(`http://localhost:3000/api/v1/team/members/${adminBMember.id}`, 'PATCH', { role: 'admin' }),
          { params: Promise.resolve({ id: adminBMember.id }) }
        )
      ).status
    ).toBe(200);

    activeCtx = adminB;
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${draft3b.id}/approve`, 'POST', { note: 'Initial B' }),
          { params: Promise.resolve({ id: draft3b.id }) }
        )
      ).status
    ).toBe(200);

    // Admin B performs a material PUT edit
    const approverPutRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draft3b.id}`, 'PUT', {
        invoiceNumber: 'INV-DUAL-P1-3B',
        date: '2027-01-07',
        dueDate: '2027-01-22',
        paymentTerms: 'Net 15',
        status: 'Draft',
        clientId: clientRow.id,
        clientName: 'Dual Approval Client',
        clientEmail: 'ap@dualclient.test',
        currencyCode: 'USD',
        currencySymbol: '$',
        notes: 'Material edit by approver',
        lineItems: [
          { description: 'Phase 3B', quantity: 1, unitType: 'flat', unitPrice: 1750, discount: 0, taxable: false },
        ],
      }),
      { params: Promise.resolve({ id: draft3b.id }) }
    );
    expect(approverPutRes.status).toBe(200);

    const postEditApprovals = await getLatestInvoiceApprovals(
      dbHandle.db,
      ownerCtx.organization.id,
      [draft3b.id]
    );
    const summaryAfterEdit = postEditApprovals.get(draft3b.id);
    expect(summaryAfterEdit?.lastEditorUserId).toBe(adminB.user.id);

    const updatedRecord = await adminB.scoped.getInvoiceWithItems(draft3b.id);
    expect(updatedRecord).not.toBeNull();
    expect(
      isInvoiceApprovalValid(summaryAfterEdit, updatedRecord!.invoice, updatedRecord!.lineItems)
    ).toBe(false);
    expect(
      checkDualApprovalForSend({
        policy: { enabled: true, thresholdMu: 100_000, requireDifferentApprover: true, currencyCode: 'USD' },
        invoice: updatedRecord!.invoice,
        defaultCurrencyCode: 'USD',
        lineItems: updatedRecord!.lineItems,
        latestApproval: summaryAfterEdit,
      }).ok
    ).toBe(false);
    // Admin B cannot self-reapprove after making the material edit
    const selfReApproveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draft3b.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: draft3b.id }) }
    );
    expect(selfReApproveRes.status).toBe(403);
  });

  // =========================================================================
  // 4. handleArInboundEmailReply with senderAuthStatus === 'unknown'
  // =========================================================================
  it('4. handleArInboundEmailReply with senderAuthStatus === unknown logs ar.reply_logged (not ar.auto_pause_on_reply)', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'ar-p1@test.local', plan: 'pro' });
    const slug = await ensureOrgInboundSlug(dbHandle.db, ctx.organization.id);
    const addr = buildOrgInboundAddress('ar', slug);
    const routing = parseInboundRoutingAddress([addr])!;

    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'INV-AR-UNK-1',
        publicToken: 'tok_ar_unknown_auth_1',
        status: 'Overdue',
        issueDate: '2026-12-10',
        dueDate: '2026-12-25',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 25_000,
        balanceDueMu: 25_000,
        reminderEnabled: true,
        clientSnapshot: { name: 'Client One', email: 'billing@clientone.test', address: '' },
      })
      .returning();

    const res = await handleArInboundEmailReply(dbHandle.db, {
      routing,
      emailId: 'em_unknown_auth_1',
      from: 'billing@clientone.test',
      subject: 'Re: INV-AR-UNK-1 question',
      text: 'Checking on this invoice',
      headers: {
        'authentication-results': 'mx.egretbill.com; spf=none dkim=none dmarc=none',
      },
    });

    expect(res.handled).toBe(true);
    expect(res.senderAuthStatus).toBe('unknown');
    expect(res.pausedInvoiceIds).toEqual([]);

    const [invAfter] = await dbHandle.db
      .select({ reminderEnabled: schema.invoices.reminderEnabled })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv.id));
    expect(invAfter.reminderEnabled).toBe(true);

    const logs = await dbHandle.db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, ctx.organization.id))
      .orderBy(desc(schema.auditLogs.createdAt));

    const actions = logs.map((l) => l.action);
    expect(actions).toContain('ar.reply_logged');
    expect(actions).not.toContain('ar.auto_pause_on_reply');
  });

  // =========================================================================
  // 5. PublicEstimateApproveCard / /i/[token] voided document & /api/i/[token]/approve 404
  // =========================================================================
  it('5. Voided public document renders cancelled notice, hides attachments, and /api/i/[token]/approve returns 404 on unsent voided estimate', async () => {
    // PublicEstimateApproveCard SSR behavior when voided
    const voidedApprovedHtml = renderToStaticMarkup(
      React.createElement(PublicEstimateApproveCard, {
        token: 'tok_voided_quote_ssr_1234',
        documentType: 'quote',
        estimateApprovedAt: '2026-12-15T12:00:00.000Z',
        estimateApprovedBy: 'Jane Signer',
        isVoided: true,
      })
    );
    expect(voidedApprovedHtml).toContain('This quote has been cancelled and is no longer active.');
    expect(voidedApprovedHtml).toContain('Prior approval by Jane Signer');
    expect(voidedApprovedHtml).not.toContain('Approve Quote');

    const voidedUnapprovedHtml = renderToStaticMarkup(
      React.createElement(PublicEstimateApproveCard, {
        token: 'tok_voided_quote_ssr_5678',
        documentType: 'estimate',
        estimateApprovedAt: null,
        estimateApprovedBy: null,
        isVoided: true,
      })
    );
    expect(voidedUnapprovedHtml).toBe('');

    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'pub-void@test.local', plan: 'pro' });
    const sentVoidedToken = 'tok_sent_voided_quote_0001';
    const unsentVoidedToken = 'tok_unsent_voided_est_0002';

    const [sentVoidedInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'QUO-VOID-PUB-1',
        publicToken: sentVoidedToken,
        status: 'Cancelled',
        sentAt: new Date('2026-12-20T10:00:00.000Z'),
        voidedAt: new Date('2026-12-21T10:00:00.000Z'),
        voidReason: 'Superseded by revised quote',
        issueDate: '2026-12-20',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 50_000,
        balanceDueMu: 0,
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'pub-void@test.local',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        clientSnapshot: { name: 'Client', email: 'client@test.local', address: '' },
      })
      .returning();

    await dbHandle.db.insert(schema.invoiceAttachments).values({
      organizationId: ctx.organization.id,
      invoiceId: sentVoidedInv.id,
      fileName: 'confidential-voided-scope.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      storageKey: 'attachments/test/voided.pdf',
    });

    const pageEl = await PublicInvoicePage({
      params: Promise.resolve({ token: sentVoidedToken }),
    });
    const pageHtml = renderToStaticMarkup(pageEl);
    expect(pageHtml).toContain('This document has been cancelled');
    expect(pageHtml).toContain('Reason: Superseded by revised quote');
    expect(pageHtml).not.toContain('Supporting Attachments');
    expect(pageHtml).not.toContain('confidential-voided-scope.pdf');

    // Unsent voided estimate on a Pro org -> /api/i/[token]/approve returns 404
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: ctx.organization.id,
      createdByUserId: ctx.user.id,
      invoiceNumber: 'EST-UNSENT-VOID-1',
      publicToken: unsentVoidedToken,
      status: 'Cancelled',
      sentAt: null,
      voidedAt: new Date('2026-12-22T10:00:00.000Z'),
      issueDate: '2026-12-22',
      currencyCode: 'USD',
      currencySymbol: '$',
      grandTotalMu: 40_000,
      balanceDueMu: 0,
      issuerSnapshot: {
        name: 'Studio',
        ownerName: 'Owner',
        email: 'pub-void@test.local',
        phone: '',
        website: '',
        address: '',
        documentType: 'estimate',
      },
      clientSnapshot: { name: 'Client', email: 'client@test.local', address: '' },
    });

    const approveRes = await ESTIMATE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/i/${unsentVoidedToken}/approve`, 'POST', {
        approverName: 'Jane Client',
        signatureType: 'typed',
        signatureData: 'Jane Client',
      }),
      { params: Promise.resolve({ token: unsentVoidedToken }) }
    );
    expect(approveRes.status).toBe(404);
  });

  // =========================================================================
  // 6. 2026 -> 2027 rollover regressions
  // =========================================================================
  it('6a. computeCraGstCliff for 2027 does not spill 2026-Q1 invoice payments from 2026-Q2 into 2026-Q2', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, {
      email: 'cra-2027@test.local',
      plan: 'pro',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });

    // 2026-Q1 invoice ($40,000 CAD) paid in 2026-Q2
    const [q1Inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'INV-CAD-2026Q1',
        publicToken: 'tok_cad_2026q1',
        status: 'Paid',
        issueDate: '2026-02-10',
        currencyCode: 'CAD',
        currencySymbol: 'CA$',
        grandTotalMu: 4_000_000,
        amountPaidMu: 4_000_000,
        balanceDueMu: 0,
        clientSnapshot: { name: 'CAD Client', email: '', address: '' },
      })
      .returning();

    await dbHandle.db.insert(schema.payments).values({
      organizationId: ctx.organization.id,
      invoiceId: q1Inv.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_2026q1_in_q2',
      amountMu: 4_000_000,
      currencyCode: 'CAD',
      status: 'succeeded',
      paidAt: new Date('2026-04-15T12:00:00.000Z'),
    });

    // 2027-Q1 invoice ($5,000 CAD)
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: ctx.organization.id,
      createdByUserId: ctx.user.id,
      invoiceNumber: 'INV-CAD-2027Q1',
      publicToken: 'tok_cad_2027q1',
      status: 'Sent',
      issueDate: '2027-01-15',
      currencyCode: 'CAD',
      currencySymbol: 'CA$',
      grandTotalMu: 500_000,
      balanceDueMu: 500_000,
      clientSnapshot: { name: 'CAD Client', email: '', address: '' },
    });

    const period2027 = resolveTaxPeriodFilter({ taxYear: 2027, regime: 'calendar' });
    const cra = await computeCraGstCliff(dbHandle.db, ctx.organization.id, period2027, false);
    expect(cra).not.toBeNull();
    const q2_2026 = cra!.quartersEvaluated.find((q) => q.key === '2026-Q2');
    const q1_2027 = cra!.quartersEvaluated.find((q) => q.key === '2027-Q1');
    expect(q2_2026?.revenueCad).toBe(0);
    expect(q1_2027?.revenueCad).toBe(5000);
    expect(cra!.singleQuarterMaxCad).toBe(5000);
    expect(cra!.rollingFourQuartersMaxCad).toBe(5000);
    expect(cra!.status).toBe('below');
  });

  it('6b. buildClientStatementData for taxYear: 2027 preserves prior-year open balance and 2027 payment on 2026 invoice', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'stmt-2027@test.local', plan: 'pro' });

    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: ctx.organization.id,
        name: 'Carryover Client',
        email: 'ap@carryover.test',
      })
      .returning();

    const [inv2026] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        clientId: client.id,
        invoiceNumber: 'INV-2026-OPEN',
        publicToken: 'tok_stmt_2026_open',
        status: 'Overdue',
        issueDate: '2026-11-15',
        dueDate: '2026-12-15',
        sentAt: new Date('2026-11-15T10:00:00.000Z'),
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 100_000,
        amountPaidMu: 40_000,
        balanceDueMu: 60_000,
        clientSnapshot: { name: 'Carryover Client', email: 'ap@carryover.test', address: '' },
      })
      .returning();

    await dbHandle.db.insert(schema.payments).values({
      organizationId: ctx.organization.id,
      invoiceId: inv2026.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_2027_on_2026_inv',
      amountMu: 40_000,
      currencyCode: 'USD',
      method: 'bank_transfer',
      status: 'succeeded',
      paidAt: new Date('2027-01-10T12:00:00.000Z'),
    });

    const data = await buildClientStatementData(dbHandle.db, ctx.organization.id, client.id, {
      taxYear: 2027,
      regime: 'calendar',
    });
    expect(data).not.toBeNull();
    expect(data!.openInvoices).toHaveLength(1);
    expect(data!.openInvoices[0]?.invoiceNumber).toBe('INV-2026-OPEN');
    expect(data!.openInvoices[0]?.balanceDueMu).toBe(60_000);
    expect(data!.openBalanceByCurrency.USD?.balanceDueMu).toBe(60_000);
    expect(data!.totalsByCurrency.USD?.paymentsMu).toBe(40_000);
  });

  it('6c. applyLateFeeToInvoice respects reminderSnoozedUntil === todayIso and markOverdueInvoices skips quotes/estimates', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'rollover-ops@test.local', plan: 'pro' });

    const [snoozedTodayInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'INV-SNOOZE-EQ',
        publicToken: 'tok_snooze_eq_today',
        status: 'Overdue',
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        reminderSnoozedUntil: '2027-01-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
        subtotalMu: 50_000,
        sentAt: new Date('2026-12-01T10:00:00.000Z'),
        clientSnapshot: { name: 'Snooze Client', email: '', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'rollover-ops@test.local',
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

    const snoozedRes = await applyLateFeeToInvoice(
      dbHandle.db,
      ctx.organization.id,
      snoozedTodayInv.id,
      new Date('2027-01-15T18:00:00.000Z')
    );
    expect(snoozedRes).toEqual({ applied: false, reason: 'snoozed' });

    // markOverdueInvoices transitions overdue invoices while skipping quotes/estimates
    const [realInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'INV-OVERDUE-2027',
        publicToken: 'tok_overdue_2027_inv',
        status: 'Sent',
        issueDate: '2026-12-20',
        dueDate: '2027-01-05',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        clientSnapshot: { name: 'Client', email: '', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
      })
      .returning();

    const [quoteDoc] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'QUO-SKIP-2027',
        publicToken: 'tok_skip_2027_quote',
        status: 'Sent',
        issueDate: '2026-12-20',
        dueDate: '2027-01-05',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        clientSnapshot: { name: 'Client', email: '', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
      })
      .returning();

    const [estDoc] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'EST-SKIP-2027',
        publicToken: 'tok_skip_2027_est',
        status: 'Viewed',
        issueDate: '2026-12-20',
        dueDate: '2027-01-05',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        clientSnapshot: { name: 'Client', email: '', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'estimate',
        },
      })
      .returning();

    await ctx.scoped.markOverdueInvoices('2027-01-15');

    const [invRow, quoteRow, estRow] = await Promise.all([
      dbHandle.db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, realInv.id)),
      dbHandle.db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, quoteDoc.id)),
      dbHandle.db.select({ status: schema.invoices.status }).from(schema.invoices).where(eq(schema.invoices.id, estDoc.id)),
    ]);
    expect(invRow[0]?.status).toBe('Overdue');
    expect(quoteRow[0]?.status).toBe('Sent');
    expect(estRow[0]?.status).toBe('Viewed');
  });

  it('6d. HeroLiveInvoiceSheet clamps negative qty/rate/taxRate and HomeWorkspaceClient uses role="alert" (non-emerald) for email_verify=expired|invalid', () => {
    const heroHtml = renderToStaticMarkup(React.createElement(HeroLiveInvoiceSheet));
    expect(heroHtml).toContain('aria-label="Quantity"');
    expect(heroHtml).toContain('aria-label="Unit rate"');
    expect(heroHtml).toContain('id="hero-sheet-tax"');

    const heroSrc = readRepoFile('components/HeroLiveInvoiceSheet.tsx');
    expect(heroSrc).toMatch(/aria-label="Quantity"[\s\S]*?qty:\s*Number\.isFinite\(parsed\)\s*\?\s*Math\.max\(0,\s*parsed\)\s*:\s*0/);
    expect(heroSrc).toMatch(/aria-label="Unit rate"[\s\S]*?rate:\s*Number\.isFinite\(parsed\)\s*\?\s*Math\.max\(0,\s*parsed\)\s*:\s*0/);
    expect(heroSrc).toMatch(/id="hero-sheet-tax"[\s\S]*?Math\.min\(100,\s*Math\.max\(0,\s*parsed\)\)/);
    expect(heroSrc).toContain('Math.max(0, Number(item.qty) || 0) * Math.max(0, Number(item.rate) || 0)');
    expect(heroSrc).toContain('Math.min(100, Math.max(0, num))');

    const wsHtml = renderToStaticMarkup(
      React.createElement(LanguageProvider, null, React.createElement(HomeWorkspaceClient))
    );
    expect(wsHtml).toContain('id="main-content"');

    const wsSrc = readRepoFile('components/HomeWorkspaceClient.tsx');
    expect(wsSrc).toContain("status === 'expired'");
    expect(wsSrc).toContain("status === 'invalid'");
    expect(wsSrc).toContain("role={emailVerifyNotice.kind === 'verified' ? 'status' : 'alert'}");
    expect(wsSrc).toMatch(
      /emailVerifyNotice\.kind === 'verified'\s*\?\s*'bg-emerald-50 border-emerald-200 text-emerald-950'\s*:\s*emailVerifyNotice\.kind === 'expired'\s*\?\s*'bg-amber-50 border-amber-200 text-amber-950'\s*:\s*'bg-rose-50 border-rose-200 text-rose-950'/
    );
  });

  // =========================================================================
  // 7. AuthBridgeProvider signOut redirectUrl sanitization
  // =========================================================================
  it('7. AuthBridgeProvider rejects backslash (/\\evil.com), protocol-relative, external URLs, and ASCII control chars in signOut redirectUrl', () => {
    const authSrc = readRepoFile('components/AuthBridgeProvider.tsx');
    expect(authSrc).toContain('function hasAsciiControlChars(value: string): boolean');
    expect(authSrc).toContain('code <= 0x1f || code === 0x7f');
    expect(authSrc).toContain('function sanitizeSignOutRedirectUrl(raw?: string): string');
    expect(authSrc).toContain("trimmed.includes('\\\\')");
    expect(authSrc).toContain("trimmed.startsWith('//')");
    expect(authSrc).toContain("trimmed.includes('://')");
    expect(authSrc).toContain('hasAsciiControlChars(trimmed)');
    expect(authSrc).toContain('const safeRedirect = sanitizeSignOutRedirectUrl(options?.redirectUrl);');
    expect(authSrc).toContain('await clerk.signOut({ redirectUrl: safeRedirect });');
  });
});
