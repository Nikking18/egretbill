import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as PUBLIC_CHECKOUT_POST } from '../../app/api/i/[token]/checkout/route';
import { POST as PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import * as schema from '../server/db/schema';
import * as emailMod from '../server/email';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { dispatchPaymentReceiptEmail } from '../server/receipts';
import * as sessionMod from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(extraHeaders ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('R2b Challenger Probes: Checkout Guards & Payment Receipts', () => {
  let dbHandle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  // REGRESSION: Public checkout endpoint blocks paying estimates/quotes directly
  it('REGRESSION: blocks online checkout on quote/estimate public tokens consistent with PublicInvoicePage', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'est-chk@test.local', plan: 'pro' });

    const [est] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        createdByUserId: org.user.id,
        invoiceNumber: 'EST-CHK-1',
        publicToken: 'tok_est_chk_1234567890',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Est Client', email: 'est@client.test', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: 'Owner',
          email: 'est-chk@test.local',
          phone: '',
          website: '',
          address: '',
          documentType: 'estimate',
        },
        grandTotalMu: 10000,
        balanceDueMu: 10000,
      })
      .returning();

    const res = await PUBLIC_CHECKOUT_POST(
      jsonReq(`http://localhost:3000/api/i/${est.publicToken}/checkout`, 'POST', {
        provider: 'stripe_connect',
      }),
      { params: Promise.resolve({ token: est.publicToken }) }
    );
    expect(res.status).toBe(409);
  });

  it('dedupes concurrent dispatchPaymentReceiptEmail (incl. failed-reclaim), falls back to HTML on PDF error, and honors sendReceipt:false', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'rcpt-chal@test.local', plan: 'pro' });
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        createdByUserId: org.user.id,
        invoiceNumber: 'INV-RCPT-CHAL',
        publicToken: 'tok_rcpt_chal_12345678',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Rcpt Client', email: 'rcpt@client.test', address: '' },
        grandTotalMu: 30000,
        balanceDueMu: 30000,
      })
      .returning();

    const emailSpy = vi
      .spyOn(emailMod, 'sendPaymentReceiptEmail')
      .mockResolvedValue({ delivered: true, skipped: false, id: 'rcpt_conc_1' });

    // sendReceipt: false -> no email & no notifications row; idempotent replay with sendReceipt: true -> still no duplicate
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org);
    const noRcptRes = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/payments`, 'POST', {
        amount: 100,
        sendReceipt: false,
        idempotencyKey: 'chal-no-rcpt-1',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(noRcptRes.status).toBe(201);
    const noRcptBody = await noRcptRes.json();
    expect(noRcptBody.receiptSent).toBe(false);
    expect(noRcptBody.payment.receiptSentAt).toBeNull();

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org);
    const replayRes = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/payments`, 'POST', {
        amount: 100,
        sendReceipt: true,
        idempotencyKey: 'chal-no-rcpt-1',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).replayed).toBe(true);
    expect(emailSpy).not.toHaveBeenCalled();

    // Concurrent 5x Promise.all dispatch for unsent payment -> strictly 1 email sent
    const paymentId = noRcptBody.payment.id as string;
    const concResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        dispatchPaymentReceiptEmail({
          organizationId: org.organization.id,
          invoiceId: inv.id,
          paymentId,
          origin: 'http://localhost:3000',
          db: dbHandle!.db,
        })
      )
    );
    expect(concResults.filter((r) => r.receiptSent)).toHaveLength(1);
    expect(
      concResults.filter((r) => !r.receiptSent && r.receiptSkippedReason === 'already_claimed')
    ).toHaveLength(4);
    expect(emailSpy).toHaveBeenCalledTimes(1);

    // Failed notification reclaim under concurrency + PDF error fallback
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org);
    emailSpy.mockResolvedValueOnce({ delivered: false, skipped: false, id: null });
    const failPayRes = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/payments`, 'POST', {
        amount: 100,
        sendReceipt: true,
        idempotencyKey: 'chal-fail-retry-1',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    const failPayId = (await failPayRes.json()).payment.id as string;

    const receiptPdfMod = await import('../pdf/ReceiptDocument');
    vi.spyOn(receiptPdfMod, 'renderPaymentReceiptPdf').mockRejectedValueOnce(
      new Error('Simulated PDF failure')
    );
    emailSpy.mockResolvedValue({ delivered: true, skipped: false, id: 'rcpt_retry_ok' });

    const retryConc = await Promise.all(
      Array.from({ length: 3 }, () =>
        dispatchPaymentReceiptEmail({
          organizationId: org.organization.id,
          invoiceId: inv.id,
          paymentId: failPayId,
          origin: 'http://localhost:3000',
          db: dbHandle!.db,
        })
      )
    );
    expect(retryConc.filter((r) => r.receiptSent)).toHaveLength(1);
    expect(
      retryConc.filter((r) => !r.receiptSent && r.receiptSkippedReason === 'already_claimed')
    ).toHaveLength(2);
    expect(emailSpy.mock.calls.at(-1)?.[0].pdfBuffer).toBeUndefined();
  });

  // REGRESSION: dispatchPaymentReceiptEmail skips unpaid (pending/failed) payments
  it('REGRESSION: dispatchPaymentReceiptEmail skips payments whose status is not succeeded', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'rcpt-unpaid@test.local', plan: 'pro' });
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        createdByUserId: org.user.id,
        invoiceNumber: 'INV-RCPT-UNPAID',
        publicToken: 'tok_rcpt_unpaid_123456',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Unpaid Client', email: 'unpaid@client.test', address: '' },
        grandTotalMu: 20000,
        balanceDueMu: 20000,
      })
      .returning();

    const emailSpy = vi
      .spyOn(emailMod, 'sendPaymentReceiptEmail')
      .mockResolvedValue({ delivered: true, skipped: false, id: 'rcpt_bad' });

    const [pendingPay] = await dbHandle.db
      .insert(schema.payments)
      .values({
        organizationId: org.organization.id,
        direction: 'inbound',
        invoiceId: inv.id,
        provider: 'stripe_connect',
        providerPaymentId: 'pi_pending_no_rcpt',
        idempotencyKey: 'chal-pending-1',
        amountMu: 10000,
        currencyCode: 'USD',
        method: 'ach',
        status: 'pending',
        evidenceType: 'webhook_verified',
      })
      .returning();

    const res = await dispatchPaymentReceiptEmail({
      organizationId: org.organization.id,
      invoiceId: inv.id,
      paymentId: pendingPay.id,
      origin: 'http://localhost:3000',
      db: dbHandle.db,
    });
    expect(res.receiptSent).toBe(false);
    expect(emailSpy).not.toHaveBeenCalled();
  });
});
