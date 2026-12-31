import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as EXPORT_PACK_GET } from '../../app/api/v1/exports/pack/route';
import { GET as TIME_GET, POST as TIME_POST } from '../../app/api/v1/time/route';
import { POST as TIME_CONVERT_POST } from '../../app/api/v1/time/convert/route';
import { MigrationWizard } from '../../components/MigrationWizard';
import {
  getAutoBackupSnapshots,
  saveAutoBackupSnapshot,
  deleteAutoBackupSnapshot,
  saveDirectoryHandle,
  getDirectoryHandle,
} from '../autoBackup';
import { escapeCsvField, neutralizeCsvFormula } from '../csvExport';
import { LanguageProvider } from '../i18n/LanguageContext';
import { isCustomBusinessProfile } from '../localDataDetect';
import { renderPaymentReceiptPdf } from '../pdf/ReceiptDocument';
import * as pdfRenderMod from '../pdf/render';
import * as schema from '../server/db/schema';
import {
  assertSingleRecipientEmail,
  normalizeSingleRecipientEmail,
  sendInvoiceEmail,
  sendMagicLinkEmail,
  sendPaymentReceiptEmail,
  sendReplyToVerificationEmail,
  sendTeamInviteEmail,
  setResendClientForTests,
} from '../server/email';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { dispatchPaymentReceiptEmail } from '../server/receipts';
import {
  sendRecurringInvoiceNoticeEmail,
  sendReminderEmail,
} from '../server/remindersEmail';
import * as sessionMod from '../server/session';
import { computeCraGstCliff, resolveTaxPeriodFilter } from '../server/taxSummary';
import {
  computeTimeEntryAmountMu,
  convertTimeEntriesToInvoice,
} from '../server/timeTracking';
import { buildWeeklyCashDigest, sendWeeklyCashDigestEmail } from '../server/weeklyDigest';
import { parseStoreZipEntries } from '../server/zipWriter';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const REPO_ROOT = path.resolve(__dirname, '../..');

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

describe('QA Sweep M5 Shard C Regression Tests (V11-V15 + D-V19)', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_API_KEY = 're_test_shard_c';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it('C-V11-01 & C-V11-04: aligns computeTimeEntryAmountMu with detailed & by_project conversion and locks org during conversion', async () => {
    expect(computeTimeEntryAmountMu(90, 12000)).toBe(18000);
    expect(computeTimeEntryAmountMu(10, 10000)).toBe(1670);

    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'v11-parity@test.local', plan: 'pro' });
    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Parity Client', email: 'p@client.test' })
      .returning();

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    // Seed 3 x 10m @ $100/hr for detailed conversion
    const detailedIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await TIME_POST(
        jsonReq('http://localhost:3000/api/v1/time', 'POST', {
          mode: 'manual',
          entryDate: '2026-12-10',
          duration: '10m',
          clientId: client.id,
          projectName: 'Web Build',
          hourlyRate: 100,
          currencyCode: 'USD',
        })
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { entry: { id: string } };
      detailedIds.push(body.entry.id);
    }

    const getDetailed = await TIME_GET(
      jsonReq('http://localhost:3000/api/v1/time?status=unbilled', 'GET')
    );
    const getDetailedJson = (await getDetailed.json()) as {
      summary: { unbilledValue: number };
      unbilledByClient: Array<{ amount: number }>;
    };
    expect(getDetailedJson.summary.unbilledValue).toBe(50.1);
    expect(getDetailedJson.unbilledByClient[0].amount).toBe(50.1);

    const convDetailed = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', {
        entryIds: detailedIds,
        groupBy: 'detailed',
      })
    );
    expect(convDetailed.status).toBe(201);
    const detInvJson = (await convDetailed.json()) as { invoiceId: string };
    const [detInvRow] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, detInvJson.invoiceId));
    expect(detInvRow.grandTotalMu).toBe(5010);

    // Seed another 3 x 10m @ $100/hr for by_project conversion
    const projectIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await TIME_POST(
        jsonReq('http://localhost:3000/api/v1/time', 'POST', {
          mode: 'manual',
          entryDate: '2026-12-11',
          duration: '10m',
          clientId: client.id,
          projectName: 'Web Build',
          hourlyRate: 100,
          currencyCode: 'USD',
        })
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { entry: { id: string } };
      projectIds.push(body.entry.id);
    }

    const getProject = await TIME_GET(
      jsonReq('http://localhost:3000/api/v1/time?status=unbilled', 'GET')
    );
    const getProjectJson = (await getProject.json()) as {
      summary: { unbilledValue: number };
    };
    expect(getProjectJson.summary.unbilledValue).toBe(50.1);

    const convProject = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', {
        entryIds: projectIds,
        groupBy: 'by_project',
      })
    );
    expect(convProject.status).toBe(201);
    const projInvJson = (await convProject.json()) as { invoiceId: string };
    const [projInvRow] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, projInvJson.invoiceId));
    expect(projInvRow.grandTotalMu).toBe(5010);

    // Verify lockOrgForUpdate is wired in convertTimeEntriesToInvoice
    const timeTrackingSrc = readFileSync(path.join(REPO_ROOT, 'lib/server/timeTracking.ts'), 'utf8');
    const fnStart = timeTrackingSrc.indexOf('export async function convertTimeEntriesToInvoice');
    const fnBody = timeTrackingSrc.slice(fnStart);
    expect(fnBody).toContain('await scoped.lockOrgForUpdate()');

    // Concurrent conversions for different clients produce distinct sequential invoice numbers
    const [client2] = await dbHandle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Client Two', email: 'c2@client.test' })
      .returning();
    const [eA, eB] = await dbHandle.db
      .insert(schema.timeEntries)
      .values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          clientId: client.id,
          entryDate: '2026-12-12',
          durationMinutes: 60,
          hourlyRateMu: 10000,
          currencyCode: 'USD',
          projectName: 'Task A',
          isBillable: true,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          clientId: client2.id,
          entryDate: '2026-12-12',
          durationMinutes: 60,
          hourlyRateMu: 10000,
          currencyCode: 'USD',
          projectName: 'Task B',
          isBillable: true,
        },
      ])
      .returning();

    const [resA, resB] = await Promise.all([
      convertTimeEntriesToInvoice(dbHandle.db, ws, [eA.id], 'detailed'),
      convertTimeEntriesToInvoice(dbHandle.db, ws, [eB.id], 'detailed'),
    ]);
    expect(resA.invoiceNumber).not.toBe(resB.invoiceNumber);
  });

  it('C-V11-03: TimeTrackerClient displays a 24-hour single-entry cap notice when timer >= 1440 min', () => {
    const src = readFileSync(path.join(REPO_ROOT, 'components/TimeTrackerClient.tsx'), 'utf8');
    expect(src).toContain('1440 * 60_000');
    expect(src).toContain('24-hour (1,440 min) single-entry cap');
  });

  it('C-V12-01 & C-V12-02 & C-V12-04: excludes voided/cancelled/quote/estimate & non-inbound/failed/carryover payments in CPA ZIP, fixes pre-window voided CRA cliff, and hardens Unicode CSV injection', async () => {
    // C-V12-04: Unicode whitespace formula neutralization
    expect(neutralizeCsvFormula('\u00a0=1')).toBe("'\u00a0=1");
    expect(neutralizeCsvFormula('\u2003+CMD()')).toBe("'\u2003+CMD()");
    expect(neutralizeCsvFormula(' \u00a0\t=1')).toBe("' \u00a0\t=1");
    expect(neutralizeCsvFormula('\u00a0@SUM(A1)')).toBe("'\u00a0@SUM(A1)");
    expect(escapeCsvField('\u00a0=1,2')).toBe('"\'\u00a0=1,2"');
    expect(neutralizeCsvFormula('Normal Client, LLC')).toBe('Normal Client, LLC');

    dbHandle = await createTestDb();
    // Free plan org must still access exports/pack cleanly
    const org = await seedWorkspace(dbHandle.db, {
      email: 'v12-pack@test.local',
      plan: 'free',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(org);
    vi.spyOn(pdfRenderMod, 'renderInvoicePdf').mockResolvedValue(Buffer.from('%PDF-1.4\nPACK'));
    vi.spyOn(pdfRenderMod, 'renderTaxSummaryPdf').mockResolvedValue(Buffer.from('%PDF-1.4\nTAX'));

    // Pre-window (2023) voided & quote CAD invoices with 2026 payments -> must be excluded from CRA cliff & payments.csv!
    const [oldVoided, oldQuote] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: org.organization.id,
          invoiceNumber: 'CAD-2023-VOID',
          publicToken: 'tok_cad_2023_void',
          status: 'Cancelled',
          voidedAt: new Date('2023-02-01T00:00:00.000Z'),
          issueDate: '2023-01-01',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Old Void Client', address: '' },
          grandTotalMu: 1_000_000,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'QUO-2023-1',
          publicToken: 'tok_quo_2023_1',
          status: 'Sent',
          issueDate: '2023-01-15',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Old Quote Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          grandTotalMu: 2_000_000,
        },
      ])
      .returning();

    // Active 2026 CAD invoice + in-period voided, cancelled, quote, estimate
    const [activeInv, voidedInv, cancelledInv, quoteInv, estInv] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: org.organization.id,
          invoiceNumber: 'INV-CAD-ACTIVE',
          publicToken: 'tok_cad_active_1',
          status: 'Paid',
          issueDate: '2026-05-10',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Active Client', address: 'Toronto' },
          subtotalMu: 500_000,
          taxableSubtotalMu: 500_000,
          grandTotalMu: 500_000,
          amountPaidMu: 500_000,
          balanceDueMu: 0,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'INV-CAD-VOIDED',
          publicToken: 'tok_cad_voided_1',
          status: 'Cancelled',
          voidedAt: new Date('2026-05-12T00:00:00.000Z'),
          issueDate: '2026-05-11',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Voided Client', address: '' },
          grandTotalMu: 5_000_000,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'INV-CAD-CANCELLED',
          publicToken: 'tok_cad_cancelled_1',
          status: 'Cancelled',
          issueDate: '2026-05-12',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Cancelled Client', address: '' },
          grandTotalMu: 4_000_000,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'QUO-CAD-1',
          publicToken: 'tok_quo_cad_1',
          status: 'Sent',
          issueDate: '2026-05-13',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Quote Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          grandTotalMu: 9_000_000,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'EST-CAD-1',
          publicToken: 'tok_est_cad_1',
          status: 'Sent',
          issueDate: '2026-05-14',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientSnapshot: { name: 'Estimate Client', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            documentType: 'estimate',
          },
          grandTotalMu: 3_000_000,
        },
      ])
      .returning();

    await dbHandle.db.insert(schema.payments).values([
      // Legit payment on active invoice ($5,000 CAD)
      {
        organizationId: org.organization.id,
        invoiceId: activeInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_cad_active_5000',
        amountMu: 500_000,
        currencyCode: 'CAD',
        status: 'succeeded',
        paidAt: new Date('2026-05-15T12:00:00.000Z'),
      },
      // Pre-window voided invoice payment ($10,000 CAD in 2026 Q2 -> must be ignored by CRA cliff & payments.csv!)
      {
        organizationId: org.organization.id,
        invoiceId: oldVoided.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_old_void_10000',
        amountMu: 1_000_000,
        currencyCode: 'CAD',
        status: 'succeeded',
        paidAt: new Date('2026-05-16T12:00:00.000Z'),
      },
      // Pre-window quote payment ($20,000 CAD -> must be ignored!)
      {
        organizationId: org.organization.id,
        invoiceId: oldQuote.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_old_quote_20000',
        amountMu: 2_000_000,
        currencyCode: 'CAD',
        status: 'succeeded',
        paidAt: new Date('2026-05-17T12:00:00.000Z'),
      },
      // In-period voided/cancelled invoice payment
      {
        organizationId: org.organization.id,
        invoiceId: voidedInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_voided_inv_5000',
        amountMu: 500_000,
        currencyCode: 'CAD',
        status: 'succeeded',
        paidAt: new Date('2026-05-18T12:00:00.000Z'),
      },
      // Outbound contractor payment ($2,500) -> excluded from payments.csv
      {
        organizationId: org.organization.id,
        invoiceId: null,
        direction: 'outbound',
        provider: 'manual',
        idempotencyKey: 'pay_outbound_contractor_2500',
        amountMu: 250_000,
        currencyCode: 'CAD',
        reference: 'Contractor Bob',
        status: 'succeeded',
        paidAt: new Date('2026-05-19T12:00:00.000Z'),
      },
      // Failed inbound attempt ($1,000) -> excluded from payments.csv
      {
        organizationId: org.organization.id,
        invoiceId: activeInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_failed_1000',
        amountMu: 100_000,
        currencyCode: 'CAD',
        reference: 'FAILED_REF_1000',
        status: 'failed',
        paidAt: new Date('2026-05-20T12:00:00.000Z'),
      },
      // Deposit carryover ($750) -> excluded from payments.csv
      {
        organizationId: org.organization.id,
        invoiceId: activeInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'deposit_carryover:inv1:inv2',
        amountMu: 75_000,
        currencyCode: 'CAD',
        reference: 'CARRYOVER_750',
        status: 'succeeded',
        paidAt: new Date('2026-05-21T12:00:00.000Z'),
      },
    ]);

    // Suppress unused vars lint
    expect(cancelledInv.id).toBeTruthy();
    expect(quoteInv.id).toBeTruthy();
    expect(estInv.id).toBeTruthy();

    // C-V12-02: CRA GST cliff sees ONLY active $5,000 CAD in 2026 Q2 (pre-window voided/quote payments skipped)
    const period = resolveTaxPeriodFilter({ taxYear: 2026, regime: 'calendar' });
    const cra = await computeCraGstCliff(dbHandle.db, org.organization.id, period, false);
    expect(cra).not.toBeNull();
    expect(cra!.singleQuarterMaxCad).toBe(5000);
    expect(cra!.rollingFourQuartersMaxCad).toBe(5000);

    // C-V12-01: CPA ZIP pack excludes voided/cancelled/quote/estimate & non-inbound/failed/carryover/voided-invoice payments
    const packRes = await EXPORT_PACK_GET(
      new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=calendar&csvFormat=qbo')
    );
    expect(packRes.status).toBe(200);
    const entries = parseStoreZipEntries(Buffer.from(await packRes.arrayBuffer()));
    const byName = new Map(entries.map((e) => [e.name, e.data.toString('utf8')]));
    const names = Array.from(byName.keys());

    expect(names).toContain('invoices/Invoice_INV-CAD-ACTIVE.pdf');
    expect(names).not.toContain('invoices/Invoice_INV-CAD-VOIDED.pdf');
    expect(names).not.toContain('invoices/Invoice_INV-CAD-CANCELLED.pdf');
    expect(names).not.toContain('invoices/Invoice_QUO-CAD-1.pdf');
    expect(names).not.toContain('invoices/Invoice_EST-CAD-1.pdf');

    const qboCsv = byName.get('ledgers/invoices-qbo.csv') ?? '';
    expect(qboCsv).toContain('INV-CAD-ACTIVE');
    expect(qboCsv).not.toContain('INV-CAD-VOIDED');
    expect(qboCsv).not.toContain('INV-CAD-CANCELLED');
    expect(qboCsv).not.toContain('QUO-CAD-1');
    expect(qboCsv).not.toContain('EST-CAD-1');

    const payCsv = byName.get('ledgers/payments.csv') ?? '';
    expect(payCsv).toContain('INV-CAD-ACTIVE');
    expect(payCsv).toContain('5000.00');
    expect(payCsv).not.toContain('2500.00');
    expect(payCsv).not.toContain('FAILED_REF_1000');
    expect(payCsv).not.toContain('CARRYOVER_750');
    expect(payCsv).not.toContain('CAD-2023-VOID');
    expect(payCsv).not.toContain('QUO-2023-1');
    expect(payCsv).not.toContain('INV-CAD-VOIDED');
  });

  it('C-V13-03: renderPaymentReceiptPdf uses renderToBufferWithTimeout', async () => {
    const src = readFileSync(path.join(REPO_ROOT, 'lib/pdf/ReceiptDocument.tsx'), 'utf8');
    expect(src).toContain('renderToBufferWithTimeout');
    expect(src).toContain('PDF_RENDER_TIMEOUT_MS');

    const pdf = await renderPaymentReceiptPdf({
      businessName: 'Timeout Safe Co',
      clientName: 'Client',
      invoiceNumber: 'INV-100',
      paymentAmountFormatted: '$100.00',
      remainingBalanceFormatted: '$0.00',
      isPaidInFull: true,
      paidAtFormatted: '2026-12-20',
      methodLabel: 'Card',
      receiptId: 'rcpt_timeout',
    });
    expect(pdf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  it('C-V14-01b & C-V14-02: enforces strict single-email validation and RFC 5322 quoted From display names', async () => {
    expect(normalizeSingleRecipientEmail('valid.user+1@sub.example.com')).toBe(
      'valid.user+1@sub.example.com'
    );
    for (const bad of [
      '',
      'a@b.com, c@d.com',
      'a@b.com,c@d.com',
      'a@b.com\r\nBcc: evil@attacker.com',
      '<a@b.com>',
      '"User" <a@b.com>',
      'a b@example.com',
      'a@b.com ',
      ' a@b.com',
      'not-an-email',
    ]) {
      expect(normalizeSingleRecipientEmail(bad)).toBeNull();
      expect(() => assertSingleRecipientEmail(bad)).toThrow();
    }

    const sentPayloads: Array<Record<string, unknown>> = [];
    const sendMock = vi.fn(async (payload: Record<string, unknown>) => {
      sentPayloads.push(payload);
      return { data: { id: 'msg_v14' }, error: null, headers: null };
    });
    setResendClientForTests({ emails: { send: sendMock } } as never);

    // Comma & quote injection in businessName -> cleanly quoted RFC 5322 From display name
    await sendInvoiceEmail({
      to: 'client@example.com',
      replyTo: 'owner@example.com',
      businessName: '"Acme, LLC" <spoof@evil.com>',
      invoiceNumber: 'INV-1',
      amountFormatted: '$100.00',
      dueDateFormatted: '2026-12-31',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
      pdfFilename: 'inv.pdf',
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });
    await sendPaymentReceiptEmail({
      to: 'client@example.com',
      businessName: 'Acme, LLC',
      invoiceNumber: 'INV-1',
      paymentAmountFormatted: '$100.00',
      remainingBalanceFormatted: '$0.00',
      paidAtFormatted: '2026-12-20',
      methodLabel: 'Card',
    });
    await sendReminderEmail({
      to: 'client@example.com',
      businessName: 'Acme, LLC',
      invoiceNumber: 'INV-1',
      amountFormatted: '$100.00',
      dueDate: '2026-12-31',
      bucket: '+1d',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
    });
    await sendRecurringInvoiceNoticeEmail({
      to: 'client@example.com',
      businessName: 'Acme, LLC',
      invoiceNumber: 'INV-2',
      amountFormatted: '$100.00',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
    });

    expect(sentPayloads).toHaveLength(4);
    expect(String(sentPayloads[0].from)).toMatch(/^"Acme, LLC spoof@evil\.com via EgretBill" <invoices@/);
    for (const p of sentPayloads.slice(1)) {
      expect(String(p.from)).toMatch(/^"Acme, LLC via EgretBill" <invoices@/);
    }

    // Reject multi-recipient / CRLF / angle-bracket `to` BEFORE calling Resend
    const callsBeforeBad = sendMock.mock.calls.length;
    await expect(
      sendInvoiceEmail({
        to: 'victim@example.com, attacker@evil.com',
        replyTo: 'owner@example.com',
        businessName: 'Acme',
        invoiceNumber: 'INV-1',
        amountFormatted: '$100',
        dueDateFormatted: '2026-12-31',
        hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
        pdfFilename: 'inv.pdf',
        pdfBuffer: Buffer.from('%PDF-1.4'),
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendPaymentReceiptEmail({
        to: 'victim@example.com\r\nBcc: spy@evil.com',
        businessName: 'Acme',
        invoiceNumber: 'INV-1',
        paymentAmountFormatted: '$100',
        remainingBalanceFormatted: '$0',
        paidAtFormatted: '2026-12-20',
        methodLabel: 'Card',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendReminderEmail({
        to: '"Evil" <evil@example.com>',
        businessName: 'Acme',
        invoiceNumber: 'INV-1',
        amountFormatted: '$100',
        dueDate: '2026-12-31',
        bucket: '+1d',
        hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendRecurringInvoiceNoticeEmail({
        to: 'a@b.com, c@d.com',
        businessName: 'Acme',
        invoiceNumber: 'INV-1',
        amountFormatted: '$100',
        hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendMagicLinkEmail({
        email: 'a@b.com, c@d.com',
        url: 'https://www.egretbill.com/auth',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendTeamInviteEmail({
        email: 'a@b.com\r\nBcc: x@y.com',
        organizationName: 'Acme',
        inviterName: 'Owner',
        role: 'member',
        inviteUrl: 'https://www.egretbill.com/invite/123',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendReplyToVerificationEmail({
        email: '<a@b.com>',
        businessName: 'Acme',
        verifyUrl: 'https://www.egretbill.com/verify/123',
      })
    ).rejects.toThrow(/Invalid recipient email/);
    await expect(
      sendWeeklyCashDigestEmail({
        to: 'owner@a.com, spy@evil.com',
        businessName: 'Acme',
        digest: {
          generatedAtIso: '2026-12-20T00:00:00.000Z',
          isoWeekKey: '2026-W51',
          collectedLast7dByCurrency: {},
          openOverdueCount: 0,
          openOverdueTotalByCurrency: {},
          dueNext7dCount: 0,
          pendingDraftsCount: 0,
          openDisputesCount: 0,
          threshold1099Usd: 2000,
          craGstCliff: null,
        },
      })
    ).rejects.toThrow(/Invalid recipient email/);
    expect(sendMock.mock.calls.length).toBe(callsBeforeBad);

    // dispatchPaymentReceiptEmail safely skips poisoned clientSnapshot.email without touching Resend
    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'rcpt-guard@test.local', plan: 'pro' });
    const [poisonInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        invoiceNumber: 'INV-POISON-EMAIL',
        publicToken: 'tok_poison_email_1',
        status: 'Paid',
        issueDate: '2026-12-10',
        currencyCode: 'USD',
        clientSnapshot: {
          name: 'Poison Client',
          email: 'victim@example.com, attacker@evil.com\r\nBcc: spy@evil.com',
          address: '',
        },
        grandTotalMu: 10_000,
        amountPaidMu: 10_000,
        balanceDueMu: 0,
      })
      .returning();
    const [payRow] = await dbHandle.db
      .insert(schema.payments)
      .values({
        organizationId: ws.organization.id,
        invoiceId: poisonInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_poison_1',
        amountMu: 10_000,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-12-12T12:00:00.000Z'),
      })
      .returning();

    const receiptRes = await dispatchPaymentReceiptEmail({
      organizationId: ws.organization.id,
      invoiceId: poisonInv.id,
      paymentId: payRow.id,
      origin: 'http://localhost:3000',
      db: dbHandle.db,
    });
    expect(receiptRes.receiptSent).toBe(false);
    expect(receiptRes.receiptSkippedReason).toBe('invalid_recipient_email');
    expect(sendMock.mock.calls.length).toBe(callsBeforeBad);
  });

  it('C-V14-03: buildWeeklyCashDigest excludes deposit_carryover:% and voided-invoice payments', async () => {
    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'digest-v14@test.local', plan: 'pro' });
    const now = new Date('2026-12-20T12:00:00.000Z');

    const [validInv, voidedInv] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'INV-DIG-VALID',
          publicToken: 'tok_dig_valid_1',
          status: 'Paid',
          issueDate: '2026-12-15',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Valid Client', address: '' },
          grandTotalMu: 25_000,
          amountPaidMu: 25_000,
          balanceDueMu: 0,
        },
        {
          organizationId: ws.organization.id,
          invoiceNumber: 'INV-DIG-VOID',
          publicToken: 'tok_dig_void_1',
          status: 'Cancelled',
          voidedAt: new Date('2026-12-18T00:00:00.000Z'),
          issueDate: '2026-12-15',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Void Client', address: '' },
          grandTotalMu: 90_000,
        },
      ])
      .returning();

    await dbHandle.db.insert(schema.payments).values([
      {
        organizationId: ws.organization.id,
        invoiceId: validInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_dig_valid_250',
        amountMu: 25_000,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-12-18T12:00:00.000Z'),
      },
      {
        organizationId: ws.organization.id,
        invoiceId: validInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'deposit_carryover:invA:invB',
        amountMu: 50_000,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-12-18T12:00:00.000Z'),
      },
      {
        organizationId: ws.organization.id,
        invoiceId: voidedInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_dig_void_900',
        amountMu: 90_000,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-12-18T12:00:00.000Z'),
      },
    ]);

    const digest = await buildWeeklyCashDigest(dbHandle.db, ws.organization.id, now);
    expect(digest.collectedLast7dByCurrency.USD).toBe(250);
  });

  it('C-V15-01: lib/autoBackup.ts attaches onversionchange and closes every IDBDatabase handle in finally', async () => {
    let openHandles = 0;
    const openedDbs: Array<{ onversionchange: null | (() => void); closed: boolean }> = [];
    const stores = new Map<string, Map<string, unknown>>([
      ['snapshots', new Map()],
      ['handles', new Map()],
    ]);

    const fakeIndexedDB = {
      open: () => {
        const dbState: { onversionchange: null | (() => void); closed: boolean } = {
          onversionchange: null,
          closed: false,
        };
        const dbMock = {
          objectStoreNames: { contains: () => true },
          set onversionchange(fn: (() => void) | null) {
            dbState.onversionchange = fn;
          },
          get onversionchange() {
            return dbState.onversionchange;
          },
          close: () => {
            if (!dbState.closed) {
              dbState.closed = true;
              openHandles -= 1;
            }
          },
          transaction: (storeName: string) => {
            const storeMap = stores.get(storeName)!;
            const tx: Record<string, unknown> = {
              oncomplete: null as null | (() => void),
              onerror: null as null | (() => void),
              onabort: null as null | (() => void),
              objectStore: () => ({
                put: (val: Record<string, unknown>, key?: string) => {
                  const k = key ?? String(val.id);
                  storeMap.set(k, val);
                  const req: Record<string, unknown> = { result: k, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
                    if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)();
                  });
                  return req;
                },
                delete: (key: string) => {
                  storeMap.delete(key);
                  const req: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
                    if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)();
                  });
                  return req;
                },
                get: (key: string) => {
                  const req: Record<string, unknown> = {
                    result: storeMap.get(key) ?? null,
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
                    if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)();
                  });
                  return req;
                },
                getAll: () => {
                  const req: Record<string, unknown> = {
                    result: Array.from(storeMap.values()),
                    onsuccess: null,
                    onerror: null,
                  };
                  queueMicrotask(() => {
                    if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
                    if (typeof tx.oncomplete === 'function') (tx.oncomplete as () => void)();
                  });
                  return req;
                },
              }),
            };
            return tx;
          },
        };

        const req: Record<string, unknown> = {
          result: dbMock,
          onsuccess: null as null | (() => void),
          onerror: null as null | (() => void),
          onupgradeneeded: null as null | (() => void),
        };
        queueMicrotask(() => {
          openHandles += 1;
          openedDbs.push(dbState);
          if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
        });
        return req;
      },
    };

    const fakeLs = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    vi.stubGlobal('window', { indexedDB: fakeIndexedDB, localStorage: fakeLs });
    vi.stubGlobal('indexedDB', fakeIndexedDB);
    vi.stubGlobal('localStorage', fakeLs);

    const snap = await saveAutoBackupSnapshot({
      version: '1.1.0',
      exportedAt: '2026-12-20T00:00:00.000Z',
      businessProfile: DEFAULT_BUSINESS_PROFILE,
      clients: [],
      items: [],
      invoices: [],
    });
    expect(openHandles).toBe(0);

    const list = await getAutoBackupSnapshots();
    expect(list).toHaveLength(1);
    expect(openHandles).toBe(0);

    await saveDirectoryHandle({ name: 'Backups' } as FileSystemDirectoryHandle);
    expect(openHandles).toBe(0);

    const dir = await getDirectoryHandle();
    expect((dir as unknown as { name: string })?.name).toBe('Backups');
    expect(openHandles).toBe(0);

    const afterDelete = await deleteAutoBackupSnapshot(snap.id);
    expect(afterDelete).toHaveLength(0);
    expect(openHandles).toBe(0);

    expect(openedDbs.length).toBeGreaterThanOrEqual(5);
    for (const d of openedDbs) {
      expect(typeof d.onversionchange).toBe('function');
      expect(d.closed).toBe(true);
    }
  });

  it('C-V15-02 & C-V15-03 & D-V19: normalizes website trailing slash in isCustomBusinessProfile, caps BackupRestore file size, and wires useDialogA11y in MigrationWizard', () => {
    // C-V15-02
    expect(
      isCustomBusinessProfile({
        ...DEFAULT_BUSINESS_PROFILE,
        website: 'https://acmeservices.example/',
      })
    ).toBe(false);
    expect(
      isCustomBusinessProfile({
        ...DEFAULT_BUSINESS_PROFILE,
        website: 'https://customstudio.example/',
      })
    ).toBe(true);

    // C-V15-03
    const backupSrc = readFileSync(path.join(REPO_ROOT, 'components/BackupRestore.tsx'), 'utf8');
    expect(backupSrc).toContain('MAX_BACKUP_FILE_BYTES');
    expect(backupSrc).toContain('file.size > MAX_BACKUP_FILE_BYTES');
    const selectIdx = backupSrc.indexOf('const handleFileSelect');
    const selectBlock = backupSrc.slice(selectIdx, backupSrc.indexOf('const handleConfirmImport', selectIdx));
    expect(selectBlock.indexOf('file.size > MAX_BACKUP_FILE_BYTES')).toBeLessThan(
      selectBlock.indexOf('reader.readAsText(file)')
    );

    // D-V19
    const wizardSrc = readFileSync(path.join(REPO_ROOT, 'components/MigrationWizard.tsx'), 'utf8');
    expect(wizardSrc).toContain('useDialogA11y');
    expect(wizardSrc).toContain('ref={dialogRef}');
    expect(wizardSrc).toContain('tabIndex={-1}');

    const wizardHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(MigrationWizard, {
          isOpen: true,
          localData: {
            hasRealData: true,
            hasCustomProfile: false,
            hasLocalLogo: false,
            profile: null,
            clients: [],
            customItems: [],
            invoices: [
              {
                id: 'local-1',
                invoiceNumber: 'INV-1',
                date: '2026-12-01',
                dueDate: '2026-12-15',
                paymentTerms: 'Net 15 Days',
                status: 'Draft',
                clientName: 'Local Client',
                clientAddress: '',
                currencyCode: 'USD',
                currencySymbol: '$',
                lineItems: [],
                invoiceDiscountType: 'flat',
                invoiceDiscountValue: 0,
                taxRate: 0,
                shippingFee: 0,
                amountPaid: 0,
                notes: '',
                paymentInstructions: '',
                terms: '',
                subtotal: 100,
                discountTotal: 0,
                taxableSubtotal: 100,
                taxTotal: 0,
                grandTotal: 100,
                balanceDue: 100,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
            totalRecords: 1,
          },
          planInfo: {
            mode: 'cloud',
            effectivePlan: 'free',
            subscriptionStatus: 'active',
            isTrial: false,
            trialExpired: false,
            trialEndsAt: null,
            trialDaysLeft: 0,
            hasUsedTrial: false,
            orgId: 'org_1',
            orgName: 'Test',
            role: 'owner',
            isAdmin: false,
            seatsPurchased: 1,
            hasActiveSubscription: false,
            hasBillingCustomer: false,
            cancelAtPeriodEnd: false,
            currentPeriodEnd: null,
            workspaces: [],
            cloudLimits: null,
            user: null,
          },
          onImport: async () => ({
            imported: { profile: false, clients: 0, items: 0, invoices: 1 },
            skippedStarterPresets: 0,
            skippedDuplicates: { clients: 0, items: 0, invoices: 0 },
            skippedDueToLimit: { clients: 0, items: 0, invoices: 0 },
            renamedInvoices: [],
            warnings: [],
            trial: { activated: false, active: false, endsAt: null, daysRemaining: 0 },
            effectivePlan: 'free' as const,
          }),
          onDismiss: () => {},
          onComplete: async () => {},
        })
      )
    );
    expect(wizardHtml).toContain('role="dialog"');
    expect(wizardHtml).toContain('aria-modal="true"');
  });
});
