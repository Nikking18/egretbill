import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import { POST as CONVERT_POST } from '../../app/api/v1/invoices/[id]/convert/route';
import { POST as WAIVE_LATE_FEE_POST } from '../../app/api/v1/invoices/[id]/late-fee/waive/route';
import { POST as PAYMENT_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import {
  GET as RECURRING_GET,
  POST as RECURRING_POST,
} from '../../app/api/v1/recurring/route';
import {
  GET as TIME_GET,
  POST as TIME_POST,
} from '../../app/api/v1/time/route';
import { PATCH as TIME_PATCH } from '../../app/api/v1/time/[id]/route';
import { POST as EXPENSES_POST } from '../../app/api/v1/expenses/route';
import { PATCH as EXPENSE_PATCH } from '../../app/api/v1/expenses/[id]/route';
import {
  GET as RECEIPT_GET,
  POST as RECEIPT_POST,
} from '../../app/api/v1/expenses/[id]/receipt/route';
import { POST as REBILL_POST } from '../../app/api/v1/expenses/rebill/route';
import { runArAutomation } from '../server/arAutomation';
import { buildAttachmentDownloadHeaders } from '../server/attachments';
import * as schema from '../server/db/schema';
import { mergeDualApprovalMetadata } from '../server/dualApproval';
import { setResendClientForTests } from '../server/email';
import { applyLateFeeToInvoice, waiveLateFeeOnInvoice } from '../server/lateFees';
import { computeNetPayableMu } from '../server/payments';
import {
  computeProgressDrawLineItems,
  computeProgressDrawSummary,
} from '../server/progressDraws';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { LocalDevObjectStorage, setObjectStorageForTests } from '../server/storage';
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

function uploadReq(url: string, file: File): Request {
  const form = new FormData();
  form.append('file', file);
  return new Request(url, {
    method: 'POST',
    headers: { origin: 'http://localhost:3000' },
    body: form,
  });
}

describe('QA Sweep M2 Fixes (Migrations, Late Fees, Draws, Recurring, Time, Expenses)', () => {
  let handle: TestDbHandle | null = null;
  let storageDir: string | null = null;
  const origEnv = { ...process.env };

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    handle = await createTestDb();
    storageDir = await mkdtemp(path.join(os.tmpdir(), 'eb-m2-test-'));
    setObjectStorageForTests(new LocalDevObjectStorage(storageDir));
    process.env.RESEND_API_KEY = 're_test_m2_key';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    setObjectStorageForTests(null);
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (storageDir) {
      await rm(storageDir, { recursive: true, force: true });
      storageDir = null;
    }
  });

  it('0013 migration + rollback: enforces time_entries_running_uidx and cleans up cleanly on down migration', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'mig@test.local', plan: 'pro' });

    // Partial unique index allows multiple stopped timers, rejects 2 concurrent running timers for same org+user
    await db.insert(schema.timeEntries).values({
      organizationId: ws.organization.id,
      createdByUserId: ws.user.id,
      entryDate: '2026-12-01',
      startedAt: new Date('2026-12-01T10:00:00.000Z'),
      endedAt: null,
      durationMinutes: 0,
    });

    await expect(
      db.insert(schema.timeEntries).values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        entryDate: '2026-12-01',
        startedAt: new Date('2026-12-01T10:05:00.000Z'),
        endedAt: null,
        durationMinutes: 0,
      })
    ).rejects.toThrow();

    // Multiple stopped timers for same user are permitted
    await expect(
      db.insert(schema.timeEntries).values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          entryDate: '2026-12-01',
          startedAt: new Date('2026-12-01T08:00:00.000Z'),
          endedAt: new Date('2026-12-01T09:00:00.000Z'),
          durationMinutes: 60,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          entryDate: '2026-12-01',
          startedAt: new Date('2026-12-01T09:00:00.000Z'),
          endedAt: new Date('2026-12-01T09:30:00.000Z'),
          durationMinutes: 30,
        },
      ])
    ).resolves.toBeDefined();

    // Execute down migration cleanly
    const downSql = await readFile(
      path.resolve(process.cwd(), 'drizzle/rollback/0013_qa_sweep_hardening.down.sql'),
      'utf8'
    );
    await handle!.client.exec(downSql);

    // Seed duplicate pre-existing open running timers and verify 0013 dedupe + index succeeds cleanly
    const [olderDup, newerDup] = await db
      .insert(schema.timeEntries)
      .values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          entryDate: '2026-12-02',
          startedAt: new Date('2026-12-02T08:00:00.000Z'),
          endedAt: null,
          durationMinutes: 0,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          entryDate: '2026-12-02',
          startedAt: new Date('2026-12-02T09:00:00.000Z'),
          endedAt: null,
          durationMinutes: 0,
        },
      ])
      .returning();

    const upSql = await readFile(
      path.resolve(process.cwd(), 'drizzle/0013_qa_sweep_hardening.sql'),
      'utf8'
    );
    for (const stmt of upSql.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed) await handle!.client.exec(trimmed);
    }

    const [olderAfter] = await db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.id, olderDup.id));
    const [newerAfter] = await db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.id, newerDup.id));
    expect(olderAfter.endedAt).not.toBeNull();
    expect(olderAfter.durationMinutes).toBeGreaterThanOrEqual(1);
    expect(newerAfter.endedAt).toBeNull();
  });

  it('V07-05: maintains exact withholding tax balance across late fee apply -> partial payment -> waive, and guards missing line item', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'wh-lf@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    expect(computeNetPayableMu(10_000, 1000)).toBe(9_000);
    expect(computeNetPayableMu(12_500, 1000, 2_500)).toBe(11_500);

    const [inv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-WH-001',
        publicToken: 'tok_wh_lf_123456',
        status: 'Sent',
        issueDate: '2026-11-01',
        dueDate: '2026-11-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Client WH', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          lateFeeRule: {
            enabled: true,
            mode: 'flat',
            value: 2500,
            graceDays: 7,
            label: 'Late fee',
            currencyCode: 'USD',
          },
        },
        subtotalMu: 10_000,
        taxableSubtotalMu: 10_000,
        grandTotalMu: 10_000,
        withholdingRateBps: 1000, // 10%
        amountPaidMu: 0,
        balanceDueMu: 9_000, // $90.00 net payable
        sentAt: new Date('2026-11-01T10:00:00.000Z'),
      })
      .returning();

    // Apply $25 late fee -> grandTotal $125, balanceDue $115
    const applied = await applyLateFeeToInvoice(
      db,
      ws.organization.id,
      inv.id,
      new Date('2026-12-01T12:00:00.000Z')
    );
    expect(applied.applied).toBe(true);
    const [afterApply] = await db.select().from(schema.invoices).where(eq(schema.invoices.id, inv.id));
    expect(afterApply.grandTotalMu).toBe(12_500);
    expect(afterApply.balanceDueMu).toBe(11_500);

    // Partial payment $10 -> balanceDue $105 exact
    const payRes = await PAYMENT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/payments`, 'POST', {
        amount: 10,
        method: 'bank_transfer',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(payRes.status).toBe(201);
    const [afterPay] = await db.select().from(schema.invoices).where(eq(schema.invoices.id, inv.id));
    expect(afterPay.balanceDueMu).toBe(10_500);

    // Waive $25 late fee -> grandTotal $100, balanceDue $80.00 exact!
    const waiveRes = await WAIVE_LATE_FEE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/late-fee/waive`, 'POST'),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(waiveRes.status).toBe(200);
    const waiveJson = (await waiveRes.json()) as {
      grandTotalMu: number;
      balanceDueMu: number;
    };
    expect(waiveJson.grandTotalMu).toBe(10_000);
    expect(waiveJson.balanceDueMu).toBe(8_000);

    // Missing line item guard: if lateFeeLineItemId was already deleted, waive returns not_applied (409) without deducting feeMu again
    const [inv2] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-WH-002',
        publicToken: 'tok_wh_lf_654321',
        status: 'Overdue',
        issueDate: '2026-11-01',
        dueDate: '2026-11-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Client WH2', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          lateFeeRule: {
            enabled: true,
            mode: 'flat',
            value: 2500,
            graceDays: 7,
            label: 'Late fee',
            currencyCode: 'USD',
          },
        },
        subtotalMu: 10_000,
        taxableSubtotalMu: 10_000,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        sentAt: new Date('2026-11-01T10:00:00.000Z'),
      })
      .returning();

    const ap2 = await applyLateFeeToInvoice(
      db,
      ws.organization.id,
      inv2.id,
      new Date('2026-12-01T12:00:00.000Z')
    );
    expect(ap2.applied).toBe(true);
    if (ap2.applied) {
      await db.delete(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.id, ap2.lineItemId));
      await db
        .update(schema.invoices)
        .set({ subtotalMu: 10_000, grandTotalMu: 10_000, balanceDueMu: 10_000 })
        .where(eq(schema.invoices.id, inv2.id));
    }
    const waiveMissing = await waiveLateFeeOnInvoice(db, ws.organization.id, inv2.id, ws.user.id);
    expect(waiveMissing).toEqual({ waived: false, reason: 'not_applied' });
    const [inv2After] = await db.select().from(schema.invoices).where(eq(schema.invoices.id, inv2.id));
    expect(inv2After.grandTotalMu).toBe(10_000);
    expect(inv2After.issuerSnapshot?.lateFeeAppliedAt).toBeUndefined();
  });

  it('V08-01, V08-03, V08-06: Change Orders do not block Progress Draws/Convert, tax-inclusive draws avoid spurious non-taxable line, and voided change orders return 409', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'draws-co@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    // V08-03: tax-inclusive quote ($1,100 gross, 10% inclusive tax -> subtotalMu 110000, taxableSubtotalMu 100000, taxTotalMu 10000)
    const incQuote = {
      id: 'q-inc-1',
      invoiceNumber: 'Q-INC-001',
      projectTitle: 'Inclusive Quote',
      currencyCode: 'USD',
      currencySymbol: '$',
      subtotalMu: 110_000,
      discountTotalMu: 0,
      taxableSubtotalMu: 100_000,
      taxTotalMu: 10_000,
      shippingFeeMu: 0,
      grandTotalMu: 110_000,
      taxRateBps: 1000,
      taxRatePpm: 100_000,
      taxMode: 'inclusive' as const,
      withholdingRateBps: 0,
      issuerSnapshot: {
        name: 'Studio',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        documentType: 'quote' as const,
      },
    };

    const draw1 = computeProgressDrawLineItems({
      sourceQuote: incQuote,
      priorDraws: [],
      requestedPercentBps: 5000,
      drawIndex: 1,
    });
    expect(draw1.lineItems).toHaveLength(1);
    expect(draw1.lineItems[0].taxable).toBe(true);
    expect(draw1.lineItems[0].unitPrice).toBe(550);
    expect(draw1.taxableSubtotalMu).toBe(50_000);
    expect(draw1.taxTotalMu).toBe(5_000);
    expect(draw1.grandTotalMu).toBe(55_000);

    const draw2 = computeProgressDrawLineItems({
      sourceQuote: incQuote,
      priorDraws: [
        {
          percentBps: 5000,
          subtotalMu: draw1.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: draw1.taxableSubtotalMu,
          shippingFeeMu: 0,
        },
      ],
      requestedPercentBps: 5000,
      drawIndex: 2,
    });
    expect(draw2.lineItems).toHaveLength(1);
    expect(draw2.taxableSubtotalMu).toBe(50_000);
    expect(draw2.taxTotalMu).toBe(5_000);
    expect(draw2.grandTotalMu).toBe(55_000);

    // V08-01: Quote with change order invoice (isChangeOrder: true) is NOT treated as fullyConverted
    const summaryWithCo = computeProgressDrawSummary(incQuote, [
      {
        id: 'co-1',
        invoiceNumber: 'INV-CO-1',
        status: 'Draft',
        issueDate: '2026-12-01',
        voidedAt: null,
        subtotalMu: 20_000,
        discountTotalMu: 0,
        taxableSubtotalMu: 20_000,
        shippingFeeMu: 0,
        grandTotalMu: 20_000,
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          isChangeOrder: true,
        },
      },
    ]);
    expect(summaryWithCo.fullyConverted).toBe(false);
    expect(summaryWithCo.remainingPercentBps).toBe(10_000);

    // Real DB check: /convert succeeds even when a change-order invoice is linked via convertedFromId
    const [quoteRow] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'Q-CO-TEST',
        publicToken: 'tok_q_co_test_1234',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Build Co', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
        subtotalMu: 50_000,
        taxableSubtotalMu: 50_000,
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      })
      .returning();

    await db.insert(schema.invoices).values({
      organizationId: ws.organization.id,
      createdByUserId: ws.user.id,
      invoiceNumber: 'INV-CO-LINKED',
      publicToken: 'tok_co_linked_1234',
      status: 'Draft',
      issueDate: '2026-12-02',
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'Build Co', address: '' },
      issuerSnapshot: {
        name: 'Studio',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        documentType: 'invoice',
        isChangeOrder: true,
      },
      convertedFromId: quoteRow.id,
      subtotalMu: 10_000,
      taxableSubtotalMu: 10_000,
      grandTotalMu: 10_000,
      balanceDueMu: 10_000,
    });

    const convRes = await CONVERT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${quoteRow.id}/convert`, 'POST', {}),
      { params: Promise.resolve({ id: quoteRow.id }) }
    );
    expect(convRes.status).toBe(201);

    // V08-06: Change order on voided invoice returns 409 already_voided
    const [voidedInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-VOID-CO',
        publicToken: 'tok_void_co_123456',
        status: 'Cancelled',
        voidedAt: new Date(),
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Void Client', address: '' },
        grandTotalMu: 10_000,
        balanceDueMu: 0,
      })
      .returning();

    const voidCoRes = await CHANGE_ORDER_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${voidedInv.id}/change-order`, 'POST', {
        scopeText: 'Add extra work 2 hours @ $100/hr',
      }),
      { params: Promise.resolve({ id: voidedInv.id }) }
    );
    expect(voidCoRes.status).toBe(409);
    expect(((await voidCoRes.json()) as { error: string }).error).toBe('already_voided');
  });

  it('V07-04, V08-02, V08-05, V14-02: Recurring strips late fees, preserves anchorDay, alerts owner on failures, and enforces Dual Approval on autoSend', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'rec-owner@test.local', plan: 'business' });
    await db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ws,
      user: { ...ws.user, emailVerified: true },
    });

    // V08-02: anchorDay 31 preserved across 2024-01-31 -> 2024-02-29 -> 2024-03-31
    const [srcAnchor] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-ANCHOR-SRC',
        publicToken: 'tok_anchor_src_123',
        status: 'Sent',
        issueDate: '2024-01-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Anchor Client', email: 'ap@anchor.test', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
        subtotalMu: 50_000,
        taxableSubtotalMu: 50_000,
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      })
      .returning();

    const schedCreate = await RECURRING_POST(
      jsonReq('http://localhost:3000/api/v1/recurring', 'POST', {
        sourceInvoiceId: srcAnchor.id,
        frequency: 'monthly',
        nextRunDate: '2024-01-31',
        autoSend: false,
      })
    );
    expect(schedCreate.status).toBe(201);
    const createdSched = ((await schedCreate.json()) as {
      schedule: { id: string; anchorDay: number };
    }).schedule;
    expect(createdSched.anchorDay).toBe(31);

    // Run 1 on 2024-01-31 -> nextRunDate = 2024-02-29
    await runArAutomation(new Date('2024-01-31T12:00:00.000Z'));
    const [afterJan] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, createdSched.id));
    expect(afterJan.nextRunDate).toBe('2024-02-29');
    expect(afterJan.lastRunStatus).toBe('ok');

    // Run 2 on 2024-02-29 -> nextRunDate = 2024-03-31 (not 2024-03-29!)
    await runArAutomation(new Date('2024-02-29T12:00:00.000Z'));
    const [afterFeb] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, createdSched.id));
    expect(afterFeb.nextRunDate).toBe('2024-03-31');

    // Pause anchor schedule so it doesn't interfere with later runs
    await db
      .update(schema.recurringSchedules)
      .set({ active: false })
      .where(eq(schema.recurringSchedules.id, createdSched.id));

    // V07-04: Recurring clone strips late fee line item & lateFeeAppliedAt snapshot
    const [lfSrc] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-LF-REC',
        publicToken: 'tok_lf_rec_123456',
        status: 'Overdue',
        issueDate: '2026-10-01',
        dueDate: '2026-10-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'LF Client', email: 'lf@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          lateFeeRule: {
            enabled: true,
            mode: 'flat',
            value: 2500,
            graceDays: 7,
            label: 'Late fee',
            currencyCode: 'USD',
          },
        },
        subtotalMu: 50_000,
        taxableSubtotalMu: 0,
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
        sentAt: new Date('2026-10-01T10:00:00.000Z'),
      })
      .returning();

    await db.insert(schema.invoiceLineItems).values({
      organizationId: ws.organization.id,
      invoiceId: lfSrc.id,
      position: 0,
      description: 'Monthly Retainer',
      quantityMilli: 1000,
      unitType: 'flat',
      unitPriceMu: 50_000,
      discountMu: 0,
      taxable: false,
    });

    await applyLateFeeToInvoice(db, ws.organization.id, lfSrc.id, new Date('2026-10-30T12:00:00.000Z'));

    const [lfSched] = await db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: ws.organization.id,
        sourceInvoiceId: lfSrc.id,
        frequency: 'monthly',
        nextRunDate: '2026-11-01',
        anchorDay: 1,
        autoSend: false,
        active: true,
      })
      .returning();

    const lfRun = await runArAutomation(new Date('2026-11-01T12:00:00.000Z'));
    expect(lfRun.recurring.generated).toBe(1);

    const allInvs = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, ws.organization.id));
    const clonedLfInv = allInvs.find(
      (i) => i.issueDate === '2026-11-01' && i.id !== lfSrc.id
    )!;
    expect(clonedLfInv.grandTotalMu).toBe(50_000);
    expect(clonedLfInv.balanceDueMu).toBe(50_000);
    expect(clonedLfInv.issuerSnapshot?.lateFeeAppliedAt).toBeUndefined();
    expect(clonedLfInv.issuerSnapshot?.lateFeeLineItemId).toBeUndefined();
    expect(clonedLfInv.issuerSnapshot?.lateFeeAmountMu).toBeUndefined();
    expect(clonedLfInv.issuerSnapshot?.lateFeeRule?.enabled).toBe(true);

    const clonedLfLines = await db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, clonedLfInv.id));
    expect(clonedLfLines).toHaveLength(1);
    expect(clonedLfLines[0].description).toBe('Monthly Retainer');

    await db
      .update(schema.recurringSchedules)
      .set({ active: false })
      .where(eq(schema.recurringSchedules.id, lfSched.id));

    // V08-05: autoSend failure records lastRunStatus='failed', exposes in GET /api/v1/recurring, and alerts owner after retries
    setResendClientForTests({
      emails: {
        send: vi.fn(async () => ({ data: null, error: { message: 'Resend 503 down' } })),
      },
    } as never);

    const [failSrc] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-FAIL-SRC',
        publicToken: 'tok_fail_src_1234',
        status: 'Sent',
        issueDate: '2026-11-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Fail Client', email: 'fail@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
        subtotalMu: 20_000,
        taxableSubtotalMu: 0,
        grandTotalMu: 20_000,
        balanceDueMu: 20_000,
      })
      .returning();

    const [failSched] = await db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: ws.organization.id,
        sourceInvoiceId: failSrc.id,
        frequency: 'monthly',
        nextRunDate: '2026-12-01',
        anchorDay: 1,
        autoSend: true,
        active: true,
      })
      .returning();

    // Attempt 1 (fails) + Attempt 2 (fails) + Attempt 3 (fails -> owner alert created)
    await runArAutomation(new Date('2026-12-01T10:00:00.000Z'));
    const recGet = await RECURRING_GET(jsonReq('http://localhost:3000/api/v1/recurring', 'GET'));
    const recJson = (await recGet.json()) as {
      schedules: Array<{ id: string; lastRunStatus: string | null; lastRunError: string | null }>;
    };
    const failedDto = recJson.schedules.find((s) => s.id === failSched.id);
    expect(failedDto?.lastRunStatus).toBe('failed');
    expect(failedDto?.lastRunError).toContain('Resend 503 down');

    await runArAutomation(new Date('2026-12-01T11:00:00.000Z'));
    await runArAutomation(new Date('2026-12-01T12:00:00.000Z'));

    const alerts = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.eventType, 'recurring.failure_alert'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].recipient).toBe('rec-owner@test.local');

    // V14-02: Dual Approval holds high-value recurring autoSend invoice in Draft & suppresses notification
    const daMeta = mergeDualApprovalMetadata(ws.organization.metadata, {
      enabled: true,
      thresholdMu: 100_000, // $1,000
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await db
      .update(schema.organization)
      .set({ metadata: daMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const sendSpy = vi.fn(async () => ({ data: { id: 'ok_1' }, error: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);

    const [bigRecSrc] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-DA-REC-SRC',
        publicToken: 'tok_da_rec_src_12',
        status: 'Sent',
        issueDate: '2026-11-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Big Client', email: 'big@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
        subtotalMu: 150_000,
        taxableSubtotalMu: 0,
        grandTotalMu: 150_000,
        balanceDueMu: 150_000,
      })
      .returning();

    await db.insert(schema.recurringSchedules).values({
      organizationId: ws.organization.id,
      sourceInvoiceId: bigRecSrc.id,
      frequency: 'monthly',
      nextRunDate: '2026-12-05',
      anchorDay: 5,
      autoSend: true,
      active: true,
    });

    const daRun = await runArAutomation(new Date('2026-12-05T12:00:00.000Z'));
    expect(daRun.recurring.generated).toBe(1);
    expect(daRun.recurring.sent).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();

    const invsAfterDa = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, ws.organization.id));
    const heldInv = invsAfterDa.find((i) => i.issueDate === '2026-12-05' && i.id !== bigRecSrc.id)!;
    expect(heldInv.status).toBe('Draft');

    const heldNotifs = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.invoiceId, heldInv.id));
    expect(heldNotifs[0].status).toBe('suppressed');
    expect(heldNotifs[0].lastError).toBe('dual_approval_required');

    const audits = await db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.entityId, heldInv.id));
    expect(audits.some((a) => a.action === 'recurring.auto_send_blocked_dual_approval')).toBe(true);
  });

  it('V10-01, V10-02, V10-04: Time Tracker reports billedThisMonthMinutes across filters, isolates currencies in summary, and blocks PATCH duration/date on running timer', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'time@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const todayIso = new Date().toISOString().slice(0, 10);
    const [dummyInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-TIME-1',
        publicToken: 'tok_time_inv_1234',
        status: 'Draft',
        issueDate: todayIso,
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Time Client', address: '' },
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    // 1 billed entry this month (60m), 1 unbilled USD ($100), 1 unbilled JPY (¥10,000, no client)
    await db.insert(schema.timeEntries).values([
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        billedInvoiceId: dummyInv.id,
        entryDate: todayIso,
        durationMinutes: 60,
        hourlyRateMu: 10_000,
        currencyCode: 'USD',
        projectName: 'Billed Work',
        isBillable: true,
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        entryDate: todayIso,
        durationMinutes: 60,
        hourlyRateMu: 10_000,
        currencyCode: 'JPY',
        projectName: 'Tokyo Audit',
        isBillable: true,
      },
      {
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        entryDate: todayIso,
        durationMinutes: 60,
        hourlyRateMu: 10_000,
        currencyCode: 'USD',
        projectName: 'US Advisory',
        isBillable: true,
      },
    ]);

    // V10-01 + V10-02 on ?status=unbilled
    const unbilledRes = await TIME_GET(jsonReq('http://localhost:3000/api/v1/time?status=unbilled', 'GET'));
    expect(unbilledRes.status).toBe(200);
    const unbilledJson = (await unbilledRes.json()) as {
      summary: {
        unbilledMinutes: number;
        unbilledValue: number;
        currencyCode: string;
        billedThisMonthMinutes: number;
        unbilledByCurrency: Array<{ currencyCode: string; amount: number; minutes: number }>;
      };
    };
    expect(unbilledJson.summary.billedThisMonthMinutes).toBe(60);
    expect(unbilledJson.summary.unbilledMinutes).toBe(120);
    expect(unbilledJson.summary.unbilledByCurrency).toHaveLength(2);
    const usdGroup = unbilledJson.summary.unbilledByCurrency.find((c) => c.currencyCode === 'USD');
    const jpyGroup = unbilledJson.summary.unbilledByCurrency.find((c) => c.currencyCode === 'JPY');
    expect(usdGroup?.amount).toBe(100);
    expect(jpyGroup?.amount).toBe(10_000);
    // Primary currency unbilledValue must NOT mix USD + JPY minor units
    const expectedPrimary =
      unbilledJson.summary.currencyCode === 'JPY' ? 10_000 : 100;
    expect(unbilledJson.summary.unbilledValue).toBe(expectedPrimary);

    // V10-04: Start live timer -> PATCH duration/entryDate rejected with 409
    const startRes = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'timer',
        projectName: 'Running Task',
        hourlyRate: 100,
        currencyCode: 'USD',
      })
    );
    expect(startRes.status).toBe(201);
    const runningId = ((await startRes.json()) as { entry: { id: string } }).entry.id;

    const patchDur = await TIME_PATCH(
      jsonReq(`http://localhost:3000/api/v1/time/${runningId}`, 'PATCH', {
        duration: '2h',
      }),
      { params: Promise.resolve({ id: runningId }) }
    );
    expect(patchDur.status).toBe(409);

    const patchDate = await TIME_PATCH(
      jsonReq(`http://localhost:3000/api/v1/time/${runningId}`, 'PATCH', {
        entryDate: '2026-12-01',
      }),
      { params: Promise.resolve({ id: runningId }) }
    );
    expect(patchDate.status).toBe(409);
  });

  it('V09-01, V09-02, V09-05, V09-06: Expenses prevent tx deadlock, handle Unicode receipt headers, guard rebilled edits, and reject 0-minor-unit amounts', async () => {
    const db = handle!.db;
    const ws = await seedWorkspace(db, { email: 'exp-owner@test.local', plan: 'pro' });
    const otherWs = await seedWorkspace(db, { email: 'exp-other@test.local', plan: 'pro' });

    const [clientA] = await db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Client A', email: 'a@test.local' })
      .returning();
    const [otherClient] = await db
      .insert(schema.clients)
      .values({ organizationId: otherWs.organization.id, name: 'Other Client', email: 'o@test.local' })
      .returning();

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    // V09-06: sub-minor-unit amounts rejected with 400
    const subUsd = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-12-01',
        vendor: 'Micro',
        currencyCode: 'USD',
        amount: 0.004,
        tax: 0,
      })
    );
    expect(subUsd.status).toBe(400);

    const subJpy = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-12-01',
        vendor: 'MicroJPY',
        currencyCode: 'JPY',
        amount: 0.4,
        tax: 0,
      })
    );
    expect(subJpy.status).toBe(400);

    // Create valid expense
    const cRes = await EXPENSES_POST(
      jsonReq('http://localhost:3000/api/v1/expenses', 'POST', {
        expenseDate: '2026-12-01',
        vendor: 'Café € Supplies',
        currencyCode: 'USD',
        amount: 50,
        tax: 5,
        isBillable: true,
        clientId: clientA.id,
      })
    );
    expect(cRes.status).toBe(201);
    const expId = ((await cRes.json()) as { expense: { id: string } }).expense.id;

    // V09-01: PATCH with cross-org clientId returns 400 immediately without deadlocking PGlite
    const crossPatch = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}`, 'PATCH', {
        clientId: otherClient.id,
      }),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(crossPatch.status).toBe(400);

    // V09-02: Non-ASCII receipt filename returns 200 with safe Content-Disposition, CSP, and X-Robots-Tag
    const pngBuf = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 120, b: 60, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const recUp = await RECEIPT_POST(
      uploadReq(
        `http://localhost:3000/api/v1/expenses/${expId}/receipt`,
        new File([new Uint8Array(pngBuf)], 'reçu-café-€-日本語.png', { type: 'image/png' })
      ),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(recUp.status).toBe(200);

    const recGet = await RECEIPT_GET(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}/receipt`, 'GET'),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(recGet.status).toBe(200);
    expect(recGet.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(recGet.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(recGet.headers.get('content-disposition')).toContain('inline; filename=');
    expect(recGet.headers.get('content-disposition')).toContain("filename*=UTF-8''");

    const attachHeaders = buildAttachmentDownloadHeaders('reçu-café-€-日本語.png', 'image/png', {
      disposition: 'inline',
    });
    expect(attachHeaders['Content-Disposition']).toContain('inline;');

    // Rebill expense -> V09-05 blocks mutating amount, tax, or isBillable: false (409)
    const rebillRes = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
        expenseIds: [expId],
      })
    );
    expect(rebillRes.status).toBe(201);

    const mutAmt = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}`, 'PATCH', { amount: 999 }),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(mutAmt.status).toBe(409);

    const mutTax = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}`, 'PATCH', { tax: 1 }),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(mutTax.status).toBe(409);

    const mutBillable = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}`, 'PATCH', { isBillable: false }),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(mutBillable.status).toBe(409);

    // Non-financial metadata edits still succeed on rebilled expense
    const mutNote = await EXPENSE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/expenses/${expId}`, 'PATCH', {
        description: 'Updated receipt note',
      }),
      { params: Promise.resolve({ id: expId }) }
    );
    expect(mutNote.status).toBe(200);
  });

  it('V07-01, V08-05, V09-03, V09-04, V10-05, V18-05: Client components enforce currencyFactor, mobile deletes, modal error recovery, failure badges, and Free-plan pre-fetch gating', async () => {
    const lateFeeSrc = await readFile(
      path.resolve(process.cwd(), 'components/LateFeeConfigCard.tsx'),
      'utf8'
    );
    expect(lateFeeSrc).toContain('currencyFactor');
    expect(lateFeeSrc).toContain('currencyMinorDigits');

    const arSrc = await readFile(
      path.resolve(process.cwd(), 'components/ArDashboardPanel.tsx'),
      'utf8'
    );
    expect(arSrc).toContain("lastRunStatus === 'failed'");
    expect(arSrc).toContain('Last run failed');

    const timeSrc = await readFile(
      path.resolve(process.cwd(), 'components/TimeTrackerClient.tsx'),
      'utf8'
    );
    expect(timeSrc).toContain('/api/v1/workspace');
    expect(timeSrc).toContain('getEntitlements');
    expect(timeSrc).toContain('unbilledByCurrency');
    expect(timeSrc).toContain('entry.description');
    expect(timeSrc).not.toContain('text-slate-400 hover:text-rose-600');

    const expSrc = await readFile(
      path.resolve(process.cwd(), 'components/ExpensesClient.tsx'),
      'utf8'
    );
    expect(expSrc).toContain('/api/v1/workspace');
    expect(expSrc).toContain('getEntitlements');
    expect(expSrc).toContain('modalError');
    expect(expSrc).toContain('setEditing(json.expense)');
    expect(expSrc).toContain('useDialogA11y');
    expect(expSrc).not.toContain('text-slate-400 hover:text-rose-600');
  });
});
