import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as PACK_GET } from '../../app/api/v1/exports/pack/route';
import {
  GET as EXPENSES_GET,
  POST as EXPENSES_POST,
} from '../../app/api/v1/expenses/route';
import { PATCH as EXPENSE_PATCH } from '../../app/api/v1/expenses/[id]/route';
import { PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import {
  DELETE as PROFILE_DELETE,
  GET as PROFILE_GET,
  PUT as PROFILE_PUT,
} from '../../app/api/v1/profile/route';
import { GET as TAX_SUMMARY_GET } from '../../app/api/v1/reports/tax-summary/route';
import {
  EXPENSES_CSV_HEADERS,
  UTF8_BOM,
  serializeExpensesToCsv,
} from '../csvExport';
import { sanitizeBackupPayload } from '../invoiceDefaults';
import { TaxSummaryDocument } from '../pdf/TaxSummaryDocument';
import { renderTaxSummaryPdf } from '../pdf/render';
import { buildBookkeeperOverview } from '../server/bookkeeperOverview';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { loadPublicInvoiceByToken } from '../server/delivery';
import {
  EXPENSE_DEDUCTIBILITIES,
  computeDeductibleAmountMu,
} from '../server/expenses';
import { runMigrationImport } from '../server/migration';
import { computeProgressDrawSummary } from '../server/progressDraws';
import { MigrationImportSchema } from '../server/schemas';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { LocalDevObjectStorage, setObjectStorageForTests } from '../server/storage';
import {
  MAX_EXPORT_ATTACHMENTS_BYTES,
  MAX_EXPORT_PACK_PDFS,
  buildWorkspaceTaxSummary,
  partitionExportAssets,
} from '../server/taxSummary';
import { parseStoreZipEntries } from '../server/zipWriter';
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

describe('Immediate Fixes — Milestone M1 (Schema & Backend Core)', () => {
  let handle: TestDbHandle;
  let storageDir: string;

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    handle = await createTestDb();
    storageDir = await mkdtemp(path.join(os.tmpdir(), 'eb-m1-test-'));
    setObjectStorageForTests(new LocalDevObjectStorage(storageDir));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setObjectStorageForTests(null);
    await handle.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  it('Migration 0015 supports safe up -> down -> up rollback without losing existing data', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'mig15@test.local', plan: 'pro' });
    const [exp] = await handle.db
      .insert(schema.expenses)
      .values({
        organizationId: ws.organization.id,
        expenseDate: '2026-07-01',
        vendor: 'Contractor Co',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 250_000,
        taxMu: 0,
        isContractorPayment: true,
        deductibility: '50_meals',
      })
      .returning();

    expect(exp.isContractorPayment).toBe(true);
    expect(exp.deductibility).toBe('50_meals');

    // Verify 0015 columns and index exist initially
    const initialIdx = await handle.client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'expenses_org_contractor_idx'`
    );
    expect(initialIdx.rows).toHaveLength(1);

    // Run down migration
    const downSql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/rollback/0015_expenses_and_statement_guidance.down.sql'),
      'utf8'
    );
    await handle.client.exec(downSql);

    const afterDownIdx = await handle.client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'expenses_org_contractor_idx'`
    );
    expect(afterDownIdx.rows).toHaveLength(0);

    const afterDownCols = await handle.client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'expenses' AND column_name IN ('is_contractor_payment', 'deductibility')`
    );
    expect(afterDownCols.rows).toHaveLength(0);

    // Existing row survived
    const survivingRows = await handle.client.query<{ vendor: string }>(
      `SELECT vendor FROM expenses WHERE id = $1`,
      [exp.id]
    );
    expect(survivingRows.rows[0]?.vendor).toBe('Contractor Co');

    // Re-apply up migration
    const upSql = fs
      .readFileSync(
        path.resolve(process.cwd(), 'drizzle/0015_expenses_and_statement_guidance.sql'),
        'utf8'
      )
      .replace(/--> statement-breakpoint/g, '');
    await handle.client.exec(upSql);

    const afterUpIdx = await handle.client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'expenses_org_contractor_idx'`
    );
    expect(afterUpIdx.rows).toHaveLength(1);

    const afterUpBpCols = await handle.client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'business_profiles' AND column_name = 'default_payment_instructions'`
    );
    expect(afterUpBpCols.rows).toHaveLength(1);
  });

  it('Profile defaultPaymentInstructions: validates, strips control chars, persists on PUT, and resets on DELETE', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'profile-m1@test.local', plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    // Reject > 3000 chars
    const tooLongRes = await PROFILE_PUT(
      jsonReq('http://localhost:3000/api/v1/profile', 'PUT', {
        defaultPaymentInstructions: 'x'.repeat(3001),
      })
    );
    expect(tooLongRes.status).toBe(400);

    // Save multi-line guidance with embedded control chars stripped
    const putRes = await PROFILE_PUT(
      jsonReq('http://localhost:3000/api/v1/profile', 'PUT', {
        name: 'North Studio',
        defaultPaymentInstructions:
          'Interac e-Transfer:\u0000 pay@north.test\r\nZelle: \u0007pay@north.test\u001B',
      })
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      profile: { defaultPaymentInstructions?: string };
    };
    expect(putJson.profile.defaultPaymentInstructions).toBe(
      'Interac e-Transfer: pay@north.test\nZelle: pay@north.test'
    );

    const getRes = await PROFILE_GET(jsonReq('http://localhost:3000/api/v1/profile', 'GET'));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      profile: { defaultPaymentInstructions?: string };
    };
    expect(getJson.profile.defaultPaymentInstructions).toBe(
      'Interac e-Transfer: pay@north.test\nZelle: pay@north.test'
    );

    const delRes = await PROFILE_DELETE(jsonReq('http://localhost:3000/api/v1/profile', 'DELETE'));
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as {
      profile: { defaultPaymentInstructions?: string };
    };
    expect(delJson.profile.defaultPaymentInstructions).toBe('');
  });

  it('Expenses R2 & R3: deductibility math, ?contractorOnly filter, PATCH after rebill, and CSV export', async () => {
    expect(EXPENSE_DEDUCTIBILITIES).toEqual(['yes', '50_meals', 'no']);
    expect(computeDeductibleAmountMu(10_000, 'yes')).toBe(10_000);
    expect(computeDeductibleAmountMu(101, '50_meals')).toBe(51);
    expect(computeDeductibleAmountMu(10_000, 'no')).toBe(0);

    const ws = await seedWorkspace(handle.db, { email: 'exp-m1@test.local', plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    const [client] = await handle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Client One' })
      .returning();

    const [rebillInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-REBILL-1',
        publicToken: 'tok_rebill_1_m1',
        status: 'Draft',
        issueDate: '2026-04-01',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Client One', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      })
      .returning();

    // Create contractor expense, 50% meal expense, and non-deductible expense
    const c1 = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-04-10',
        vendor: 'Alex Dev LLC',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amount: 2100,
        tax: 0,
        isBillable: true,
        clientId: client.id,
        isContractorPayment: true,
        deductibility: 'yes',
      })
    );
    expect(c1.status).toBe(201);
    const e1 = ((await c1.json()) as {
      expense: {
        id: string;
        isContractorPayment: boolean;
        deductibility: string;
        deductibleAmount: number;
      };
    }).expense;
    expect(e1.isContractorPayment).toBe(true);
    expect(e1.deductibility).toBe('yes');
    expect(e1.deductibleAmount).toBe(2100);

    await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-04-11',
        vendor: 'Bistro Lunch',
        category: 'Travel & Meals',
        currencyCode: 'USD',
        amount: 100,
        tax: 0,
        deductibility: '50_meals',
      })
    );

    await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-04-12',
        vendor: 'Club Dues',
        category: 'Other',
        currencyCode: 'USD',
        amount: 200,
        tax: 0,
        deductibility: 'no',
      })
    );

    // Filter contractorOnly=true
    const contractorListRes = await EXPENSES_GET(
      jsonReq('http://localhost:3000/api/v1/expenses?taxYear=2026&contractorOnly=true', 'GET')
    );
    expect(contractorListRes.status).toBe(200);
    const contractorListJson = (await contractorListRes.json()) as {
      expenses: Array<{ id: string }>;
      summaryByCurrency: Record<
        string,
        { deductibleTotal: number; contractorCount: number; contractorTotal: number }
      >;
    };
    expect(contractorListJson.expenses).toHaveLength(1);
    expect(contractorListJson.expenses[0].id).toBe(e1.id);

    // Full list summaryByCurrency: total 2400, deductible 2100 + 50 + 0 = 2150, contractorCount 1, contractorTotal 2100
    const allListRes = await EXPENSES_GET(
      jsonReq('http://localhost:3000/api/v1/expenses?taxYear=2026', 'GET')
    );
    const allListJson = (await allListRes.json()) as {
      summaryByCurrency: Record<
        string,
        { total: number; deductibleTotal: number; contractorCount: number; contractorTotal: number }
      >;
    };
    expect(allListJson.summaryByCurrency.USD).toMatchObject({
      total: 2400,
      deductibleTotal: 2150,
      contractorCount: 1,
      contractorTotal: 2100,
    });

    // Mark e1 as rebilled, then verify isContractorPayment & deductibility can still be patched while amount stays locked
    await handle.db
      .update(schema.expenses)
      .set({ rebilledInvoiceId: rebillInv.id })
      .where(eq(schema.expenses.id, e1.id));

    const lockedAmountPatch = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${e1.id}`, 'PATCH', {
        amount: 2200,
      }),
      { params: Promise.resolve({ id: e1.id }) }
    );
    expect(lockedAmountPatch.status).toBe(409);

    const allowedMetaPatch = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${e1.id}`, 'PATCH', {
        isContractorPayment: false,
        deductibility: '50_meals',
      }),
      { params: Promise.resolve({ id: e1.id }) }
    );
    expect(allowedMetaPatch.status).toBe(200);
    const patchedJson = (await allowedMetaPatch.json()) as {
      expense: { isContractorPayment: boolean; deductibility: string; deductibleAmount: number };
    };
    expect(patchedJson.expense.isContractorPayment).toBe(false);
    expect(patchedJson.expense.deductibility).toBe('50_meals');
    expect(patchedJson.expense.deductibleAmount).toBe(1050);

    // CSV export headers, optional legacy fields, and OWASP formula neutralization
    const csv = serializeExpensesToCsv([
      {
        expenseDate: '2026-04-10',
        vendor: '=CMD()',
        category: 'Travel & Meals',
        currencyCode: 'USD',
        amount: 100,
        tax: 0,
        isBillable: false,
        isContractorPayment: true,
        deductibility: '50_meals',
      },
      {
        // Backward compatibility: new fields omitted
        expenseDate: '2026-04-11',
        vendor: 'Plain Vendor',
        category: 'Other',
        currencyCode: 'USD',
        amount: 75,
        tax: 0,
        isBillable: false,
      },
    ]);
    expect(csv.startsWith(UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe(EXPENSES_CSV_HEADERS.join(','));
    expect(lines[0]).toContain('Contractor (1099-NEC),Tax-Deductible,Deductible Amount');
    expect(lines[1]).toContain("'=CMD()");
    expect(lines[1]).toContain(',Yes,50% Meals,50.00');
    expect(lines[2]).toContain(',No,Yes,75.00');
  });

  it('Tax Summary, Bookkeeper Overview & PDF aggregate outbound contractor expenses even with 0 invoices', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'tax-m1@test.local', plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    // 0 invoices! Only contractor expenses (with mixed case vendor names) + outbound payment + non-deductible expense
    await handle.db.insert(schema.expenses).values([
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-03-10',
        vendor: 'Nova Subcontractor LLC',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 120_000, // $1,200
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-05-15',
        vendor: 'nova subcontractor llc',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 90_000, // $900 -> combined $2,100 >= $2,000 threshold!
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-06-01',
        vendor: 'Small Freelancer',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 50_000, // $500 < $2,000
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-06-10',
        vendor: 'Client Dinner',
        category: 'Travel & Meals',
        currencyCode: 'USD',
        amountMu: 20_000, // $200 -> 50% deductible = $100
        taxMu: 0,
        isContractorPayment: false,
        deductibility: '50_meals',
      },
    ]);

    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      direction: 'outbound',
      provider: 'manual',
      idempotencyKey: 'out_pay_nova_1',
      amountMu: 40_000, // $400 more to Nova Subcontractor LLC -> total $2,500
      currencyCode: 'USD',
      reference: 'Nova Subcontractor LLC',
      status: 'succeeded',
      paidAt: new Date('2026-07-01T12:00:00.000Z'),
    });

    const summary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });

    const usd = summary.byCurrency.USD;
    expect(usd).toBeDefined();
    expect(usd.vendorOutboundTotal).toBe(3000); // $1,200 + $900 + $500 + $400
    expect(usd.vendorOutbound1099Count).toBe(1);
    expect(usd.vendorOutboundSummaries).toEqual([
      {
        vendorKey: 'nova subcontractor llc',
        vendorName: 'Nova Subcontractor LLC',
        paymentCount: 3,
        totalPaidMu: 250_000,
        totalPaid: 2500,
        meets1099Threshold: true,
      },
      {
        vendorKey: 'small freelancer',
        vendorName: 'Small Freelancer',
        paymentCount: 1,
        totalPaidMu: 50_000,
        totalPaid: 500,
        meets1099Threshold: false,
      },
    ]);

    // API route returns deductibleTotal and contractorTotal in expensesByCurrency
    const apiRes = await TAX_SUMMARY_GET(
      jsonReq('http://localhost:3000/api/v1/reports/tax-summary?taxYear=2026&regime=calendar', 'GET')
    );
    expect(apiRes.status).toBe(200);
    const apiJson = (await apiRes.json()) as {
      expensesByCurrency: Record<
        string,
        { total: number; deductibleTotal: number; contractorCount: number; contractorTotal: number }
      >;
      exportVolume: { invoicePdfCount: number; exceedsLimits: boolean; quarters: Array<{ quarter: string }> };
    };
    expect(apiJson.expensesByCurrency.USD).toMatchObject({
      total: 2800,
      deductibleTotal: 2700,
      contractorCount: 3,
      contractorTotal: 2600,
    });
    expect(apiJson.exportVolume.quarters.map((q) => q.quarter)).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);

    // Bookkeeper overview includes contractor expenses in usd1099VendorCount
    const currentYear = new Date().getUTCFullYear();
    if (currentYear === 2026) {
      const overview = await buildBookkeeperOverview(handle.db, {
        userId: ws.user.id,
        activeOrganizationId: ws.organization.id,
        now: new Date('2026-08-01T12:00:00.000Z'),
      });
      expect(overview.workspaces[0].usd1099VendorCount).toBe(1);
    } else {
      await handle.db.insert(schema.expenses).values({
        organizationId: ws.organization.id,
        expenseDate: `${currentYear}-03-10`,
        vendor: 'Current Year Contractor',
        category: 'Contractors & Freelancers',
        currencyCode: 'USD',
        amountMu: 210_000,
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      });
      const overview = await buildBookkeeperOverview(handle.db, {
        userId: ws.user.id,
        activeOrganizationId: ws.organization.id,
        now: new Date(`${currentYear}-08-01T12:00:00.000Z`),
      });
      expect(overview.workspaces[0].usd1099VendorCount).toBe(1);
    }

    // PDF rendering preserves signature and includes outbound contractor + deductible expenses sections
    const pdfBuf = await renderTaxSummaryPdf(summary, 'us', '2026-12-20T00:00:00.000Z');
    expect(pdfBuf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfBuf.byteLength).toBeGreaterThan(1500);
    const pdfMarkup = renderToStaticMarkup(
      React.createElement(TaxSummaryDocument, {
        profile: summary.businessProfileSummary,
        period: summary.period,
        filingProfile: 'us',
        byCurrency: summary.byCurrency,
        readinessChecks: summary.readinessChecks,
        craGstCliff: summary.craGstCliff,
        generatedAtIso: '2026-12-20T00:00:00.000Z',
      })
    );
    expect(pdfMarkup).toContain('Nova Subcontractor LLC');
    expect(pdfMarkup).toContain('Deductible Expenses');
    expect(pdfMarkup).toContain('Outbound Contractor Payments');
  });

  it('R7a: shared deterministic partitioner splits >100 PDFs, >25 MB receipts/attachments, oversized files, and respects UK/AU quarter regimes', async () => {
    // 1. > 100 invoices splits into 100 + 5
    const manyInvoices = Array.from({ length: 105 }, (_, i) => ({
      id: `inv-${i + 1}`,
      issueDate: '2026-01-15',
      attachments: [],
    }));
    const pdfParts = partitionExportAssets({ invoices: manyInvoices, receipts: [] });
    expect(pdfParts).toHaveLength(2);
    expect(pdfParts[0].invoiceCount).toBe(MAX_EXPORT_PACK_PDFS);
    expect(pdfParts[1].invoiceCount).toBe(5);
    expect(new Set([...pdfParts[0].invoiceIds, ...pdfParts[1].invoiceIds]).size).toBe(105);

    // 2. <= 100 invoices (2 invoices) + 3 standalone receipts of 10 MB each (30 MB > 25 MB) + oversized 26 MB receipt
    const mb = 1024 * 1024;
    const mixedParts = partitionExportAssets({
      invoices: [
        { id: 'inv-a', issueDate: '2026-02-01', attachments: [{ id: 'att-1', sizeBytes: 4 * mb }] },
        { id: 'inv-b', issueDate: '2026-03-01', attachments: [] },
      ],
      receipts: [
        { id: 'rec-1', expenseDate: '2026-04-01', sizeBytes: 10 * mb },
        { id: 'rec-2', expenseDate: '2026-04-02', sizeBytes: 10 * mb },
        { id: 'rec-3', expenseDate: '2026-04-03', sizeBytes: 10 * mb },
        { id: 'rec-huge', expenseDate: '2026-04-04', sizeBytes: 26 * mb },
      ],
    });
    expect(mixedParts).toHaveLength(3);
    // Part 1: inv-a (4MB att) + inv-b + rec-1 (10MB) + rec-2 (10MB) = 24MB <= 25MB
    expect(mixedParts[0]).toMatchObject({
      part: 1,
      invoiceCount: 2,
      attachmentCount: 1,
      receiptCount: 2,
      attachmentBytes: 24 * mb,
    });
    // Part 2: rec-3 (10MB)
    expect(mixedParts[1]).toMatchObject({
      part: 2,
      invoiceCount: 0,
      receiptCount: 1,
      attachmentBytes: 10 * mb,
    });
    // Part 3: rec-huge (26MB oversized)
    expect(mixedParts[2]).toMatchObject({
      part: 3,
      receiptIds: ['rec-huge'],
      oversizedItemCount: 1,
    });

    // 3. End-to-end /api/v1/reports/tax-summary & /api/v1/exports/pack?part=N with real storage files
    const ws = await seedWorkspace(handle.db, { email: 'pack-m1@test.local', plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    const storage = new LocalDevObjectStorage(storageDir);
    setObjectStorageForTests(storage);

    const [invUk] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-UK-1',
        publicToken: 'tok_uk_1_pack',
        status: 'Sent',
        issueDate: '2026-05-10', // UK Q1 (Apr 6 - Jul 5)
        currencyCode: 'GBP',
        currencySymbol: '£',
        clientSnapshot: { name: 'UK Client', address: '' },
        subtotalMu: 10_000,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    // Put two 13 MB invoice attachments (26 MB total > 25 MB) + one 3 MB expense receipt
    const att1Key = `orgs/${ws.organization.id}/att-1.pdf`;
    const att2Key = `orgs/${ws.organization.id}/att-2.pdf`;
    const recKey = `orgs/${ws.organization.id}/rec-1.pdf`;
    const buf13Mb = Buffer.alloc(13 * mb, 0x41);
    const buf3Mb = Buffer.alloc(3 * mb, 0x42);
    await storage.put(att1Key, buf13Mb);
    await storage.put(att2Key, buf13Mb);
    await storage.put(recKey, buf3Mb);

    await handle.db.insert(schema.invoiceAttachments).values([
      {
        organizationId: ws.organization.id,
        invoiceId: invUk.id,
        storageKey: att1Key,
        fileName: 'brief-part-a.pdf',
        contentType: 'application/pdf',
        sizeBytes: buf13Mb.byteLength,
        sha256: 'a'.repeat(64),
        createdAt: new Date('2026-05-10T10:00:00.000Z'),
      },
      {
        organizationId: ws.organization.id,
        invoiceId: invUk.id,
        storageKey: att2Key,
        fileName: 'brief-part-b.pdf',
        contentType: 'application/pdf',
        sizeBytes: buf13Mb.byteLength,
        sha256: 'b'.repeat(64),
        createdAt: new Date('2026-05-10T10:01:00.000Z'),
      },
    ]);

    await handle.db.insert(schema.expenses).values({
      organizationId: ws.organization.id,
      expenseDate: '2026-08-15', // UK Q2 (Jul 6 - Oct 5)
      vendor: 'London Rail',
      category: 'Travel & Meals',
      currencyCode: 'GBP',
      amountMu: 5_000,
      taxMu: 0,
      receiptStorageKey: recKey,
      receiptFileName: 'rail.pdf',
      receiptContentType: 'application/pdf',
      receiptSizeBytes: buf3Mb.byteLength,
    });

    const ukSummary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
      taxYear: 2026,
      regime: 'uk',
    });
    expect(ukSummary.exportVolume.exceedsLimits).toBe(true);
    expect(ukSummary.exportVolume.invoicePdfCount).toBe(1);
    expect(ukSummary.exportVolume.attachmentBytes).toBe(29 * mb);
    expect(ukSummary.exportVolume.quarters[0]).toMatchObject({
      quarter: 'Q1',
      startDate: '2026-04-06',
      endDate: '2026-07-05',
      invoiceCount: 1,
      attachmentBytes: 26 * mb,
    });
    expect(ukSummary.exportVolume.quarters[1]).toMatchObject({
      quarter: 'Q2',
      startDate: '2026-07-06',
      endDate: '2026-10-05',
      invoiceCount: 0,
      attachmentBytes: 3 * mb,
    });
    expect(ukSummary.exportVolume.suggestedParts).toHaveLength(2);
    expect(MAX_EXPORT_ATTACHMENTS_BYTES).toBe(25 * 1024 * 1024);

    // Invalid part query validation -> 400
    for (const badPart of ['0', '-1', 'abc', '3']) {
      const badRes = await PACK_GET(
        new Request(
          `http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=uk&part=${badPart}`
        )
      );
      expect(badRes.status).toBe(400);
    }

    // Download Part 1 & Part 2 and verify disjointness + filenames + README
    const p1Res = await PACK_GET(
      new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=uk&part=1')
    );
    expect(p1Res.status).toBe(200);
    expect(p1Res.headers.get('content-disposition')).toContain('-part-1.zip');
    expect(p1Res.headers.get('x-export-part')).toBe('1');
    expect(p1Res.headers.get('x-export-total-parts')).toBe('2');
    const p1Entries = parseStoreZipEntries(Buffer.from(await p1Res.arrayBuffer()));
    const p1Names = p1Entries.map((e) => e.name);
    expect(p1Names).toContain('invoices/Invoice_INV-UK-1.pdf');
    expect(p1Names).toContain('attachments/INV-UK-1/brief-part-a.pdf');
    expect(p1Names).not.toContain('attachments/INV-UK-1/brief-part-b.pdf');
    const p1Readme = p1Entries.find((e) => e.name === 'README_EXPORT_SUMMARY.txt')?.data.toString('utf8');
    expect(p1Readme).toContain('Part 1 of 2');

    const p2Res = await PACK_GET(
      new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=uk&part=2')
    );
    expect(p2Res.status).toBe(200);
    expect(p2Res.headers.get('content-disposition')).toContain('-part-2.zip');
    const p2Entries = parseStoreZipEntries(Buffer.from(await p2Res.arrayBuffer()));
    const p2Names = p2Entries.map((e) => e.name);
    expect(p2Names).not.toContain('invoices/Invoice_INV-UK-1.pdf');
    expect(p2Names).not.toContain('attachments/INV-UK-1/brief-part-a.pdf');
    expect(p2Names).toContain('attachments/INV-UK-1/brief-part-b.pdf');
    expect(p2Names.some((n) => n.startsWith('receipts/2026-08-15-London-Rail-'))).toBe(true);
    const p2Readme = p2Entries.find((e) => e.name === 'README_EXPORT_SUMMARY.txt')?.data.toString('utf8');
    expect(p2Readme).toContain('Part 2 of 2');
  });

  it('PR #71 review fixes: preserves isChangeOrder on PUT invoice, ordinary-expense currency & JPY 1099 guard in taxSummary, omits defaultPaymentInstructions on public invoice, and preserves it in backup/migration', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'pr71-fixes@test.local', plan: 'pro' });
    mockOrgSession(handle, ws, 'pro');

    // (a) Change Order PUT /api/v1/invoices/[id] preserves issuerSnapshot.isChangeOrder: true
    const [quoteRow] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'QUO-100',
        publicToken: 'tok_quo_100_pr71',
        status: 'Sent',
        issueDate: '2026-06-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Build Client', address: '1 Main St' },
        issuerSnapshot: {
          name: 'Builder Co',
          ownerName: 'Alex',
          email: ws.user.email,
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        subtotalMu: 100_000,
        grandTotalMu: 100_000,
        balanceDueMu: 100_000,
      })
      .returning();

    const [coInv] = await handle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        convertedFromId: quoteRow.id,
        invoiceNumber: 'CO-101',
        publicToken: 'tok_co_101_pr71',
        status: 'Draft',
        issueDate: '2026-06-10',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Build Client', address: '1 Main St' },
        issuerSnapshot: {
          name: 'Builder Co',
          ownerName: 'Alex',
          email: ws.user.email,
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          isChangeOrder: true,
        },
        subtotalMu: 25_000,
        grandTotalMu: 25_000,
        balanceDueMu: 25_000,
      })
      .returning();

    const putInvRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${coInv.id}`, 'PUT', {
        invoiceNumber: 'CO-101',
        date: '2026-06-10',
        dueDate: '2026-06-25',
        paymentTerms: 'Net 15 Days',
        status: 'Draft',
        clientName: 'Build Client',
        clientAddress: '1 Main St',
        documentType: 'invoice',
        currencyCode: 'USD',
        currencySymbol: '$',
        lineItems: [
          {
            description: 'Extra Electrical Panel',
            quantity: 1,
            unitType: 'flat',
            unitPrice: 300,
            discount: 0,
            taxable: false,
          },
        ],
        invoiceDiscountType: 'flat',
        invoiceDiscountValue: 0,
        taxRate: 0,
        shippingFee: 0,
        amountPaid: 0,
        notes: 'Updated scope in Builder',
        paymentInstructions: '',
        terms: '',
      }),
      { params: Promise.resolve({ id: coInv.id }) }
    );
    expect(putInvRes.status).toBe(200);

    const [reloadedCo] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, coInv.id));
    expect(reloadedCo.issuerSnapshot?.isChangeOrder).toBe(true);
    expect(reloadedCo.grandTotalMu).toBe(30_000);

    const progressSummary = computeProgressDrawSummary(quoteRow, [reloadedCo]);
    expect(progressSummary.billedTotalMu).toBe(0);
    expect(progressSummary.fullyConverted).toBe(false);
    expect(progressSummary.draws).toHaveLength(0);

    // (b) Ordinary expense in EUR with 0 invoices/payments + (c) JPY 2100 contractor payment
    await handle.db.insert(schema.expenses).values([
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-05-05',
        vendor: 'Berlin Coworking',
        category: 'Office & Equipment',
        currencyCode: 'EUR',
        amountMu: 15_000, // EUR 150.00
        taxMu: 0,
        isContractorPayment: false,
        deductibility: 'yes',
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-05-06',
        vendor: 'Tokyo Designer',
        category: 'Contractors & Freelancers',
        currencyCode: 'JPY',
        amountMu: 2100, // JPY 2,100 (0-decimal currency, NOT USD >= $2,000!)
        taxMu: 0,
        isContractorPayment: true,
        deductibility: 'yes',
      },
    ]);

    const taxSummary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });

    expect(taxSummary.byCurrency.EUR).toBeDefined();
    expect(taxSummary.byCurrency.EUR.expenseSummary).toMatchObject({
      count: 1,
      total: 150,
      deductibleTotal: 150,
      contractorCount: 0,
    });
    const eurMarkup = renderToStaticMarkup(
      React.createElement(TaxSummaryDocument, {
        profile: taxSummary.businessProfileSummary,
        period: taxSummary.period,
        filingProfile: 'us',
        byCurrency: taxSummary.byCurrency,
        readinessChecks: taxSummary.readinessChecks,
        craGstCliff: taxSummary.craGstCliff,
        generatedAtIso: '2026-12-20T00:00:00.000Z',
      })
    );
    expect(eurMarkup).toContain('Currency Ledger: EUR');
    expect(eurMarkup).toContain('Logged &amp; Deductible Expenses (EUR)');

    expect(taxSummary.byCurrency.JPY).toBeDefined();
    expect(taxSummary.byCurrency.JPY.vendorOutbound1099Count).toBe(0);
    expect(taxSummary.byCurrency.JPY.vendorOutboundSummaries).toEqual([
      {
        vendorKey: 'tokyo designer',
        vendorName: 'Tokyo Designer',
        paymentCount: 1,
        totalPaidMu: 2100,
        totalPaid: 2100,
        meets1099Threshold: false,
      },
    ]);

    // (d) Public single-invoice bundle omits defaultPaymentInstructions (CWE-200)
    await handle.db
      .update(schema.businessProfiles)
      .set({ defaultPaymentInstructions: 'SECRET ZELLE: owner@private.test' })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    await handle.db.insert(schema.invoices).values({
      organizationId: ws.organization.id,
      invoiceNumber: 'INV-PUB-71',
      publicToken: 'tok_pub_71_secret_check',
      status: 'Sent',
      sentAt: new Date('2026-06-01T12:00:00.000Z'),
      issueDate: '2026-06-01',
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'Public Client', address: '' },
      grandTotalMu: 10_000,
      balanceDueMu: 10_000,
    });

    const pubBundle = await loadPublicInvoiceByToken('tok_pub_71_secret_check');
    expect(pubBundle).not.toBeNull();
    expect('defaultPaymentInstructions' in pubBundle!.profile).toBe(false);
    expect(pubBundle!.profile.defaultPaymentInstructions).toBeUndefined();

    // (e) Backup sanitization + runMigrationImport preserve defaultPaymentInstructions
    const backupCheck = sanitizeBackupPayload({
      version: '1.0',
      exportedAt: '2026-06-01T00:00:00.000Z',
      businessProfile: {
        name: 'Migrated Studio',
        defaultPaymentInstructions: 'Interac:\u0000 pay@studio.test\r\nACH: 1234',
      },
      clients: [],
      items: [],
      invoices: [],
    });
    expect(backupCheck.sanitized.businessProfile?.defaultPaymentInstructions).toBe(
      'Interac: pay@studio.test\nACH: 1234'
    );

    const freshWs = await seedWorkspace(handle.db, { email: 'mig-guidance@test.local', plan: 'pro' });
    const parsedImport = MigrationImportSchema.parse({
      source: 'json_backup',
      chunkIndex: 0,
      businessProfile: backupCheck.sanitized.businessProfile,
      clients: [],
      items: [],
      invoices: [],
    });
    const migRes = await runMigrationImport(freshWs, parsedImport);
    expect(migRes.imported.profile).toBe(true);
    const [migratedProfile] = await handle.db
      .select()
      .from(schema.businessProfiles)
      .where(eq(schema.businessProfiles.organizationId, freshWs.organization.id));
    expect(migratedProfile.defaultPaymentInstructions).toBe(
      'Interac: pay@studio.test\nACH: 1234'
    );
  });
});
