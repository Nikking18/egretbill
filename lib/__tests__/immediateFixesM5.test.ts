import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as STATEMENT_CHECKOUT_POST } from '../../app/api/s/[token]/checkout/route';
import { POST as PAYMENT_SENT_POST } from '../../app/api/s/[token]/payment-sent/route';
import { PUT as PROFILE_PUT } from '../../app/api/v1/profile/route';
import PublicStatementPage from '../../app/s/[token]/page';
import { BusinessSettings } from '../../components/BusinessSettings';
import { ClientHubPayBalanceCard } from '../../components/ClientHubPayBalanceCard';
import { StatementPaymentSettingsCard } from '../../components/StatementPaymentSettingsCard';
import { LanguageProvider } from '../i18n/LanguageContext';
import { GUEST_PLAN_INFO, type WorkspacePlanInfo } from '../repo/types';
import {
  signStatementAction,
  verifyStatementActionSig,
} from '../server/clientActions';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { loadPublicStatementByToken } from '../server/statements';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Milestone M5: Client Hub Payment Guidance (R4 Full Stack)', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('signs and verifies statement action tokens using timing-safe HMAC and rejects invalid/expired tokens', () => {
    const token = 'stmt_action_token_1234567890';
    const nowMs = 1_800_000_000_000;
    const signed = signStatementAction(token, 'payment_sent', nowMs, 3600);
    const [exp, mac] = signed.split('.');

    expect(verifyStatementActionSig(token, 'payment_sent', signed, undefined, nowMs + 1000)).toBe(
      true
    );
    expect(verifyStatementActionSig(token, 'payment_sent', signed, exp, nowMs + 1000)).toBe(true);
    expect(verifyStatementActionSig(token, 'payment_sent', mac, exp, nowMs + 1000)).toBe(true);
    expect(
      verifyStatementActionSig(token, 'payment_sent', mac, Number(exp), nowMs + 1000)
    ).toBe(true);

    // Expired
    expect(
      verifyStatementActionSig(token, 'payment_sent', signed, exp, nowMs + 3_600_000)
    ).toBe(false);
    // Wrong statement token
    expect(
      verifyStatementActionSig('stmt_other_token_1234567890', 'payment_sent', signed, exp, nowMs)
    ).toBe(false);
    // Tampered MAC
    const badMac = `${exp}.${mac.slice(0, -1)}${mac.endsWith('a') ? 'b' : 'a'}`;
    expect(verifyStatementActionSig(token, 'payment_sent', badMac, exp, nowMs)).toBe(false);
    // Mismatched explicitExp
    expect(
      verifyStatementActionSig(token, 'payment_sent', signed, String(Number(exp) + 1), nowMs)
    ).toBe(false);
    // Missing sig
    expect(verifyStatementActionSig(token, 'payment_sent', '', exp, nowMs)).toBe(false);
  });

  it('renders StatementPaymentSettingsCard under Default Payment Link in BusinessSettings and persists via PUT /api/v1/profile', async () => {
    const cardHtml = renderToStaticMarkup(
      React.createElement(StatementPaymentSettingsCard, {
        value: '',
        onChange: () => {},
      })
    );
    expect(cardHtml).toContain('Statement Payment Instructions (Interac, Zelle, or US Bank ACH)');
    expect(cardHtml).toContain('Interac e-Transfer');
    expect(cardHtml).toContain('Zelle');
    expect(cardHtml).toContain('US Bank Transfer (ACH)');
    expect(cardHtml).not.toMatch(/stripe/i);

    const proPlanInfo: WorkspacePlanInfo = {
      ...GUEST_PLAN_INFO,
      mode: 'cloud',
      effectivePlan: 'pro',
      role: 'owner',
    };
    const bizHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(BusinessSettings, {
          profile: {
            ...DEFAULT_BUSINESS_PROFILE,
            defaultPaymentLink: 'https://paypal.me/egretstudio',
            defaultPaymentInstructions: 'Interac: pay@egretstudio.test',
          },
          mode: 'cloud',
          planInfo: proPlanInfo,
          onSaveProfile: async () => ({}),
          onClearProfile: async () => ({}),
        })
      )
    );
    const linkIdx = bizHtml.indexOf('Default Payment Link (Optional)');
    const instrIdx = bizHtml.indexOf('Statement Payment Instructions (Interac, Zelle, or US Bank ACH)');
    expect(linkIdx).toBeGreaterThan(-1);
    expect(instrIdx).toBeGreaterThan(linkIdx);
    expect(bizHtml).toContain('Interac: pay@egretstudio.test');
    expect(bizHtml).not.toMatch(/stripe/i);

    dbHandle = await createTestDb();
    const pro = await seedWorkspace(dbHandle.db, {
      email: 'owner@studio.test',
      name: 'Studio Owner',
      plan: 'pro',
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(pro);
    const putRes = await PROFILE_PUT(
      jsonReq('http://localhost:3000/api/v1/profile', 'PUT', {
        name: 'Studio LLC',
        ownerName: 'Studio Owner',
        email: 'owner@studio.test',
        defaultPaymentLink: 'https://wise.com/pay/studio',
        defaultPaymentInstructions: 'Interac e-Transfer:\u0000\nSend to: pay@studio.test',
      })
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      profile: { defaultPaymentLink: string; defaultPaymentInstructions: string };
    };
    expect(putBody.profile.defaultPaymentLink).toBe('https://wise.com/pay/studio');
    expect(putBody.profile.defaultPaymentInstructions).toBe(
      'Interac e-Transfer:\nSend to: pay@studio.test'
    );
  });

  it('gates statementPaymentLink & statementPaymentInstructions by clientHub entitlement, preserves test invariants, and supports statementPaymentLink checkout fallback', async () => {
    dbHandle = await createTestDb();

    // 1. Pro workspace with defaultPaymentLink + defaultPaymentInstructions
    const pro = await seedWorkspace(dbHandle.db, {
      email: 'pro-hub@studio.test',
      name: 'Pro Studio',
      plan: 'pro',
    });
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({
        name: 'Pro Studio LLC',
        defaultPaymentLink: 'https://wise.com/pay/prostudio',
        defaultPaymentInstructions: 'Zelle: pay@prostudio.test\nMemo: Invoice #',
      })
      .where(eq(schema.businessProfiles.organizationId, pro.organization.id));

    const [proClient] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: pro.organization.id,
        name: 'Northwind Corp',
        email: 'ap@northwind.test',
        statementToken: 'stmt_pro_guidance_token_123456',
      })
      .returning();

    await dbHandle.db.insert(schema.invoices).values([
      {
        organizationId: pro.organization.id,
        clientId: proClient.id,
        invoiceNumber: 'INV-M5-1',
        publicToken: 'tok_m5_1_abcdefghij',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-10',
        dueDate: '2026-12-25',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Northwind Corp', address: '' },
        grandTotalMu: 15000,
        balanceDueMu: 15000,
      },
      {
        organizationId: pro.organization.id,
        clientId: proClient.id,
        invoiceNumber: 'INV-M5-2',
        publicToken: 'tok_m5_2_abcdefghij',
        status: 'Overdue',
        sentAt: new Date(),
        issueDate: '2026-12-12',
        dueDate: '2026-12-20',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Northwind Corp', address: '' },
        grandTotalMu: 25000,
        balanceDueMu: 25000,
      },
    ]);

    const proBundle = await loadPublicStatementByToken('stmt_pro_guidance_token_123456');
    expect(proBundle).not.toBeNull();
    // Critical test invariants preserved:
    expect(proBundle!.profile.defaultPaymentLink).toBe('');
    expect(proBundle!.profile.defaultPaymentInstructions).toBeUndefined();
    expect(proBundle!.onlinePayEnabled).toBe(false);
    // Statement-scoped fields populated for Pro:
    expect(proBundle!.statementPaymentLink).toBe('https://wise.com/pay/prostudio');
    expect(proBundle!.statementPaymentInstructions).toBe(
      'Zelle: pay@prostudio.test\nMemo: Invoice #'
    );

    // Multi-invoice checkout falls back to statementPaymentLink at 0% fee
    const fallbackRes = await STATEMENT_CHECKOUT_POST(
      jsonReq('http://localhost:3000/api/s/stmt_pro_guidance_token_123456/checkout', 'POST', {
        currencyCode: 'USD',
      }),
      { params: Promise.resolve({ token: 'stmt_pro_guidance_token_123456' }) }
    );
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toMatchObject({
      provider: 'byo_link',
      url: 'https://wise.com/pay/prostudio',
      feePercent: 0,
    });

    // Retired stripe_connect still returns 410
    const retiredRes = await STATEMENT_CHECKOUT_POST(
      jsonReq('http://localhost:3000/api/s/stmt_pro_guidance_token_123456/checkout', 'POST', {
        currencyCode: 'USD',
        provider: 'stripe_connect',
      }),
      { params: Promise.resolve({ token: 'stmt_pro_guidance_token_123456' }) }
    );
    expect(retiredRes.status).toBe(410);

    // Public statement SSR renders header anchor + ClientHubPayBalanceCard
    const pageHtml = renderToStaticMarkup(
      await PublicStatementPage({
        params: Promise.resolve({ token: 'stmt_pro_guidance_token_123456' }),
      })
    );
    expect(pageHtml).toContain('href="#pay-open-balance"');
    expect(pageHtml).toContain('id="pay-open-balance"');
    expect(pageHtml).toContain('Pay Full Open Balance');
    expect(pageHtml).toContain('https://wise.com/pay/prostudio');
    expect(pageHtml).toContain('0% EgretBill fee');
    expect(pageHtml).toContain('Copy Instructions');
    expect(pageHtml).toContain('Zelle: pay@prostudio.test');
    expect(pageHtml).toContain('I&#x27;ve Sent Payment');

    // 2. Free workspace gates statementPaymentLink & statementPaymentInstructions
    const free = await seedWorkspace(dbHandle.db, {
      email: 'free-hub@studio.test',
      name: 'Free Studio',
      plan: 'free',
    });
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({
        defaultPaymentLink: 'https://wise.com/pay/freestudio',
        defaultPaymentInstructions: 'ACH: 12345',
      })
      .where(eq(schema.businessProfiles.organizationId, free.organization.id));

    const [freeClient] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: free.organization.id,
        name: 'Free Client',
        email: 'ap@free.test',
        statementToken: 'stmt_free_gated_token_123456',
      })
      .returning();

    await dbHandle.db.insert(schema.invoices).values({
      organizationId: free.organization.id,
      clientId: freeClient.id,
      invoiceNumber: 'INV-FREE-1',
      publicToken: 'tok_free_1_abcdefghij',
      status: 'Sent',
      sentAt: new Date(),
      issueDate: '2026-12-10',
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'Free Client', address: '' },
      grandTotalMu: 10000,
      balanceDueMu: 10000,
    });

    const freeBundle = await loadPublicStatementByToken('stmt_free_gated_token_123456');
    expect(freeBundle).not.toBeNull();
    expect(freeBundle!.statementPaymentLink).toBe('');
    expect(freeBundle!.statementPaymentInstructions).toBe('');

    const noLinkRes = await STATEMENT_CHECKOUT_POST(
      jsonReq('http://localhost:3000/api/s/stmt_free_gated_token_123456/checkout', 'POST', {
        currencyCode: 'USD',
      }),
      { params: Promise.resolve({ token: 'stmt_free_gated_token_123456' }) }
    );
    expect(noLinkRes.status).toBe(503);
  });

  it('enforces same-origin, valid/unexpired HMAC, plan gating, cross-statement invoice check, and rate limits on POST /api/s/[token]/payment-sent while NEVER auto-marking paid', async () => {
    dbHandle = await createTestDb();
    process.env.RESEND_API_KEY = 're_test_m5_123';
    const sendMock = vi.fn().mockResolvedValue({ id: 'email_m5_alert_1' });
    setResendClientForTests({
      emails: { send: sendMock },
    } as unknown as Parameters<typeof setResendClientForTests>[0]);

    const pro = await seedWorkspace(dbHandle.db, {
      email: 'pro-owner@egretbill.test',
      name: 'Owner Pro',
      plan: 'pro',
    });
    const otherOrg = await seedWorkspace(dbHandle.db, {
      email: 'other@egretbill.test',
      name: 'Other Org',
      plan: 'pro',
    });
    const free = await seedWorkspace(dbHandle.db, {
      email: 'free-owner@egretbill.test',
      name: 'Free Owner',
      plan: 'free',
    });

    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: pro.organization.id,
        name: 'Acme Client',
        email: 'billing@acme.test',
        statementToken: 'stmt_paid_claim_token_12345678',
      })
      .returning();

    const [zeroClient] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: pro.organization.id,
        name: 'Zero Balance Client',
        email: 'zero@acme.test',
        statementToken: 'stmt_zero_balance_token_123456',
      })
      .returning();

    const [freeClient] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: free.organization.id,
        name: 'Free Client',
        email: 'free@client.test',
        statementToken: 'stmt_free_paid_claim_123456789',
      })
      .returning();

    const [openInv1, openInv2] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: pro.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-OPEN-1',
          publicToken: 'tok_open_1_1234567890',
          status: 'Overdue',
          sentAt: new Date(),
          issueDate: '2026-12-01',
          dueDate: '2026-12-10',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Acme Client', address: '' },
          grandTotalMu: 30000,
          amountPaidMu: 5000,
          balanceDueMu: 25000,
        },
        {
          organizationId: pro.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-OPEN-2',
          publicToken: 'tok_open_2_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-12',
          dueDate: '2026-12-27',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Acme Client', address: '' },
          grandTotalMu: 10000,
          amountPaidMu: 0,
          balanceDueMu: 10000,
        },
      ])
      .returning();

    const [foreignInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: otherOrg.organization.id,
        invoiceNumber: 'INV-FOREIGN-1',
        publicToken: 'tok_foreign_1234567890',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-12',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Foreign', address: '' },
        grandTotalMu: 50000,
        balanceDueMu: 50000,
      })
      .returning();

    const [freeInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: free.organization.id,
        clientId: freeClient.id,
        invoiceNumber: 'INV-FREE-CLAIM',
        publicToken: 'tok_free_claim_123456789',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-12',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Free Client', address: '' },
        grandTotalMu: 10000,
        balanceDueMu: 10000,
      })
      .returning();
    expect(freeInv.id).toBeTruthy();

    const token = client.statementToken!;
    const validSigned = signStatementAction(token, 'payment_sent');
    const validExp = validSigned.split('.')[0];

    // 1. Cross-origin blocked (403)
    const crossOriginRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan',
          method: 'interac',
          sig: validSigned,
          exp: validExp,
        },
        { origin: 'https://evil.example', 'x-forwarded-for': '203.0.113.10' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(crossOriginRes.status).toBe(403);

    // 2. Free plan blocked (403 plan_required)
    const freeSigned = signStatementAction(freeClient.statementToken!, 'payment_sent');
    const freeRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${freeClient.statementToken}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan',
          method: 'zelle',
          sig: freeSigned,
          exp: freeSigned.split('.')[0],
        },
        { 'x-forwarded-for': '203.0.113.11' }
      ),
      { params: Promise.resolve({ token: freeClient.statementToken! }) }
    );
    expect(freeRes.status).toBe(403);
    expect(((await freeRes.json()) as { error: string }).error).toBe('plan_required');

    // 3. Invalid signature blocked (403)
    const badSigRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan',
          method: 'interac',
          sig: `${validExp}.00000000000000000000000000000000`,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.12' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(badSigRes.status).toBe(403);

    // 4. Expired signature blocked (403)
    const expiredSigned = signStatementAction(
      token,
      'payment_sent',
      Date.now() - 120_000,
      60
    );
    const expiredRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan',
          method: 'ach',
          sig: expiredSigned,
          exp: expiredSigned.split('.')[0],
        },
        { 'x-forwarded-for': '203.0.113.13' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(expiredRes.status).toBe(403);

    // 5. Cross-statement invoiceId blocked (404)
    const crossInvRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan',
          method: 'ach',
          invoiceId: foreignInv.id,
          sig: validSigned,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.14' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(crossInvRes.status).toBe(404);

    // 6. Zero open balance blocked (409)
    const zeroSigned = signStatementAction(zeroClient.statementToken!, 'payment_sent');
    const zeroRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${zeroClient.statementToken}/payment-sent`,
        'POST',
        {
          senderName: 'Zero',
          method: 'zelle',
          sig: zeroSigned,
          exp: zeroSigned.split('.')[0],
        },
        { 'x-forwarded-for': '203.0.113.15' }
      ),
      { params: Promise.resolve({ token: zeroClient.statementToken! }) }
    );
    expect(zeroRes.status).toBe(409);

    // 7a. Single-invoice payment-sent claim (invoiceId provided) snoozes ONLY that invoice, sets status='snoozed' & autoRemindersPaused=false, logs thread/audit/notification, sends email, NEVER marks paid
    const okRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan AP',
          senderEmail: 'jordan@acme.test',
          method: 'interac',
          amountNote: '$250.00',
          reference: 'INT-998877',
          note: 'Sent e-Transfer for INV-OPEN-1.',
          invoiceId: openInv1.id,
          sig: validSigned,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.20' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      pausedInvoiceCount: number;
      snoozedUntil: string;
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.pausedInvoiceCount).toBe(1);
    expect(okJson.snoozedUntil).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Verify invoices were NOT marked Paid, balances NOT reduced, and ONLY openInv1 was snoozed
    const afterInvoices = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.clientId, client.id));
    expect(afterInvoices).toHaveLength(2);
    for (const inv of afterInvoices) {
      expect(inv.status).not.toBe('Paid');
    }
    const inv1After = afterInvoices.find((i) => i.id === openInv1.id)!;
    const inv2After = afterInvoices.find((i) => i.id === openInv2.id)!;
    expect(inv1After.status).toBe('Overdue');
    expect(inv1After.amountPaidMu).toBe(5000);
    expect(inv1After.balanceDueMu).toBe(25000);
    expect(inv1After.reminderSnoozedUntil).toBe(okJson.snoozedUntil);
    expect(inv2After.status).toBe('Sent');
    expect(inv2After.amountPaidMu).toBe(0);
    expect(inv2After.balanceDueMu).toBe(10000);
    expect(inv2After.reminderSnoozedUntil).toBeNull();

    // Verify NO rows were inserted into payments
    const paymentRows = await dbHandle.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.organizationId, pro.organization.id));
    expect(paymentRows).toHaveLength(0);

    // Verify AR inbox thread & message (14-day expiring pause: status='snoozed', autoRemindersPaused=false)
    const threads = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.organizationId, pro.organization.id));
    expect(threads).toHaveLength(1);
    expect(threads[0].status).toBe('snoozed');
    expect(threads[0].lastIntent).toBe('payment_sent_claim');
    expect(threads[0].autoRemindersPaused).toBe(false);
    expect(threads[0].pauseReason).toBe('client_reported_payment');
    expect(threads[0].snoozedUntil).toBe(okJson.snoozedUntil);

    const msgs = await dbHandle.db
      .select()
      .from(schema.arThreadMessages)
      .where(eq(schema.arThreadMessages.threadId, threads[0].id));
    expect(msgs).toHaveLength(1);
    expect(msgs[0].direction).toBe('inbound');
    expect(msgs[0].channel).toBe('portal_action');
    expect(msgs[0].intentClassification).toBe('payment_sent_claim');
    expect(msgs[0].sanitizedText).toContain('INT-998877');

    // Verify audit_logs & notifications
    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, pro.organization.id));
    expect(audits.some((a) => a.action === 'client_hub.payment_sent_reported')).toBe(true);

    const notifs = await dbHandle.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.organizationId, pro.organization.id));
    expect(notifs.some((n) => n.eventType === 'client_hub.payment_sent_reported')).toBe(true);

    // Verify Resend email alert sent to owner instructing manual bank verification
    expect(sendMock).toHaveBeenCalledTimes(1);
    const mailPayload = sendMock.mock.calls[0]?.[0] as { to: string; text: string };
    expect(mailPayload.to).toBe('pro-owner@egretbill.test');
    expect(mailPayload.text).toContain('verify receipt in your bank');
    expect(mailPayload.text).toContain('NOT marked any invoice Paid');

    // 7b. Full-balance payment-sent claim (invoiceId omitted) snoozes ALL open invoices (pausedInvoiceCount === 2)
    const fullBalRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan AP',
          senderEmail: 'jordan@acme.test',
          method: 'ach',
          amountNote: '$350.00',
          reference: 'ACH-555111',
          sig: validSigned,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.21' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(fullBalRes.status).toBe(200);
    const fullBalJson = (await fullBalRes.json()) as {
      ok: boolean;
      pausedInvoiceCount: number;
      snoozedUntil: string;
    };
    expect(fullBalJson.ok).toBe(true);
    expect(fullBalJson.pausedInvoiceCount).toBe(2);

    const afterFullInvoices = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.clientId, client.id));
    for (const inv of afterFullInvoices) {
      expect(inv.reminderSnoozedUntil).toBe(fullBalJson.snoozedUntil);
    }
    const [updatedFullThread] = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.invoiceId, openInv2.id));
    expect(updatedFullThread.status).toBe('snoozed');
    expect(updatedFullThread.autoRemindersPaused).toBe(false);

    // 7c. Existing permanent pause & disputed status are preserved
    await dbHandle.db
      .update(schema.arInboxThreads)
      .set({ status: 'disputed', autoRemindersPaused: true })
      .where(eq(schema.arInboxThreads.id, threads[0].id));
    const disputedRes = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan AP',
          method: 'interac',
          invoiceId: openInv1.id,
          sig: validSigned,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.22' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(disputedRes.status).toBe(200);
    const [afterDisputedThread] = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, threads[0].id));
    expect(afterDisputedThread.status).toBe('disputed');
    expect(afterDisputedThread.autoRemindersPaused).toBe(true);

    // 8. Rate limit (limit 5 per 900s per IP): 4 more succeed, 6th from same IP returns 429
    for (let i = 0; i < 4; i += 1) {
      const r = await PAYMENT_SENT_POST(
        jsonReq(
          `http://localhost:3000/api/s/${token}/payment-sent`,
          'POST',
          {
            senderName: 'Jordan AP',
            method: 'interac',
            sig: validSigned,
            exp: validExp,
          },
          { 'x-forwarded-for': '203.0.113.20' }
        ),
        { params: Promise.resolve({ token }) }
      );
      expect(r.status).toBe(200);
    }
    const rateLimited = await PAYMENT_SENT_POST(
      jsonReq(
        `http://localhost:3000/api/s/${token}/payment-sent`,
        'POST',
        {
          senderName: 'Jordan AP',
          method: 'interac',
          sig: validSigned,
          exp: validExp,
        },
        { 'x-forwarded-for': '203.0.113.20' }
      ),
      { params: Promise.resolve({ token }) }
    );
    expect(rateLimited.status).toBe(429);
  });

  it('renders ClientHubPayBalanceCard cleanly with and without statement guidance', () => {
    const htmlWithGuidance = renderToStaticMarkup(
      React.createElement(ClientHubPayBalanceCard, {
        token: 'tok_ui_1234567890123456',
        businessName: 'Studio',
        currencyBuckets: [
          {
            currencyCode: 'USD',
            currencySymbol: '$',
            invoiceCount: 2,
            balanceDue: 450,
            balanceDueMu: 45000,
          },
        ],
        openInvoices: [{ id: 'inv_1', invoiceNumber: 'INV-101' }],
        statementPaymentLink: 'https://paypal.me/studio',
        statementPaymentInstructions: 'Interac: pay@studio.test',
        clientHubEnabled: true,
        paymentSentSig: '1800000000.abcdef1234567890abcdef1234567890',
        paymentSentExp: '1800000000',
      })
    );
    expect(htmlWithGuidance).toContain('Pay Full Open Balance');
    expect(htmlWithGuidance).toContain('https://paypal.me/studio');
    expect(htmlWithGuidance).toContain('Copy Instructions');
    expect(htmlWithGuidance).toContain('I&#x27;ve Sent Payment');

    const htmlNoGuidance = renderToStaticMarkup(
      React.createElement(ClientHubPayBalanceCard, {
        token: 'tok_ui_1234567890123456',
        businessName: 'Studio',
        currencyBuckets: [
          {
            currencyCode: 'USD',
            currencySymbol: '$',
            invoiceCount: 1,
            balanceDue: 100,
            balanceDueMu: 10000,
          },
        ],
        openInvoices: [{ id: 'inv_1', invoiceNumber: 'INV-101' }],
        statementPaymentLink: '',
        statementPaymentInstructions: '',
        clientHubEnabled: true,
        paymentSentSig: '1800000000.abcdef1234567890abcdef1234567890',
        paymentSentExp: '1800000000',
      })
    );
    expect(htmlNoGuidance).not.toContain('Pay Full Open Balance');
    expect(htmlNoGuidance).toContain('I&#x27;ve Sent Payment');
  });
});
