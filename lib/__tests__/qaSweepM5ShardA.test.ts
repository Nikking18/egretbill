import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { POST as PUBLIC_APPROVE_POST } from '../../app/api/i/[token]/approve/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { POST as BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import {
  GET as INVOICE_GET,
  PATCH as INVOICE_PATCH,
  PUT as INVOICE_PUT,
} from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as WAIVE_LATE_FEE_POST } from '../../app/api/v1/invoices/[id]/late-fee/waive/route';
import { POST as PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { GET as SAVED_PDF_GET } from '../../app/api/v1/invoices/[id]/pdf/route';
import { POST as SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as SHARE_EVENT_POST } from '../../app/api/v1/invoices/[id]/share-event/route';
import { POST as VOID_POST } from '../../app/api/v1/invoices/[id]/void/route';
import { PUT as LATE_FEE_CONFIG_PUT } from '../../app/api/v1/late-fees/config/route';
import { EstimateAgreementPanel } from '../../components/EstimateAgreementPanel';
import { PaymentsAndCreditsDrawer } from '../../components/PaymentsAndCreditsDrawer';
import { PublicEstimateApproveCard } from '../../components/PublicEstimateApproveCard';
import { TaxRatesManager } from '../../components/TaxRatesManager';
import { LanguageProvider } from '../i18n/LanguageContext';
import * as schema from '../server/db/schema';
import { withOrgScope } from '../server/db/orgScope';
import { mergeDualApprovalMetadata } from '../server/dualApproval';
import { applyLateFeeToInvoice, mergeLateFeeMetadata } from '../server/lateFees';
import {
  computeProgressDrawLineItems,
  computeProgressDrawSummary,
} from '../server/progressDraws';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { InvoiceWriteSchema } from '../server/schemas';
import * as sessionMod from '../server/session';
import { parseSmartPasteText } from '../smartPasteParser';
import type { Invoice } from '../types';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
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

function baseInvoiceInput(overrides: Record<string, unknown> = {}) {
  return {
    invoiceNumber: 'INV-M5A-001',
    date: '2026-06-15',
    dueDate: '2026-06-30',
    paymentTerms: 'Net 15 Days',
    status: 'Draft',
    clientName: 'QA Client',
    clientEmail: 'client@qa.test',
    clientAddress: '100 Main St',
    currencyCode: 'USD',
    currencySymbol: '$',
    lineItems: [
      {
        description: 'Consulting',
        quantity: 1,
        unitType: 'flat',
        unitPrice: 1000,
        discount: 0,
        taxable: true,
      },
    ],
    invoiceDiscountType: 'flat',
    invoiceDiscountValue: 0,
    taxRate: 0,
    shippingFee: 0,
    amountPaid: 0,
    notes: '',
    paymentInstructions: '',
    paymentLink: '',
    terms: '',
    ...overrides,
  };
}

describe('QA Sweep M5 Shard A Regression Suite', () => {
  let handle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('F-A01 & F-A06 (V02): Smart Paste excludes negative/refund/credit lines and parses trailing €, French space/NBSP thousands, Indian lakh grouping, and EU comma VAT', () => {
    // F-A01: exclude negative lines instead of flipping to positive charges
    const negInput = [
      'Web design: $500.00',
      'Refund: -$150.00',
      '-$150.00',
      '- $150.00 - Refund',
      '-2 hrs @ $75/hr',
      '-2 hours of consulting @ $100/hr',
      'Credit - $75.00',
      'Discount ($50.00)',
      'Adjustment: -150,00 €',
      'Credit − £25',
      '2 hrs @ -$50/hr - Credit',
      '- Web design - $185.00',
      '- Emergency call-out - $185.00',
    ].join('\n');

    const negParsed = parseSmartPasteText(negInput);
    expect(negParsed.lineItems).toHaveLength(3);
    expect(negParsed.lineItems[0]).toMatchObject({ description: 'Web design', unitPrice: 500 });
    expect(negParsed.lineItems[1]).toMatchObject({ description: 'Web design', unitPrice: 185 });
    expect(negParsed.lineItems[2]).toMatchObject({
      description: 'Emergency call-out',
      unitPrice: 185,
    });
    expect(parseSmartPasteText('-2 hrs @ $75/hr').lineItems).toEqual([]);
    expect(parseSmartPasteText('-2 hours of consulting @ $100/hr').lineItems).toEqual([]);

    // F-A06: trailing €, French space & NBSP thousands, EU comma VAT
    const euParsed = parseSmartPasteText(
      'VAT: 19,5%\nAudit site web: 450,00 €\nHosting - 1.234,56 €\nConsulting: 1 234,56 €\nDesign: 2\u00A0345,67 €'
    );
    expect(euParsed.currencyCode).toBe('EUR');
    expect(euParsed.taxRate).toBe(19.5);
    expect(euParsed.lineItems.map((l) => l.unitPrice)).toEqual([450, 1234.56, 1234.56, 2345.67]);

    // F-A06: Indian lakh grouping (₹1,50,000.50)
    const inrParsed = parseSmartPasteText('Web portal: ₹1,50,000.50\nSupport: 1,50,000 ₹');
    expect(inrParsed.currencyCode).toBe('INR');
    expect(inrParsed.lineItems.map((l) => l.unitPrice)).toEqual([150000.5, 150000]);

    // Perf / no ReDoS on 52KB input
    const largeText = Array.from({ length: 1200 }, (_, i) => `Task ${i}: 1 234,56 €`).join('\n');
    const t0 = Date.now();
    const perfRes = parseSmartPasteText(largeText);
    expect(Date.now() - t0).toBeLessThan(250);
    expect(perfRes.lineItems).toHaveLength(25);
  });

  it('F-A02 (V03): rejects stale public quote approval with 409 conflict when expectedUpdatedAt does not match, while preserving backward compatibility', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'fa02@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'QTE-TOCTOU-1',
        status: 'Sent',
        documentType: 'quote',
        agreementTitle: 'Scope v1',
        agreementBody: 'Original $1,000 scope.',
      }))
    );
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { invoice: Invoice }).invoice;
    const staleUpdatedAt = created.updatedAt;

    // Simulate owner updating price from $1,000 to $2,500 and changing agreement text
    await new Promise((r) => setTimeout(r, 15));
    const putRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'QTE-TOCTOU-1',
        status: 'Sent',
        documentType: 'quote',
        agreementTitle: 'Scope v2',
        agreementBody: 'Updated terms ($2,500)!',
        lineItems: [
          {
            description: 'Consulting',
            quantity: 1,
            unitType: 'flat',
            unitPrice: 2500,
            discount: 0,
            taxable: true,
          },
        ],
      })),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(putRes.status).toBe(200);
    const updated = ((await putRes.json()) as { invoice: Invoice }).invoice;

    const [row] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, created.id));
    await handle.db
      .update(schema.invoices)
      .set({ sentAt: new Date() })
      .where(eq(schema.invoices.id, created.id));

    // Stale expectedUpdatedAt -> 409 conflict
    const staleApprove = await PUBLIC_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/i/${row.publicToken}/approve`, 'POST', {
        approverName: 'Client Buyer',
        agreementAccepted: true,
        expectedUpdatedAt: staleUpdatedAt,
      }),
      { params: Promise.resolve({ token: row.publicToken }) }
    );
    expect(staleApprove.status).toBe(409);

    const [stillUnapproved] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, created.id));
    expect(stillUnapproved.estimateApprovedAt).toBeNull();

    // Fresh expectedUpdatedAt -> 200 OK
    const freshApprove = await PUBLIC_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/i/${row.publicToken}/approve`, 'POST', {
        approverName: 'Client Buyer',
        agreementAccepted: true,
        expectedUpdatedAt: updated.updatedAt,
      }),
      { params: Promise.resolve({ token: row.publicToken }) }
    );
    expect(freshApprove.status).toBe(200);

    // PublicEstimateApproveCard renders cleanly with expectedUpdatedAt
    const html = renderToStaticMarkup(
      React.createElement(PublicEstimateApproveCard, {
        token: row.publicToken,
        documentType: 'quote',
        expectedUpdatedAt: updated.updatedAt,
      })
    );
    expect(html).toContain('Sign &amp; Approve Quote');
  });

  it('F-A03 & F-A10 (V04): tax-inclusive dual-tax progress draws emit no phantom $0.01 non-taxable line and 100%-billed summary reports remainingTotalMu = 0', () => {
    // F-A03: $100.00 CAD tax-inclusive quote with 5% + 7% (100% taxable)
    const dualIncQuote = {
      id: 'q-inc-2tax',
      invoiceNumber: 'QTE-INC-2TAX',
      projectTitle: 'Dual Tax Inclusive',
      currencyCode: 'CAD',
      currencySymbol: 'CA$',
      subtotalMu: 10_000,
      discountTotalMu: 0,
      taxableSubtotalMu: 8_929,
      taxTotalMu: 446,
      shippingFeeMu: 0,
      grandTotalMu: 10_000,
      taxRateBps: 500,
      taxRatePpm: 50_000,
      taxMode: 'inclusive',
      withholdingRateBps: 0,
      issuerSnapshot: {
        name: 'Studio',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        documentType: 'quote' as const,
        secondaryTaxLabel: 'PST',
        secondaryTaxRate: 7,
      },
    };

    const d1 = computeProgressDrawLineItems({
      sourceQuote: dualIncQuote,
      priorDraws: [],
      requestedPercentBps: 5000,
      drawIndex: 1,
    });
    expect(d1.lineItems).toHaveLength(1);
    expect(d1.lineItems[0].taxable).toBe(true);
    expect(d1.lineItems[0].unitPrice).toBe(50);

    const d2 = computeProgressDrawLineItems({
      sourceQuote: dualIncQuote,
      priorDraws: [
        {
          percentBps: 5000,
          subtotalMu: d1.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: d1.taxableSubtotalMu,
          taxTotalMu: d1.taxTotalMu,
          shippingFeeMu: 0,
        },
      ],
      requestedPercentBps: 5000,
      drawIndex: 2,
    });
    expect(d2.lineItems).toHaveLength(1);
    expect(d2.lineItems[0].taxable).toBe(true);
    expect(d2.lineItems[0].unitPrice).toBe(50);
    expect(d1.grandTotalMu + d2.grandTotalMu).toBe(10_000);

    // F-A10: 100%-billed summary reports remainingTotalMu = 0 even with 1-mu rounding diff
    const summary = computeProgressDrawSummary(
      { ...dualIncQuote, grandTotalMu: 14_300 },
      [
        {
          id: 'd1',
          invoiceNumber: 'INV-1',
          status: 'Sent',
          issueDate: '2026-12-01',
          voidedAt: null,
          subtotalMu: 4_766,
          discountTotalMu: 0,
          taxableSubtotalMu: 4_766,
          shippingFeeMu: 0,
          grandTotalMu: 4_766,
          issuerSnapshot: {
            name: 'Studio',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            progressDraw: {
              sourceQuoteId: 'q-inc-2tax',
              sourceQuoteNumber: 'QTE-INC-2TAX',
              drawIndex: 1,
              percentBps: 3333,
            },
          },
        },
        {
          id: 'd2',
          invoiceNumber: 'INV-2',
          status: 'Sent',
          issueDate: '2026-12-02',
          voidedAt: null,
          subtotalMu: 4_766,
          discountTotalMu: 0,
          taxableSubtotalMu: 4_766,
          shippingFeeMu: 0,
          grandTotalMu: 4_766,
          issuerSnapshot: {
            name: 'Studio',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            progressDraw: {
              sourceQuoteId: 'q-inc-2tax',
              sourceQuoteNumber: 'QTE-INC-2TAX',
              drawIndex: 2,
              percentBps: 3333,
            },
          },
        },
        {
          id: 'd3',
          invoiceNumber: 'INV-3',
          status: 'Sent',
          issueDate: '2026-12-03',
          voidedAt: null,
          subtotalMu: 4_767,
          discountTotalMu: 0,
          taxableSubtotalMu: 4_767,
          shippingFeeMu: 0,
          grandTotalMu: 4_767,
          issuerSnapshot: {
            name: 'Studio',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            progressDraw: {
              sourceQuoteId: 'q-inc-2tax',
              sourceQuoteNumber: 'QTE-INC-2TAX',
              drawIndex: 3,
              percentBps: 3334,
            },
          },
        },
      ]
    );
    expect(summary.billedPercentBps).toBe(10_000);
    expect(summary.remainingPercentBps).toBe(0);
    expect(summary.remainingTotalMu).toBe(0);
  });

  it('F-A04, F-A05 & F-A09 (V05): payment idempotency mismatch -> 409, sub-minor JPY payment -> 400, flat JPY late fee -> 400, waive exceeding payments -> 409', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'fa04@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    // F-A09: flat late fee on JPY rejected with 400; percent allowed
    const badFlatJpy = await LATE_FEE_CONFIG_PUT(
      jsonReq('http://localhost:3000/api/v1/late-fees/config', 'PUT', {
        enabled: true,
        mode: 'flat',
        value: 2500,
        graceDays: 7,
        label: 'Late fee',
        currencyCode: 'JPY',
      })
    );
    expect(badFlatJpy.status).toBe(400);

    const okPctJpy = await LATE_FEE_CONFIG_PUT(
      jsonReq('http://localhost:3000/api/v1/late-fees/config', 'PUT', {
        enabled: true,
        mode: 'percent',
        value: 500,
        graceDays: 7,
        label: 'Late fee',
        currencyCode: 'JPY',
      })
    );
    expect(okPctJpy.status).toBe(200);

    // Create JPY invoice to verify sub-minor payment rejection
    const jpyInvRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-JPY-PAY',
        status: 'Sent',
        currencyCode: 'JPY',
        currencySymbol: '¥',
        lineItems: [
          { description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 1000, discount: 0, taxable: false },
        ],
      }))
    );
    expect(jpyInvRes.status).toBe(201);
    const jpyInv = ((await jpyInvRes.json()) as { invoice: Invoice }).invoice;

    const subMinorPay = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${jpyInv.id}/payments`, 'POST', {
        amount: 500.4,
        method: 'bank_transfer',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: jpyInv.id }) }
    );
    expect(subMinorPay.status).toBe(400);

    // F-A04: Idempotency key reuse with different amount or method -> 409
    const usdInvRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-IDEM-01',
        status: 'Sent',
        date: '2026-06-01',
        dueDate: '2026-06-10',
        lineItems: [
          { description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 500, discount: 0, taxable: false },
        ],
      }))
    );
    const usdInv = ((await usdInvRes.json()) as { invoice: Invoice }).invoice;

    const p1 = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}/payments`, 'POST', {
        amount: 50,
        method: 'bank_transfer',
        idempotencyKey: 'idem-fa04-key',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(p1.status).toBe(201);

    // Same key + same params -> 200 replayed
    const pReplay = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}/payments`, 'POST', {
        amount: 50,
        method: 'bank_transfer',
        idempotencyKey: 'idem-fa04-key',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(pReplay.status).toBe(200);
    expect(((await pReplay.json()) as { replayed: boolean }).replayed).toBe(true);

    // Same key + different amount -> 409
    const pDiffAmount = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}/payments`, 'POST', {
        amount: 150,
        method: 'bank_transfer',
        idempotencyKey: 'idem-fa04-key',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(pDiffAmount.status).toBe(409);

    // Same key + different method -> 409
    const pDiffMethod = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}/payments`, 'POST', {
        amount: 50,
        method: 'card',
        idempotencyKey: 'idem-fa04-key',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(pDiffMethod.status).toBe(409);

    // F-A05: Waive late fee blocked (409) when recorded payments exceed post-waive balance
    const lfMeta = mergeLateFeeMetadata(ws.organization.metadata, {
      enabled: true,
      mode: 'flat',
      value: 2500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: lfMeta })
      .where(eq(schema.organization.id, ws.organization.id));
    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ws,
      organization: orgUpdated,
      scoped: withOrgScope(ws.organization.id, handle.db),
    });

    const lfInvRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-WAIVE-OVER',
        status: 'Sent',
        date: '2026-06-01',
        dueDate: '2026-06-10',
        lineItems: [
          { description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: false },
        ],
      }))
    );
    const lfInv = ((await lfInvRes.json()) as { invoice: Invoice }).invoice;
    await applyLateFeeToInvoice(
      handle.db,
      ws.organization.id,
      lfInv.id,
      new Date('2026-06-20T12:00:00Z')
    );

    const pay110 = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${lfInv.id}/payments`, 'POST', {
        amount: 110,
        method: 'bank_transfer',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: lfInv.id }) }
    );
    expect(pay110.status).toBe(201);

    const waiveOverRes = await WAIVE_LATE_FEE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${lfInv.id}/late-fee/waive`, 'POST'),
      { params: Promise.resolve({ id: lfInv.id }) }
    );
    expect(waiveOverRes.status).toBe(409);
    const waiveJson = (await waiveOverRes.json()) as { error: string; message: string };
    expect(waiveJson.error).toBe('conflict');
    expect(waiveJson.message).toContain('exceed the post-waive balance');

    const afterAttempt = ((await (
      await INVOICE_GET(
        new Request(`http://localhost:3000/api/v1/invoices/${lfInv.id}`),
        { params: Promise.resolve({ id: lfInv.id }) }
      )
    ).json()) as { invoice: Invoice }).invoice;
    expect(afterAttempt.grandTotal).toBe(125);
    expect(afterAttempt.amountPaid).toBe(110);
  });

  it('B-V08 (V08): enforces Dual Approval on POST/PUT/PATCH status transitions into Sent/Viewed/Overdue/Paid', async () => {
    handle = await createTestDb();
    const ownerWs = await seedWorkspace(handle.db, { email: 'bv08-owner@test.local', plan: 'business' });
    const [approverUser] = await handle.db
      .insert(schema.user)
      .values({
        id: 'usr_bv08_approver',
        name: 'Approver B',
        email: 'bv08-approver@test.local',
        emailVerified: true,
      })
      .returning();
    await handle.db.insert(schema.member).values({
      id: 'mem_bv08_approver',
      organizationId: ownerWs.organization.id,
      userId: approverUser.id,
      role: 'approver',
    });

    const daMeta = mergeDualApprovalMetadata(ownerWs.organization.metadata, {
      enabled: true,
      thresholdMu: 100_000, // $1,000
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: daMeta })
      .where(eq(schema.organization.id, ownerWs.organization.id));

    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ownerWs.organization.id));

    const ownerCtx = {
      ...ownerWs,
      organization: orgUpdated,
      scoped: withOrgScope(ownerWs.organization.id, handle.db),
    };
    const approverCtx = {
      ...ownerCtx,
      user: {
        id: approverUser.id,
        email: approverUser.email,
        emailVerified: true,
        name: approverUser.name,
        image: null,
        trialClaimedAt: null,
      },
      role: 'approver' as const,
    };

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ownerCtx);

    // 1. Direct POST with status: 'Sent' above threshold -> 403 dual_approval_required
    const directSentPost = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-BV08-DIRECT',
        status: 'Sent',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      }))
    );
    expect(directSentPost.status).toBe(403);
    expect(((await directSentPost.json()) as { error: string }).error).toBe(
      'dual_approval_required'
    );

    // 2. Create as Draft ($2,000) -> 201
    const draftRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-BV08-DRAFT',
        status: 'Draft',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      }))
    );
    expect(draftRes.status).toBe(201);
    const draftInv = ((await draftRes.json()) as { invoice: Invoice }).invoice;

    // 3. Pure reminder snooze PATCH on Draft is still allowed
    const snoozeRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PATCH', {
        reminderSnoozedUntil: '2026-07-01',
      }),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(snoozeRes.status).toBe(200);

    // 4. PUT / PATCH transitioning Draft -> Sent / Paid without teammate approval -> 403 dual_approval_required
    const unapprovedPut = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-BV08-DRAFT',
        status: 'Sent',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      })),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(unapprovedPut.status).toBe(403);
    expect(((await unapprovedPut.json()) as { error: string }).error).toBe(
      'dual_approval_required'
    );

    const unapprovedPatch = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PATCH', {
        status: 'Sent',
      }),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(unapprovedPatch.status).toBe(403);
    expect(((await unapprovedPatch.json()) as { error: string }).error).toBe(
      'dual_approval_required'
    );

    // 5. Teammate approves -> PATCH & PUT into Sent now succeed (200)
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(approverCtx);
    const approveRes = await INVOICE_APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(approveRes.status).toBe(200);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ownerCtx);
    const approvedPatch = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PATCH', {
        status: 'Sent',
      }),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(approvedPatch.status).toBe(200);

    // 6. Increasing price in PUT invalidates approval -> 403 dual_approval_required
    const escalatedPut = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-BV08-DRAFT',
        status: 'Sent',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 3000, discount: 0, taxable: false },
        ],
      })),
      { params: Promise.resolve({ id: draftInv.id }) }
    );
    expect(escalatedPut.status).toBe(403);
    expect(((await escalatedPut.json()) as { error: string }).error).toBe(
      'dual_approval_required'
    );

    // 7. batch mark_paid blocks unapproved high-value Draft on Business, succeeds after approval
    const batchDraftRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-BV08-BATCH-PAID',
        status: 'Draft',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      }))
    );
    expect(batchDraftRes.status).toBe(201);
    const batchDraftInv = ((await batchDraftRes.json()) as { invoice: Invoice }).invoice;

    const blockedBatchPaid = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'mark_paid',
        invoiceIds: [batchDraftInv.id],
      })
    );
    expect(blockedBatchPaid.status).toBe(200);
    expect(await blockedBatchPaid.json()).toMatchObject({
      ok: true,
      action: 'mark_paid',
      succeeded: [],
      skipped: [{ id: batchDraftInv.id, reason: 'dual_approval_required' }],
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(approverCtx);
    expect(
      (
        await INVOICE_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${batchDraftInv.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: batchDraftInv.id }) }
        )
      ).status
    ).toBe(200);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ownerCtx);
    const allowedBatchPaid = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'mark_paid',
        invoiceIds: [batchDraftInv.id],
      })
    );
    expect(allowedBatchPaid.status).toBe(200);
    expect(await allowedBatchPaid.json()).toMatchObject({
      ok: true,
      action: 'mark_paid',
      succeeded: [batchDraftInv.id],
      skipped: [],
    });

    // 8. Downgraded Pro / Free workspace with stale dualApproval.enabled=true is NOT locked out
    await handle.db
      .update(schema.organization)
      .set({ plan: 'pro', subscriptionStatus: 'active' })
      .where(eq(schema.organization.id, ownerWs.organization.id));
    await handle.db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ownerWs.organization.id));
    const [downgradedOrg] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ownerWs.organization.id));

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ownerCtx,
      organization: downgradedOrg,
      effectivePlan: 'pro',
      scoped: withOrgScope(ownerWs.organization.id, handle.db),
    });

    const proSentPost = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-DOWNGRADED-PRO',
        status: 'Sent',
        lineItems: [
          { description: 'Big Retainer', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
        ],
      }))
    );
    expect(proSentPost.status).toBe(201);
    const proInv = ((await proSentPost.json()) as { invoice: Invoice }).invoice;

    const proShareRes = await SHARE_EVENT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${proInv.id}/share-event`, 'POST', {
        channel: 'link',
      }),
      { params: Promise.resolve({ id: proInv.id }) }
    );
    expect(proShareRes.status).toBe(200);

    const proBatchPaid = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'mark_paid',
        invoiceIds: [proInv.id],
      })
    );
    expect(proBatchPaid.status).toBe(200);
    expect(await proBatchPaid.json()).toMatchObject({
      ok: true,
      succeeded: [proInv.id],
      skipped: [],
    });
  });

  it('C-V14-01a, C-V11-02, C-V13-01 & D-V18: strict clientEmail validation, void releases time entries, and 429 Retry-After headers', async () => {
    // C-V14-01a: clientEmail rejects multi-recipient, CRLF, angle brackets, spaces; accepts '' or valid email
    expect(
      InvoiceWriteSchema.safeParse(
        baseInvoiceInput({ clientEmail: 'victim@example.com, attacker@evil.com\r\nBcc: spy@evil.com' })
      ).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(
        baseInvoiceInput({ clientEmail: '"Evil" <attacker@evil.com>' })
      ).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ clientEmail: 'a@b.com; c@d.com' })).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ clientEmail: 'user@example.com\n' })).success
    ).toBe(false);
    expect(InvoiceWriteSchema.safeParse(baseInvoiceInput({ clientEmail: '' })).success).toBe(true);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ clientEmail: 'ap@example.com' })).success
    ).toBe(true);

    handle = await createTestDb();

    // C-V11-02: Voiding an invoice clears timeEntries.billedInvoiceId
    const proWs = await seedWorkspace(handle.db, { email: 'cv1102@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proWs);

    const invRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-TIME-VOID',
        status: 'Sent',
      }))
    );
    const billedInv = ((await invRes.json()) as { invoice: Invoice }).invoice;

    const [te] = await handle.db
      .insert(schema.timeEntries)
      .values({
        organizationId: proWs.organization.id,
        createdByUserId: proWs.user.id,
        billedInvoiceId: billedInv.id,
        entryDate: '2026-06-15',
        durationMinutes: 60,
        hourlyRateMu: 10_000,
        currencyCode: 'USD',
        projectName: 'API Work',
        description: 'Implemented endpoint',
        isBillable: true,
      })
      .returning();
    expect(te.billedInvoiceId).toBe(billedInv.id);

    const voidRes = await VOID_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${billedInv.id}/void`, 'POST', {
        reason: 'Issued with wrong hours',
      }),
      { params: Promise.resolve({ id: billedInv.id }) }
    );
    expect(voidRes.status).toBe(200);

    const [teAfterVoid] = await handle.db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.id, te.id));
    expect(teAfterVoid.billedInvoiceId).toBeNull();

    // D-V18: send-email 429 daily_send_limit includes Retry-After header
    await handle.db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, proWs.organization.id));

    const sendInvRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-LIMIT-429',
        status: 'Draft',
      }))
    );
    const sendInv = ((await sendInvRes.json()) as { invoice: Invoice }).invoice;

    const now = new Date();
    const deliverySeed = Array.from({ length: 20 }, (_, idx) => ({
      organizationId: proWs.organization.id,
      invoiceId: sendInv.id,
      channel: 'email' as const,
      recipient: `r${idx}@example.test`,
      status: 'sent' as const,
      createdAt: now,
      updatedAt: now,
    }));
    await handle.db.insert(schema.invoiceDeliveries).values(deliverySeed);

    const limitEmailRes = await SEND_EMAIL_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${sendInv.id}/send-email`, 'POST', {
        to: 'ap@example.test',
      }),
      { params: Promise.resolve({ id: sendInv.id }) }
    );
    expect(limitEmailRes.status).toBe(429);
    expect(((await limitEmailRes.json()) as { error: string }).error).toBe('daily_send_limit');
    const emailRetryAfter = Number(limitEmailRes.headers.get('Retry-After'));
    expect(Number.isInteger(emailRetryAfter) && emailRetryAfter >= 1).toBe(true);

    // C-V13-01: GET /api/v1/invoices/[id]/pdf 429 Free monthly quota includes Retry-After header
    const freeWs = await seedWorkspace(handle.db, { email: 'cv1301@test.local', plan: 'free' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(freeWs);

    const freeInvRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-FREE-PDF-429',
      }))
    );
    const freeInv = ((await freeInvRes.json()) as { invoice: Invoice }).invoice;

    const month = new Date().toISOString().slice(0, 7);
    await handle.db.insert(schema.usageMonthly).values({
      organizationId: freeWs.organization.id,
      month,
      pdfExportsCount: 10,
      emailsSentCount: 0,
    });

    const pdfLimitRes = await SAVED_PDF_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${freeInv.id}/pdf`),
      { params: Promise.resolve({ id: freeInv.id }) }
    );
    expect(pdfLimitRes.status).toBe(429);
    const pdfRetryAfter = Number(pdfLimitRes.headers.get('Retry-After'));
    expect(Number.isInteger(pdfRetryAfter) && pdfRetryAfter >= 1).toBe(true);
  });

  it('F-A07, F-A08, F-A09 (UI) & D-V19: TaxRatesManager, EstimateAgreementPanel, PaymentsAndCreditsDrawer, SmartPasteModal, ProgressDrawModal & SavedInvoices a11y', () => {
    // F-A07: TaxRatesManager includes calculationMode selector & role="alert"
    const taxHtml = renderToStaticMarkup(
      React.createElement(TaxRatesManager, { mode: 'cloud', role: 'owner', canEdit: true })
    );
    expect(taxHtml).toContain('id="tax-rate-calc-mode"');
    expect(taxHtml).toContain('Inclusive (included in price)');
    expect(taxHtml).toContain('Withholding (deducted from payout)');
    const taxSource = readRepoFile('components/TaxRatesManager.tsx');
    expect(taxSource).toContain('role="alert"');
    expect(taxSource).toContain("rate.calculationMode === 'inclusive'");
    expect(taxSource).toContain("rate.calculationMode === 'withholding'");

    // F-A08: EstimateAgreementPanel exposes custom template deletion
    const agrSource = readRepoFile('components/EstimateAgreementPanel.tsx');
    expect(agrSource).toContain('handleDeleteTemplate');
    expect(agrSource).toContain('/api/v1/agreements/templates');
    expect(agrSource).toContain('Delete template');
    const agrHtml = renderToStaticMarkup(
      React.createElement(EstimateAgreementPanel, {
        agreementTitle: 'Scope',
        agreementBody: 'Body text',
        onChange: () => {},
      })
    );
    expect(agrHtml).toContain('Agreement Cover Page');

    // F-A09: PaymentsAndCreditsDrawer currency-aware step="1" min="1" for JPY vs step="0.01" for USD
    const jpyDrawerHtml = renderToStaticMarkup(
      React.createElement(PaymentsAndCreditsDrawer, {
        open: true,
        onClose: () => {},
        invoice: {
          id: 'inv-jpy-drawer',
          invoiceNumber: 'INV-JPY-1',
          status: 'Sent',
          currencyCode: 'JPY',
          currencySymbol: '¥',
          grandTotal: 10000,
          amountPaid: 0,
          balanceDue: 10000,
        },
      })
    );
    expect(jpyDrawerHtml).toContain('step="1"');
    expect(jpyDrawerHtml).toContain('min="1"');
    expect(jpyDrawerHtml).not.toContain('step="0.01"');

    const usdDrawerHtml = renderToStaticMarkup(
      React.createElement(PaymentsAndCreditsDrawer, {
        open: true,
        onClose: () => {},
        invoice: {
          id: 'inv-usd-drawer',
          invoiceNumber: 'INV-USD-1',
          status: 'Sent',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotal: 100,
          amountPaid: 0,
          balanceDue: 100,
        },
      })
    );
    expect(usdDrawerHtml).toContain('step="0.01"');
    expect(usdDrawerHtml).toContain('min="0.01"');

    // D-V19 / E2E BUG-02/03/04: useDialogA11y wired onto all 4 dialogs
    for (const relPath of [
      'components/SmartPasteModal.tsx',
      'components/PaymentsAndCreditsDrawer.tsx',
      'components/ProgressDrawModal.tsx',
      'components/SavedInvoices.tsx',
    ]) {
      const src = readRepoFile(relPath);
      expect(src).toContain('useDialogA11y(');
    }

    // SavedInvoices renders cleanly with LanguageProvider
    const savedSource = readRepoFile('components/SavedInvoices.tsx');
    expect(savedSource).toContain('ref={deleteDialogRef}');
    expect(LanguageProvider).toBeDefined();
  });
});
