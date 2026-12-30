import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as UNDO_ACTION_POST } from '../../app/api/v1/autopilot/actions/[id]/undo/route';
import { POST as APPLY_RECONCILE_POST } from '../../app/api/v1/autopilot/reconcile/apply/route';
import { POST as MATCH_RECONCILE_POST } from '../../app/api/v1/autopilot/reconcile/match/route';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import {
  matchDepositsToOpenInvoices,
  parseBankDepositsCsv,
  parseDepositEmailAlert,
  type OpenInvoiceCandidate,
} from '../server/paymentMatcher';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

describe('Wave 2 R1: Smart Payment Matching', () => {
  let dbHandle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('parses bank CSVs (metadata lines, quoted commas, split credit/debit, US & EU decimals, duplicate same-day fingerprints)', () => {
    const csv = [
      '\uFEFFAccount Summary,Checking 1234',
      'Exported,2026-12-30',
      'Posted Date,Description,Memo,Credit,Debit,Currency',
      '2026-12-28,"INTERAC E-TRANSFER, Maple Corp","INV-101","450,00","",CAD',
      '2026-12-28,"Zelle from Acme, Inc.","Retainer","$1,234.56","",USD',
      '2026-12-28,"Office Rent","","","(900.00)",USD',
      '2026-12-28,"Coffee Shop","","","-12.50",USD',
      '2026-12-28,"Wire Euro Client","","1.234,56","",EUR',
      '2026-12-28,"Check Deposit","","200.00","",USD',
      '2026-12-28,"Check Deposit","","200.00","",USD',
    ].join('\r\n');

    const res = parseBankDepositsCsv(csv, 'USD');
    expect(res.skippedDebitRows).toBe(2);
    expect(res.deposits).toHaveLength(5);
    expect(res.deposits[0]).toMatchObject({
      amountMu: 45_000,
      currencyCode: 'CAD',
      method: 'interac',
    });
    expect(res.deposits[0].invoiceHints).toContain('INV-101');
    expect(res.deposits[1]).toMatchObject({
      amountMu: 123_456,
      currencyCode: 'USD',
      method: 'zelle',
    });
    expect(res.deposits[2]).toMatchObject({
      amountMu: 123_456,
      currencyCode: 'EUR',
      method: 'bank_transfer',
    });
    // Duplicate same-day deposits stay distinct AND deterministic across re-parse
    expect(res.deposits[3].fingerprint).not.toBe(res.deposits[4].fingerprint);
    expect(res.deposits[3].method).toBe('check');
    const resAgain = parseBankDepositsCsv(csv, 'USD');
    expect(resAgain.deposits[3].fingerprint).toBe(res.deposits[3].fingerprint);
    expect(resAgain.deposits[4].fingerprint).toBe(res.deposits[4].fingerprint);

    // Single signed Amount column skips negatives and parenthesized negatives
    const singleCol = parseBankDepositsCsv(
      'Date,Description,Amount\n2026-12-20,Refund,-50.00\n2026-12-21,Fee,(15.00)\n2026-12-22,ACH Payout,500.00',
      'USD'
    );
    expect(singleCol.skippedDebitRows).toBe(2);
    expect(singleCol.deposits).toHaveLength(1);
    expect(singleCol.deposits[0].method).toBe('ach');
  });

  it('parses Interac CAD, Zelle USD, and wire deposit email alerts', () => {
    const raw = [
      'You received $450.00 CAD via Interac e-Transfer\nFrom: Maple Corp\nRef: CA-9988\nNote: INV-201',
      'Zelle deposit: $750.00 received from Northwind LLC\nConfirmation: ZEL12345\nOn 2026-12-27',
      'Incoming Wire USD 2,500.00\nSender: Apex Advisory\nReference: WIRE-442',
    ].join('\n\n');

    const { deposits } = parseDepositEmailAlert(raw, 'USD');
    expect(deposits).toHaveLength(3);
    expect(deposits[0]).toMatchObject({
      amountMu: 45_000,
      currencyCode: 'CAD',
      method: 'interac',
      reference: 'CA-9988',
    });
    expect(deposits[1]).toMatchObject({
      amountMu: 75_000,
      currencyCode: 'USD',
      method: 'zelle',
      dateIso: '2026-12-27',
    });
    expect(deposits[2]).toMatchObject({
      amountMu: 250_000,
      currencyCode: 'USD',
      method: 'bank_transfer',
    });
  });

  it('matches exact, ambiguous, multi-invoice split, partial, currency-isolated, and already-applied deposits', () => {
    const open: OpenInvoiceCandidate[] = [
      {
        id: 'inv-1',
        invoiceNumber: 'INV-101',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        currencyCode: 'USD',
        balanceDueMu: 50_000,
        clientId: 'cli-a',
        clientName: 'Alpha Studio',
        clientCompany: 'Alpha Studio',
        clientEmail: 'ap@alpha.test',
      },
      {
        id: 'inv-2',
        invoiceNumber: 'INV-102',
        status: 'Sent',
        issueDate: '2026-12-02',
        dueDate: '2026-12-16',
        currencyCode: 'USD',
        balanceDueMu: 30_000,
        clientId: 'cli-b',
        clientName: 'Beta Labs',
        clientCompany: 'Beta Labs',
        clientEmail: 'ap@beta.test',
      },
      {
        id: 'inv-3',
        invoiceNumber: 'INV-103',
        status: 'Sent',
        issueDate: '2026-12-03',
        dueDate: '2026-12-17',
        currencyCode: 'USD',
        balanceDueMu: 20_000,
        clientId: 'cli-b',
        clientName: 'Beta Labs',
        clientCompany: 'Beta Labs',
        clientEmail: 'ap@beta.test',
      },
      {
        id: 'inv-tie-1',
        invoiceNumber: 'INV-201',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: null,
        currencyCode: 'USD',
        balanceDueMu: 15_000,
        clientId: 'cli-c',
        clientName: 'Gamma One',
        clientCompany: '',
        clientEmail: '',
      },
      {
        id: 'inv-tie-2',
        invoiceNumber: 'INV-202',
        status: 'Sent',
        issueDate: '2026-12-02',
        dueDate: null,
        currencyCode: 'USD',
        balanceDueMu: 15_000,
        clientId: 'cli-d',
        clientName: 'Delta Two',
        clientCompany: '',
        clientEmail: '',
      },
      {
        id: 'inv-cad',
        invoiceNumber: 'INV-CAD-1',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: null,
        currencyCode: 'CAD',
        balanceDueMu: 40_000,
        clientId: 'cli-e',
        clientName: 'Maple Inc',
        clientCompany: 'Maple Inc',
        clientEmail: '',
      },
    ];

    const deposits = [
      {
        fingerprint: 'fp_already_applied_0001',
        dateIso: '2026-12-20',
        amountMu: 10_000,
        currencyCode: 'USD',
        description: 'Already applied',
        reference: '',
        method: 'bank_transfer' as const,
        payerHint: null,
        invoiceHints: [],
      },
      {
        fingerprint: 'fp_exact_inv_num_00002',
        dateIso: '2026-12-20',
        amountMu: 50_000,
        currencyCode: 'USD',
        description: 'ACH INV-101 Alpha',
        reference: '',
        method: 'ach' as const,
        payerHint: 'Alpha',
        invoiceHints: ['INV-101'],
      },
      {
        fingerprint: 'fp_split_beta_00000003',
        dateIso: '2026-12-21',
        amountMu: 50_000,
        currencyCode: 'USD',
        description: 'Wire from Beta Labs lump sum',
        reference: '',
        method: 'bank_transfer' as const,
        payerHint: 'Beta Labs',
        invoiceHints: [],
      },
      {
        fingerprint: 'fp_ambiguous_tie_00004',
        dateIso: '2026-12-22',
        amountMu: 15_000,
        currencyCode: 'USD',
        description: 'Generic deposit',
        reference: '',
        method: 'bank_transfer' as const,
        payerHint: null,
        invoiceHints: [],
      },
      {
        fingerprint: 'fp_partial_cad_0000005',
        dateIso: '2026-12-22',
        amountMu: 15_000,
        currencyCode: 'CAD',
        description: 'Interac Maple Inc deposit',
        reference: '',
        method: 'interac' as const,
        payerHint: 'Maple Inc',
        invoiceHints: [],
      },
      {
        fingerprint: 'fp_wrong_currency_0006',
        dateIso: '2026-12-22',
        amountMu: 40_000,
        currencyCode: 'USD',
        description: 'USD deposit same amount as CAD invoice',
        reference: '',
        method: 'bank_transfer' as const,
        payerHint: null,
        invoiceHints: [],
      },
    ];

    const matched = matchDepositsToOpenInvoices(
      deposits,
      open,
      new Set(['fp_already_applied_0001'])
    );
    expect(matched[0].bucket).toBe('already_applied');
    expect(matched[1]).toMatchObject({ bucket: 'exact', matchKind: 'exact_invoice_number', confidence: 99 });
    expect(matched[2]).toMatchObject({ bucket: 'split_or_partial', matchKind: 'multi_invoice_split' });
    expect(matched[2].allocations.map((a) => a.invoiceNumber).sort()).toEqual(['INV-102', 'INV-103']);
    expect(matched[3]).toMatchObject({ bucket: 'split_or_partial', matchKind: 'ambiguous', ambiguousCount: 2 });
    expect(matched[4]).toMatchObject({ bucket: 'split_or_partial', matchKind: 'partial' });
    expect(matched[4].allocations[0].remainingAfterMu).toBe(25_000);
    // Strict currency isolation: USD 400.00 must NOT match CAD 400.00
    expect(matched[5].bucket).toBe('unmatched');
  });

  it('runs end-to-end match -> apply (exact + 2-invoice split) -> replay -> undo -> re-reconcile, with RBAC & error guards', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'rec@test.local', plan: 'pro' });
    const otherCtx = await seedWorkspace(dbHandle.db, { email: 'other@test.local', plan: 'pro' });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);

    const [cliA, cliB] = await dbHandle.db
      .insert(schema.clients)
      .values([
        { organizationId: ctx.organization.id, name: 'Maple Co', email: 'ap@maple.test' },
        { organizationId: ctx.organization.id, name: 'Harbor LLC', email: 'ap@harbor.test' },
      ])
      .returning();

    const [invExact, invSplit1, invSplit2, invVoid] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ctx.organization.id,
          clientId: cliA.id,
          invoiceNumber: 'INV-R1-01',
          publicToken: 'tok_r1_01_abcdefgh',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Maple Co', email: 'ap@maple.test', address: '' },
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
        },
        {
          organizationId: ctx.organization.id,
          clientId: cliB.id,
          invoiceNumber: 'INV-R1-02',
          publicToken: 'tok_r1_02_abcdefgh',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-02',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Harbor LLC', email: 'ap@harbor.test', address: '' },
          grandTotalMu: 30_000,
          balanceDueMu: 30_000,
        },
        {
          organizationId: ctx.organization.id,
          clientId: cliB.id,
          invoiceNumber: 'INV-R1-03',
          publicToken: 'tok_r1_03_abcdefgh',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-03',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Harbor LLC', email: 'ap@harbor.test', address: '' },
          grandTotalMu: 20_000,
          balanceDueMu: 20_000,
        },
        {
          organizationId: ctx.organization.id,
          clientId: cliA.id,
          invoiceNumber: 'INV-R1-VOID',
          publicToken: 'tok_r1_void_abcdef',
          status: 'Cancelled',
          voidedAt: new Date(),
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Maple Co', email: 'ap@maple.test', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 0,
        },
      ])
      .returning();

    const [otherOrgInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: otherCtx.organization.id,
        invoiceNumber: 'INV-OTHER-1',
        publicToken: 'tok_other_1_abcdef',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Other', address: '' },
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    const csv = [
      'Date,Description,Amount',
      '2026-12-28,"ACH Maple Co INV-R1-01",500.00',
      '2026-12-28,"Wire Harbor LLC",500.00',
    ].join('\n');

    // 1. Match CSV -> 1 exact + 1 multi-invoice split
    const matchRes = await MATCH_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/match', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ mode: 'csv', content: csv }),
      })
    );
    expect(matchRes.status).toBe(200);
    const matchBody = (await matchRes.json()) as {
      deposits: Array<{
        bucket: string;
        matchKind: string;
        deposit: { fingerprint: string; method: string; dateIso: string; description: string };
        allocations: Array<{ invoiceId: string; amountMu: number }>;
      }>;
      summary: { exactCount: number; splitOrPartialCount: number };
    };
    expect(matchBody.summary.exactCount).toBe(1);
    expect(matchBody.summary.splitOrPartialCount).toBe(1);

    // 2. Guard checks: over-allocation 400, voided 409, cross-org 404
    const overRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          sendReceipt: false,
          items: [
            {
              depositFingerprint: 'fp_over_alloc_1',
              method: 'ach',
              allocations: [{ invoiceId: invExact.id, amountMu: 60_000 }],
            },
          ],
        }),
      })
    );
    expect(overRes.status).toBe(400);

    const voidRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          sendReceipt: false,
          items: [
            {
              depositFingerprint: 'fp_void_123456',
              method: 'ach',
              allocations: [{ invoiceId: invVoid.id, amountMu: 5_000 }],
            },
          ],
        }),
      })
    );
    expect(voidRes.status).toBe(409);

    const crossOrgRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          sendReceipt: false,
          items: [
            {
              depositFingerprint: 'fp_cross_org_1',
              method: 'ach',
              allocations: [{ invoiceId: otherOrgInv.id, amountMu: 5_000 }],
            },
          ],
        }),
      })
    );
    expect(crossOrgRes.status).toBe(404);

    // 3. Apply exact + 2-invoice split -> Paid + payments + agent_actions + audit_logs
    const applyItems = matchBody.deposits.map((d) => ({
      depositFingerprint: d.deposit.fingerprint,
      paidAt: d.deposit.dateIso,
      method: d.deposit.method,
      reference: '',
      notes: d.deposit.description,
      allocations: d.allocations.map((a) => ({ invoiceId: a.invoiceId, amountMu: a.amountMu })),
    }));
    const applyRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ sendReceipt: false, items: applyItems }),
      })
    );
    expect(applyRes.status).toBe(201);
    const applyBody = (await applyRes.json()) as {
      agentActionId: string;
      appliedPaymentCount: number;
      replayedCount: number;
    };
    expect(applyBody.appliedPaymentCount).toBe(3);
    expect(applyBody.agentActionId).toBeTruthy();

    for (const id of [invExact.id, invSplit1.id, invSplit2.id]) {
      const [row] = await dbHandle.db.select().from(schema.invoices).where(eq(schema.invoices.id, id));
      expect(row.status).toBe('Paid');
      expect(row.balanceDueMu).toBe(0);
    }

    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, ctx.organization.id));
    expect(audits.some((a) => a.action === 'payment.reconciled_batch')).toBe(true);

    // 4. Re-match detects already_applied; re-apply is idempotent (200)
    const rematchRes = await MATCH_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/match', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ mode: 'csv', content: csv }),
      })
    );
    const rematchBody = (await rematchRes.json()) as { summary: { alreadyAppliedCount: number } };
    expect(rematchBody.summary.alreadyAppliedCount).toBe(2);

    const replayRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ sendReceipt: false, items: applyItems }),
      })
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({ appliedPaymentCount: 0, replayedCount: 3 });

    // 5. Viewer role blocked with 403 on Undo
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce({
      ...ctx,
      role: 'viewer',
    });
    const viewerUndo = await UNDO_ACTION_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/actions/${applyBody.agentActionId}/undo`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000' },
      }),
      { params: Promise.resolve({ id: applyBody.agentActionId }) }
    );
    expect(viewerUndo.status).toBe(403);

    // 6. Owner 1-click Undo reverses payments (status='failed', suffixed key), reopens invoices, unlocks re-matching
    const undoRes = await UNDO_ACTION_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/actions/${applyBody.agentActionId}/undo`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000' },
      }),
      { params: Promise.resolve({ id: applyBody.agentActionId }) }
    );
    expect(undoRes.status).toBe(200);
    expect(await undoRes.json()).toMatchObject({ undone: true, irreversible: false });

    const reversedPayments = await dbHandle.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.organizationId, ctx.organization.id));
    expect(reversedPayments).toHaveLength(3);
    for (const p of reversedPayments) {
      expect(p.status).toBe('failed');
      expect(p.idempotencyKey).toContain(':undone:');
    }

    const [reopenedExact] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invExact.id));
    expect(reopenedExact.status).toBe('Sent');
    expect(reopenedExact.balanceDueMu).toBe(50_000);

    // Re-matching & re-applying same CSV now works cleanly again!
    const afterUndoMatch = await MATCH_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/match', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ mode: 'csv', content: csv }),
      })
    );
    const afterUndoMatchBody = (await afterUndoMatch.json()) as {
      summary: { exactCount: number; splitOrPartialCount: number; alreadyAppliedCount: number };
    };
    expect(afterUndoMatchBody.summary).toMatchObject({
      exactCount: 1,
      splitOrPartialCount: 1,
      alreadyAppliedCount: 0,
    });

    const reapplyRes = await APPLY_RECONCILE_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ sendReceipt: false, items: applyItems }),
      })
    );
    expect(reapplyRes.status).toBe(201);
    expect(await reapplyRes.json()).toMatchObject({ appliedPaymentCount: 3 });
  });
});
