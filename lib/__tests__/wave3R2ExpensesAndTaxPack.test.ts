import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as PACK_GET } from '../../app/api/v1/exports/pack/route';
import {
  GET as EXPENSES_GET,
  POST as EXPENSES_POST,
} from '../../app/api/v1/expenses/route';
import {
  DELETE as EXPENSE_DELETE,
  PATCH as EXPENSE_PATCH,
} from '../../app/api/v1/expenses/[id]/route';
import {
  DELETE as RECEIPT_DELETE,
  GET as RECEIPT_GET,
  POST as RECEIPT_POST,
} from '../../app/api/v1/expenses/[id]/receipt/route';
import { POST as REBILL_POST } from '../../app/api/v1/expenses/rebill/route';
import { GET as TAX_SUMMARY_GET } from '../../app/api/v1/reports/tax-summary/route';
import { metadata as expensesMetadata } from '../../app/expenses/page';
import robots from '../../app/robots';
import { getEntitlements } from '../entitlements';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { LocalDevObjectStorage, setObjectStorageForTests } from '../server/storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';
import fs from 'node:fs';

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

function uploadReq(url: string, file: File): Request {
  const form = new FormData();
  form.append('file', file);
  return new Request(url, {
    method: 'POST',
    headers: { origin: 'http://localhost:3000' },
    body: form,
  });
}

function mockOrgSession(
  handle: TestDbHandle,
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  plan: 'free' | 'pro' | 'business'
) {
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
    user: ws.user,
    organization: { ...ws.organization, plan },
    role: 'owner',
    effectivePlan: plan,
    scoped: withOrgScope(ws.organization.id, handle.db),
  } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);
}

describe('Wave 3 Release 2 — Simple Expense & Receipt Log + Tax Prep ZIP Pack', () => {
  let handle: TestDbHandle;
  let storageDir: string;

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    handle = await createTestDb();
    storageDir = await mkdtemp(path.join(os.tmpdir(), 'eb-exp-test-'));
    setObjectStorageForTests(new LocalDevObjectStorage(storageDir));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setObjectStorageForTests(null);
    await handle.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  it('gates expenses entitlement to Pro/Business and returns 403 on Free', async () => {
    expect(getEntitlements('guest').expenses).toBe(false);
    expect(getEntitlements('free').expenses).toBe(false);
    expect(getEntitlements('pro').expenses).toBe(true);
    expect(getEntitlements('business').expenses).toBe(true);

    const freeWs = await seedWorkspace(handle.db, { email: 'free-exp@example.com', plan: 'free' });
    mockOrgSession(handle, freeWs, 'free');

    const res = await EXPENSES_GET(jsonReq('http://localhost:3000/api/v1/expenses', 'GET'));
    expect(res.status).toBe(403);
  });

  it('supports expense CRUD, cross-org isolation, receipt validation/streaming/delete, rebill rules, tax summary, and ZIP bundling', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'pro-exp@example.com', plan: 'pro' });
    const otherWs = await seedWorkspace(handle.db, { email: 'other-exp@example.com', plan: 'pro' });

    const [clientA] = await handle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Client A', email: 'a@example.com' })
      .returning();
    const [clientB] = await handle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Client B', email: 'b@example.com' })
      .returning();

    mockOrgSession(handle, ws, 'pro');

    // Create 2 billable USD expenses for Client A, 1 non-billable, 1 billable CAD
    const c1 = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-06-10',
        vendor: 'Figma',
        category: 'Software & Subscriptions',
        currencyCode: 'USD',
        amount: 45,
        tax: 0,
        isBillable: true,
        clientId: clientA.id,
      })
    );
    expect(c1.status).toBe(201);
    const exp1 = ((await c1.json()) as { expense: { id: string } }).expense;

    const c2 = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-06-12',
        vendor: 'Stock Photos',
        category: 'Materials & Supplies',
        currencyCode: 'USD',
        amount: 55.5,
        tax: 5,
        isBillable: true,
        clientId: clientA.id,
      })
    );
    expect(c2.status).toBe(201);
    const exp2 = ((await c2.json()) as { expense: { id: string } }).expense;

    const cNonBill = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-06-14',
        vendor: 'Coffee Shop',
        category: 'Travel & Meals',
        currencyCode: 'USD',
        amount: 12,
        tax: 0,
        isBillable: false,
      })
    );
    const expNonBill = ((await cNonBill.json()) as { expense: { id: string } }).expense;

    const cClientB = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-06-15',
        vendor: 'Domain Host',
        category: 'Utilities & Internet',
        currencyCode: 'CAD',
        amount: 20,
        tax: 0,
        isBillable: true,
        clientId: clientB.id,
      })
    );
    const expClientB = ((await cClientB.json()) as { expense: { id: string } }).expense;

    // PATCH update vendor
    const patchRes = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${exp1.id}`, 'PATCH', {
        vendor: 'Figma Pro',
      }),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { expense: { vendor: string } }).expense.vendor).toBe('Figma Pro');

    // Org isolation: other org cannot DELETE exp1
    mockOrgSession(handle, otherWs, 'pro');
    const crossDel = await EXPENSE_DELETE(
      jsonReq(`http://localhost:3000/api/v1/expenses/${exp1.id}`, 'DELETE'),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(crossDel.status).toBe(404);
    mockOrgSession(handle, ws, 'pro');

    // Receipt upload: reject HTML/SVG/EXE -> 400
    const badHtml = await RECEIPT_POST(
      uploadReq(
        `http://localhost:3000/api/v1/expenses/${exp1.id}/receipt`,
        new File([Buffer.from('<html><script>alert(1)</script></html>')], 'evil.html', { type: 'text/html' })
      ),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(badHtml.status).toBe(400);

    // Receipt upload: reject > 5MB -> 413
    const huge = Buffer.alloc(5 * 1024 * 1024 + 10, 0x20);
    const tooBig = await RECEIPT_POST(
      uploadReq(
        `http://localhost:3000/api/v1/expenses/${exp1.id}/receipt`,
        new File([huge], 'huge.pdf', { type: 'application/pdf' })
      ),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(tooBig.status).toBe(413);

    // Receipt upload: accept valid PNG
    const validPng = await sharp({
      create: { width: 12, height: 12, channels: 4, background: { r: 17, g: 42, b: 31, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const okPng = await RECEIPT_POST(
      uploadReq(
        `http://localhost:3000/api/v1/expenses/${exp1.id}/receipt`,
        new File([new Uint8Array(validPng)], 'figma-receipt.png', { type: 'image/png' })
      ),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(okPng.status).toBe(200);

    // Stream GET receipt has nosniff
    const getRec = await RECEIPT_GET(
      jsonReq(`http://localhost:3000/api/v1/expenses/${exp1.id}/receipt`, 'GET'),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(getRec.status).toBe(200);
    expect(getRec.headers.get('x-content-type-options')).toBe('nosniff');

    // Rebill validation errors: non-billable -> 400, mixed client/currency -> 400
    const nonBillRebill = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', { expenseIds: [expNonBill.id] })
    );
    expect(nonBillRebill.status).toBe(400);

    const mixedRebill = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', { expenseIds: [exp1.id, expClientB.id] })
    );
    expect(mixedRebill.status).toBe(400);

    // Valid 1-click rebill creates Draft invoice with exact minor-unit sum ($45 + $55.50 = $100.50 = 10050 mu)
    const rebillOk = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', { expenseIds: [exp1.id, exp2.id] })
    );
    expect(rebillOk.status).toBe(201);
    const rebillJson = (await rebillOk.json()) as { invoiceId: string; invoiceNumber: string };

    const [createdInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, rebillJson.invoiceId));
    expect(createdInv.status).toBe('Draft');
    expect(createdInv.grandTotalMu).toBe(10050);

    // Second rebill attempt -> 409 conflict
    const rebillDup = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', { expenseIds: [exp1.id] })
    );
    expect(rebillDup.status).toBe(409);

    // Tax summary includes expensesByCurrency
    const taxRes = await TAX_SUMMARY_GET(
      jsonReq('http://localhost:3000/api/v1/reports/tax-summary?taxYear=2026&regime=calendar', 'GET')
    );
    expect(taxRes.status).toBe(200);
    const taxJson = (await taxRes.json()) as {
      expensesByCurrency: Record<string, { total: number; receiptCount: number }>;
    };
    expect(taxJson.expensesByCurrency.USD.total).toBeCloseTo(112.5, 2);
    expect(taxJson.expensesByCurrency.USD.receiptCount).toBe(1);
    expect(taxJson.expensesByCurrency.CAD.total).toBe(20);

    // CPA ZIP Pack contains expenses.csv, expenses-by-category.csv, and receipts/...
    const packRes = await PACK_GET(
      jsonReq('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=calendar', 'GET')
    );
    expect(packRes.status).toBe(200);
    const zipText = Buffer.from(await packRes.arrayBuffer()).toString('latin1');
    expect(zipText).toContain('expenses.csv');
    expect(zipText).toContain('expenses-by-category.csv');
    expect(zipText).toContain('receipts/2026-06-10-Figma-Pro-');

    // DELETE receipt clears receipt metadata
    const delRec = await RECEIPT_DELETE(
      jsonReq(`http://localhost:3000/api/v1/expenses/${exp1.id}/receipt`, 'DELETE'),
      { params: Promise.resolve({ id: exp1.id }) }
    );
    expect(delRec.status).toBe(200);
    const [expAfter] = await handle.db.select().from(schema.expenses).where(eq(schema.expenses.id, exp1.id));
    expect(expAfter.receiptStorageKey).toBeNull();
  });

  it('enforces /expenses robots disallow, More-only VoltAppNav placement, and noindex page metadata', () => {
    const robotsCfg = robots();
    const rules = Array.isArray(robotsCfg.rules) ? robotsCfg.rules : [robotsCfg.rules];
    expect(rules[0].disallow).toContain('/expenses');

    expect(expensesMetadata.robots).toMatchObject({ index: false, follow: false });

    const navSrc = fs.readFileSync(path.resolve(__dirname, '../../components/VoltAppNav.tsx'), 'utf8');
    const primaryBlock = navSrc.slice(navSrc.indexOf('const PRIMARY_LINKS'), navSrc.indexOf('const MORE_KEYS'));
    expect(primaryBlock).not.toContain('/expenses');
    expect(navSrc).toContain("{ key: 'expenses', href: '/expenses', label: 'Expenses', icon: Wallet }");

    const pageSrc = fs.readFileSync(path.resolve(__dirname, '../../app/expenses/page.tsx'), 'utf8');
    expect(pageSrc).toContain('id="main-content"');
  });
});
