import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as PUBLIC_CHECKOUT_POST } from '../../app/api/i/[token]/checkout/route';
import { POST as PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { StripeConnectProvider } from '../adapters/paymentProvider';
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

describe('R2b Milestone 4: Migration 0007, Retired Stripe Connect Guard & Auto-Emailed Payment Receipts', () => {
  let dbHandle: TestDbHandle | null = null;
  const origStripeKey = process.env.STRIPE_SECRET_KEY;
  const origStripeWebhook = process.env.STRIPE_WEBHOOK_SECRET;

  beforeEach(() => {
    resetRateLimitStoreForTests();
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    if (origStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = origStripeKey;
    if (origStripeWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = origStripeWebhook;
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('applies migration 0007, rolls back via 0007.down.sql preserving existing data, and re-applies cleanly', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'mig0007@test.local', plan: 'pro' });
    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: org.organization.id,
        name: 'Keep Client 0007',
        statementToken: 'stmt_keep_0007_abcdefg',
      })
      .returning();

    const [inv1, inv2] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: org.organization.id,
          createdByUserId: org.user.id,
          clientId: client.id,
          invoiceNumber: 'INV-0007-A',
          publicToken: 'tok_0007_a_abcdefghij',
          status: 'Sent',
          issueDate: '2026-12-24',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Keep Client 0007', address: '' },
          grandTotalMu: 20000,
          balanceDueMu: 20000,
        },
        {
          organizationId: org.organization.id,
          createdByUserId: org.user.id,
          clientId: client.id,
          invoiceNumber: 'INV-0007-B',
          publicToken: 'tok_0007_b_abcdefghij',
          status: 'Sent',
          issueDate: '2026-12-24',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Keep Client 0007', address: '' },
          grandTotalMu: 30000,
          balanceDueMu: 30000,
        },
      ])
      .returning();

    // Verify 3-column partial unique index allows same (provider, providerPaymentId) across multiple invoices
    await dbHandle.db.insert(schema.payments).values([
      {
        organizationId: org.organization.id,
        invoiceId: inv1.id,
        provider: 'stripe_connect',
        providerPaymentId: 'pi_shared_stmt_0007',
        idempotencyKey: 'k_stmt_a',
        amountMu: 20000,
        currencyCode: 'USD',
      },
      {
        organizationId: org.organization.id,
        invoiceId: inv2.id,
        provider: 'stripe_connect',
        providerPaymentId: 'pi_shared_stmt_0007',
        idempotencyKey: 'k_stmt_b',
        amountMu: 30000,
        currencyCode: 'USD',
      },
    ]);

    const downSql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/rollback/0007_r2b_invoice2go_parity.down.sql'),
      'utf8'
    );
    // Clean duplicate providerPaymentId rows before restoring 2-col unique index (simulating pre-0007 data)
    await dbHandle.db.delete(schema.payments).where(eq(schema.payments.invoiceId, inv2.id));
    await dbHandle.client.exec(downSql);

    const droppedTable = await dbHandle.client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'invoice_attachments'`
    );
    expect(droppedTable.rows).toHaveLength(0);

    const droppedCols = await dbHandle.client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE column_name IN ('stripe_connect_account_id', 'statement_token', 'estimate_signature_type', 'estimate_signed_ip_hash')`
    );
    expect(droppedCols.rows).toHaveLength(0);

    // Existing client & invoice data preserved cleanly
    const keptInvoices = await dbHandle.client.query<{ invoice_number: string }>(
      `SELECT invoice_number FROM invoices WHERE client_id = $1 ORDER BY invoice_number`,
      [client.id]
    );
    expect(keptInvoices.rows.map((r) => r.invoice_number)).toEqual(['INV-0007-A', 'INV-0007-B']);

    // Re-apply 0007 up cleanly
    const upSql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/0007_r2b_invoice2go_parity.sql'),
      'utf8'
    );
    for (const stmt of upSql.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed) await dbHandle.client.exec(trimmed);
    }

    const restoredTable = await dbHandle.client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'invoice_attachments'`
    );
    expect(restoredTable.rows).toHaveLength(1);
  });

  it('fails closed with 503 billing_unavailable when StripeConnectProvider is unconfigured', async () => {
    const provider = new StripeConnectProvider();
    expect(provider.isConfigured()).toBe(false);

    await expect(
      provider.createCheckoutSession({
        invoiceId: 'inv_1',
        invoiceNumber: 'INV-1',
        amountMu: 5000,
        currencyCode: 'USD',
        connectedAccountId: 'acct_123',
        successUrl: 'https://www.egretbill.com/i/tok?pay=success',
        cancelUrl: 'https://www.egretbill.com/i/tok?pay=cancel',
      })
    ).rejects.toMatchObject({ status: 503, code: 'billing_unavailable' });

    await expect(provider.fetchPaymentStatus('pi_123')).rejects.toMatchObject({
      status: 503,
      code: 'billing_unavailable',
    });
  });

  it('returns 410 payment_method_retired for provider=stripe_connect and succeeds at 0% fee for byo_link on /api/i/[token]/checkout', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'byo-chk@test.local', plan: 'pro' });
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        createdByUserId: org.user.id,
        invoiceNumber: 'INV-CHK-BYO',
        publicToken: 'tok_chk_byo_abcdefghij',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'US Buyer', email: 'us@buyer.test', address: '' },
        grandTotalMu: 15000,
        amountPaidMu: 0,
        balanceDueMu: 15000,
        paymentLink: 'https://paypal.me/seller/150',
      })
      .returning();

    const retiredRes = await PUBLIC_CHECKOUT_POST(
      jsonReq(`http://localhost:3000/api/i/${inv.publicToken}/checkout`, 'POST', {
        provider: 'stripe_connect',
      }),
      { params: Promise.resolve({ token: inv.publicToken }) }
    );
    expect(retiredRes.status).toBe(410);
    expect((await retiredRes.json()).error).toBe('payment_method_retired');

    const byoRes = await PUBLIC_CHECKOUT_POST(
      jsonReq(`http://localhost:3000/api/i/${inv.publicToken}/checkout`, 'POST', {
        provider: 'byo_link',
      }),
      { params: Promise.resolve({ token: inv.publicToken }) }
    );
    expect(byoRes.status).toBe(200);
    expect(await byoRes.json()).toEqual({
      provider: 'byo_link',
      url: 'https://paypal.me/seller/150',
      sessionId: null,
      feePercent: 0,
    });
  });

  it('triggers auto-emailed receipts on manual payments, falls back gracefully to HTML when PDF fails, dedupes via notifications, and preserves receiptSkippedReason', async () => {
    dbHandle = await createTestDb();
    const proOrg = await seedWorkspace(dbHandle.db, { email: 'rcpt-pro@test.local', plan: 'pro' });
    const freeOrg = await seedWorkspace(dbHandle.db, { email: 'rcpt-free@test.local', plan: 'free' });

    const [proInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: proOrg.organization.id,
        createdByUserId: proOrg.user.id,
        invoiceNumber: 'INV-RCPT-1',
        publicToken: 'tok_rcpt_1_abcdefghij',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Receipt Client', email: 'rcpt@client.test', address: '' },
        grandTotalMu: 40000,
        balanceDueMu: 40000,
      })
      .returning();

    const [freeInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: freeOrg.organization.id,
        createdByUserId: freeOrg.user.id,
        invoiceNumber: 'INV-RCPT-FREE',
        publicToken: 'tok_rcpt_free_abcdefgh',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-24',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Free Client', email: 'free@client.test', address: '' },
        grandTotalMu: 10000,
        balanceDueMu: 10000,
      })
      .returning();

    // Free plan preserves receiptSkippedReason = 'plan_required'
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(freeOrg);
    const freePay = await (
      await PAYMENTS_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${freeInv.id}/payments`, 'POST', {
          amount: 50,
          idempotencyKey: 'rcpt-free-1',
        }),
        { params: Promise.resolve({ id: freeInv.id }) }
      )
    ).json();
    expect(freePay.receiptSent).toBe(false);
    expect(freePay.receiptSkippedReason).toBe('plan_required');

    // Mock Receipt PDF failure -> falls back cleanly to HTML-only receipt!
    const receiptPdfMod = await import('../pdf/ReceiptDocument');
    vi.spyOn(receiptPdfMod, 'renderPaymentReceiptPdf').mockRejectedValueOnce(
      new Error('Simulated font failure')
    );
    const emailSpy = vi
      .spyOn(emailMod, 'sendPaymentReceiptEmail')
      .mockResolvedValue({ delivered: true, skipped: false, id: 'rcpt_html_fallback' });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(proOrg);
    const payRes = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${proInv.id}/payments`, 'POST', {
        amount: 200,
        idempotencyKey: 'rcpt-fallback-1',
      }),
      { params: Promise.resolve({ id: proInv.id }) }
    );
    expect(payRes.status).toBe(201);
    const payBody = await payRes.json();
    expect(payBody.receiptSent).toBe(true);
    expect(payBody.receiptSkippedReason).toBeNull();
    expect(emailSpy).toHaveBeenCalledTimes(1);
    expect(emailSpy.mock.calls[0][0].pdfBuffer).toBeUndefined();

    // Atomic notifications dedupe (`pay_receipt:<paymentId>`) blocks double-send even if receiptSentAt were cleared
    const paymentId = payBody.payment.id as string;
    const [notif] = await dbHandle.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.dedupeKey, `pay_receipt:${paymentId}`));
    expect(notif).toBeTruthy();
    expect(notif.status).toBe('sent');

    await dbHandle.db
      .update(schema.payments)
      .set({ receiptSentAt: null })
      .where(eq(schema.payments.id, paymentId));

    const replayDispatch = await dispatchPaymentReceiptEmail({
      organizationId: proOrg.organization.id,
      invoiceId: proInv.id,
      paymentId,
      origin: 'http://localhost:3000',
      db: dbHandle.db,
    });
    expect(replayDispatch.receiptSent).toBe(false);
    expect(replayDispatch.receiptSkippedReason).toBe('already_claimed');
    expect(emailSpy).toHaveBeenCalledTimes(1);
  });
});
