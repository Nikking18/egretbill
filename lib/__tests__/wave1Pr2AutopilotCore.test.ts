import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as CLIENT_ACTION_POST } from '../../app/api/i/[token]/client-action/route';
import { POST as RESEND_WEBHOOK_POST } from '../../app/api/webhooks/resend/route';
import { runArAutomation } from '../server/arAutomation';
import { isSensitiveAuditKey, redactAuditDiff } from '../server/audit';
import {
  buildClientActionLinks,
  verifyClientActionSig,
} from '../server/clientActions';
import * as schema from '../server/db/schema';
import {
  sanitizeInboundEmailHtml,
  sendInvoiceEmail,
  setResendClientForTests,
} from '../server/email';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
  extractSenderAuthStatus,
  handleArInboundEmailReply,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { sendReminderEmail } from '../server/remindersEmail';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function signSvix(
  rawBody: string,
  secret: string,
  svixId: string,
  tsSec = Math.floor(Date.now() / 1000)
): { 'svix-id': string; 'svix-timestamp': string; 'svix-signature': string } {
  const secretBase64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const sig = createHmac('sha256', Buffer.from(secretBase64, 'base64'))
    .update(`${svixId}.${tsSec}.${rawBody}`)
    .digest('base64');
  return {
    'svix-id': svixId,
    'svix-timestamp': String(tsSec),
    'svix-signature': `v1,${sig}`,
  };
}

describe('Wave 1 PR 2: 6 Lean Tables, 1-Click Email Buttons & Deterministic AR Auto-Pause', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };
  const TEST_WH_SECRET = `whsec_${Buffer.from('wave1_pr2_test_secret_32bytes___').toString('base64')}`;

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_WEBHOOK_SECRET = TEST_WH_SECRET;
    process.env.RESEND_API_KEY = 're_test_mock_key';
    delete process.env.DISABLE_AR_CRON;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('applies migration 0010 (6 lean tables + 3 org cols), rolls back cleanly, and re-applies without data loss', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'mig0010@test.local', plan: 'pro' });
    expect(org.organization.autopilotTier).toBe('none');
    expect(org.organization.timezone).toBe('UTC');

    const tablesCheck = await dbHandle.client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN (
        'autopilot_policies', 'autopilot_jobs', 'inbound_drafts',
        'ar_inbox_threads', 'ar_thread_messages', 'agent_actions'
      ) ORDER BY tablename`
    );
    expect(tablesCheck.rows.map((r) => r.tablename)).toEqual([
      'agent_actions',
      'ar_inbox_threads',
      'ar_thread_messages',
      'autopilot_jobs',
      'autopilot_policies',
      'inbound_drafts',
    ]);

    const downSql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/rollback/0010_wave1_autopilot_core.down.sql'),
      'utf8'
    );
    await dbHandle.client.exec(downSql);

    const droppedTables = await dbHandle.client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN (
        'autopilot_policies', 'autopilot_jobs', 'inbound_drafts',
        'ar_inbox_threads', 'ar_thread_messages', 'agent_actions'
      )`
    );
    expect(droppedTables.rows).toHaveLength(0);

    // Existing org row survives rollback intact
    const keptOrg = await dbHandle.client.query<{ id: string }>(
      `SELECT id FROM organization WHERE id = $1`,
      [org.organization.id]
    );
    expect(keptOrg.rows).toHaveLength(1);

    // Re-apply 0010 up cleanly
    const upSql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/0010_wave1_autopilot_core.sql'),
      'utf8'
    );
    for (const stmt of upSql.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed) await dbHandle.client.exec(trimmed);
    }
    const restored = await dbHandle.client.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'agent_actions'`
    );
    expect(restored.rows).toHaveLength(1);
  });

  it('redacts TIN/SSN/EIN/W-9/Plaid/crypto keys in audit logs and exports sanitizeInboundEmailHtml', () => {
    for (const key of [
      'tin',
      'ssn',
      'ein',
      'w9Form',
      'plaid_access_token',
      'plaidAccessToken',
      'ciphertext',
      'dek',
      'encryptedDek',
      'blind_index',
    ]) {
      expect(isSensitiveAuditKey(key), key).toBe(true);
    }
    const redacted = redactAuditDiff({
      tin: '12-3456789',
      ssn: '123-45-6789',
      ein: '98-7654321',
      w9: 'doc_123',
      plaid_access_token: 'access-sandbox-123',
      ciphertext: 'abc',
      dek: 'def',
      blind_index: 'ghi',
      safeField: 'hello',
    }) as Record<string, unknown>;
    expect(redacted.tin).toBe('[REDACTED]');
    expect(redacted.ssn).toBe('[REDACTED]');
    expect(redacted.ein).toBe('[REDACTED]');
    expect(redacted.w9).toBe('[REDACTED]');
    expect(redacted.plaid_access_token).toBe('[REDACTED]');
    expect(redacted.ciphertext).toBe('[REDACTED]');
    expect(redacted.dek).toBe('[REDACTED]');
    expect(redacted.blind_index).toBe('[REDACTED]');
    expect(redacted.safeField).toBe('hello');

    const cleaned = sanitizeInboundEmailHtml(
      '<p>Hi</p><script>alert(1)</script><a href="javascript:evil()">Click</a>'
    );
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('javascript:');
  });

  it('renders signed 1-click Pay/Snooze/W-9/Dispute buttons in both sendInvoiceEmail and sendReminderEmail', async () => {
    const token = 'tok_email_buttons_123456';
    const hostedUrl = `https://www.egretbill.com/i/${token}`;
    const links = buildClientActionLinks(hostedUrl, token);

    const snoozeSig = new URL(links.snoozeUrl).searchParams.get('sig');
    expect(verifyClientActionSig(token, 'snooze', snoozeSig)).toBe(true);
    expect(verifyClientActionSig(token, 'dispute', snoozeSig)).toBe(false);

    const capturedPayloads: Array<Record<string, unknown>> = [];
    setResendClientForTests({
      emails: {
        async send(payload: Record<string, unknown>) {
          capturedPayloads.push(payload);
          return { data: { id: `em_${capturedPayloads.length}` }, error: null, headers: null };
        },
      },
    } as never);

    await sendInvoiceEmail({
      to: 'buyer@client.test',
      replyTo: 'owner@vendor.test',
      businessName: 'Northwind LLC',
      invoiceNumber: 'INV-101',
      amountFormatted: '$500.00',
      dueDateFormatted: '2027-01-15',
      hostedUrl,
      publicToken: token,
      paymentLink: 'https://paypal.me/northwind/500',
      pdfFilename: 'INV-101.pdf',
      pdfBuffer: Buffer.from('%PDF-1.4 test'),
    });

    await sendReminderEmail({
      to: 'buyer@client.test',
      replyTo: 'ar+northwind.0123456789ab@mail.egretbill.com',
      businessName: 'Northwind LLC',
      clientName: 'Alex',
      invoiceNumber: 'INV-101',
      amountFormatted: '$500.00',
      dueDate: '2027-01-15',
      bucket: '+1d',
      hostedUrl,
      publicToken: token,
      paymentLink: 'https://paypal.me/northwind/500',
    });

    expect(capturedPayloads).toHaveLength(2);
    for (const p of capturedPayloads) {
      const html = String(p.html);
      const text = String(p.text);
      expect(html).toContain('Pick a Pay Date');
      expect(html).toContain('Request W-9 / Statement');
      expect(html).toContain('Question / Dispute');
      expect(html).toContain('action=snooze');
      expect(html).toContain('action=w9');
      expect(html).toContain('action=dispute');
      expect(text).toContain('Pick a pay date');
      expect(text).toContain('action=dispute');
    }
  });

  it('handles /api/i/[token]/client-action (snooze, request_w9, dispute) and blocks AR cron reminders', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'actions@test.local', plan: 'pro' });
    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: org.organization.id,
        name: 'Portal Client',
        email: 'portal@client.test',
        statementToken: 'stmt_tok_portal_123456',
      })
      .returning();

    const todayIso = new Date().toISOString().slice(0, 10);
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const nextWeekIso = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

    const [invSnooze, invDispute] = await dbHandle.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: org.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-ACT-1',
          publicToken: 'tok_act_snooze_123456',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: yesterdayIso,
          dueDate: yesterdayIso,
          currencyCode: 'USD',
          clientSnapshot: { name: 'Portal Client', email: 'portal@client.test', address: '' },
          grandTotalMu: 25_000,
          balanceDueMu: 25_000,
        },
        {
          organizationId: org.organization.id,
          clientId: client.id,
          invoiceNumber: 'INV-ACT-2',
          publicToken: 'tok_act_dispute_123456',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: yesterdayIso,
          dueDate: yesterdayIso,
          currencyCode: 'USD',
          clientSnapshot: { name: 'Portal Client', email: 'portal@client.test', address: '' },
          grandTotalMu: 40_000,
          balanceDueMu: 40_000,
        },
      ])
      .returning();

    // Tampered signature rejected with 403
    const badSigRes = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invSnooze.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'snooze', payDate: nextWeekIso, sig: 'deadbeefdeadbeef' }),
      }),
      { params: Promise.resolve({ token: invSnooze.publicToken }) }
    );
    expect(badSigRes.status).toBe(403);

    // Invalid past date rejected with 400
    const pastRes = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invSnooze.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'snooze', payDate: yesterdayIso }),
      }),
      { params: Promise.resolve({ token: invSnooze.publicToken }) }
    );
    expect(pastRes.status).toBe(400);

    // Valid snooze sets reminderSnoozedUntil
    const snoozeLinks = buildClientActionLinks(`https://www.egretbill.com/i/${invSnooze.publicToken}`, invSnooze.publicToken);
    const snoozeSig = new URL(snoozeLinks.snoozeUrl).searchParams.get('sig')!;
    const snoozeRes = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invSnooze.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'snooze', payDate: nextWeekIso, note: 'ACH Friday', sig: snoozeSig }),
      }),
      { params: Promise.resolve({ token: invSnooze.publicToken }) }
    );
    expect(snoozeRes.status).toBe(200);
    const [invAfterSnooze] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invSnooze.id));
    expect(invAfterSnooze.reminderSnoozedUntil).toBe(nextWeekIso);

    // request_w9 returns statement URL immediately
    const w9Res = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invSnooze.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'request_w9', note: 'Need W-9 for AP' }),
      }),
      { params: Promise.resolve({ token: invSnooze.publicToken }) }
    );
    expect(w9Res.status).toBe(200);
    expect(await w9Res.json()).toMatchObject({
      ok: true,
      statementUrl: '/s/stmt_tok_portal_123456',
    });

    // dispute pauses reminders immediately & marks thread disputed
    const disputeRes = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invDispute.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'dispute', reason: 'Line 2 hours seem high.' }),
      }),
      { params: Promise.resolve({ token: invDispute.publicToken }) }
    );
    expect(disputeRes.status).toBe(200);
    const [invAfterDispute] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invDispute.id));
    expect(invAfterDispute.reminderEnabled).toBe(false);

    const disputeThreads = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.invoiceId, invDispute.id));
    expect(disputeThreads[0].status).toBe('disputed');
    expect(disputeThreads[0].autoRemindersPaused).toBe(true);

    // Run AR cron: BOTH snoozed and disputed invoices must send ZERO reminders!
    const sendSpy = vi.fn(async () => ({ data: { id: 'should_not_send' }, error: null, headers: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);
    const arResult = await runArAutomation(new Date(`${todayIso}T13:00:00.000Z`));
    expect(arResult.reminders.sent).toBe(0);
    expect(sendSpy).not.toHaveBeenCalled();

    const actions = await dbHandle.db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.organizationId, org.organization.id));
    expect(actions.map((a) => a.actionType).sort()).toEqual([
      'ar.pause_on_dispute',
      'ar.request_w9_or_statement',
      'ar.snooze_by_client',
    ]);

    // Regression: snooze, request_w9, and follow-up AR email reply must preserve disputed status & autoRemindersPaused
    const snoozeOnDispute = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invDispute.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'snooze', payDate: nextWeekIso }),
      }),
      { params: Promise.resolve({ token: invDispute.publicToken }) }
    );
    expect(snoozeOnDispute.status).toBe(200);
    const w9OnDispute = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${invDispute.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'request_w9', note: 'Need W-9 while disputing' }),
      }),
      { params: Promise.resolve({ token: invDispute.publicToken }) }
    );
    expect(w9OnDispute.status).toBe(200);
    const [disputeThreadAfter] = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.invoiceId, invDispute.id));
    expect(disputeThreadAfter.status).toBe('disputed');
    expect(disputeThreadAfter.autoRemindersPaused).toBe(true);

    const dispSlug = await ensureOrgInboundSlug(dbHandle.db, org.organization.id);
    const dispRouting = parseInboundRoutingAddress([buildOrgInboundAddress('ar', dispSlug)])!;
    await handleArInboundEmailReply(dbHandle.db, {
      routing: dispRouting,
      emailId: 'em_followup_dispute',
      from: 'portal@client.test',
      subject: 'Re: Invoice INV-ACT-2',
      text: 'Following up on my dispute.',
    });
    const [disputeThreadAfterReply] = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.invoiceId, invDispute.id));
    expect(disputeThreadAfterReply.status).toBe('disputed');
    expect(disputeThreadAfterReply.autoRemindersPaused).toBe(true);
    expect(disputeThreadAfterReply.pauseReason).toContain('dispute');
  });

  it('auto-pauses reminders deterministically on signed ar+{slug}.{hmac}@mail.egretbill.com replies and keeps support@ forwarding intact', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, { email: 'reply-org@test.local', plan: 'pro' });
    const slug = await ensureOrgInboundSlug(dbHandle.db, org.organization.id);
    process.env.RESEND_EMAIL_DOMAIN = 'mail.egretbill.com';
    const billAddress = buildOrgInboundAddress('bill', slug);
    expect(billAddress).toMatch(new RegExp(`^bill\\+${slug}\\.[0-9a-f]{12}@egretbill\\.com$`));
    expect(parseInboundRoutingAddress([billAddress])?.kind).toBe('bill');
    expect(
      parseInboundRoutingAddress([billAddress.replace('@egretbill.com', '@mail.egretbill.com')])?.kind
    ).toBe('bill');
    process.env.RESEND_INBOUND_DOMAIN = 'inbound.egretbill.com';
    const overrideBillAddress = buildOrgInboundAddress('bill', slug);
    expect(overrideBillAddress).toMatch(
      new RegExp(`^bill\\+${slug}\\.[0-9a-f]{12}@inbound\\.egretbill\\.com$`)
    );
    expect(parseInboundRoutingAddress([overrideBillAddress])?.kind).toBe('bill');
    delete process.env.RESEND_INBOUND_DOMAIN;
    delete process.env.RESEND_EMAIL_DOMAIN;

    const arAddress = buildOrgInboundAddress('ar', slug);
    expect(arAddress).toMatch(new RegExp(`^ar\\+${slug}\\.[0-9a-f]{12}@egretbill\\.com$`));

    expect(parseInboundRoutingAddress([arAddress])?.kind).toBe('ar');
    expect(parseInboundRoutingAddress([`ar+${slug}.000000000000@mail.egretbill.com`])).toBeNull();
    expect(extractSenderAuthStatus({ 'Authentication-Results': 'mx.example; spf=pass; dkim=pass; dmarc=pass' })).toBe('pass');
    expect(extractSenderAuthStatus({ 'Authentication-Results': 'mx.example; spf=fail' })).toBe('fail');
    expect(extractSenderAuthStatus(undefined)).toBe('unknown');

    const [openInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        invoiceNumber: 'INV-REPLY-77',
        publicToken: 'tok_reply_77_abcdefgh',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: '2026-12-20',
        dueDate: '2026-12-27',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Reply Buyer', email: 'buyer@reply.test', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
        reminderEnabled: true,
      })
      .returning();

    const forwardedEmails: Array<Record<string, unknown>> = [];
    setResendClientForTests({
      emails: {
        receiving: {
          async get(id: string) {
            if (id === 'em_ar_1') {
              return {
                data: {
                  id,
                  from: 'Reply Buyer <buyer@reply.test>',
                  to: [arAddress],
                  subject: 'Re: Invoice INV-REPLY-77',
                  text: 'Paying this Friday once CFO approves!',
                  html: '<p>Paying this Friday!<script>alert(1)</script></p>',
                  headers: { 'Authentication-Results': 'mx.resend.dev; spf=pass; dkim=pass; dmarc=pass' },
                  attachments: [],
                },
                error: null,
                headers: null,
              };
            }
            return {
              data: {
                id,
                from: 'Help User <help@customer.test>',
                to: ['support@egretbill.com'],
                subject: 'Support question',
                text: 'Need help',
                html: '<p>Need help</p>',
                reply_to: [],
                attachments: [],
              },
              error: null,
              headers: null,
            };
          },
        },
        async send(payload: Record<string, unknown>) {
          forwardedEmails.push(payload);
          return { data: { id: 'em_fwd_ok' }, error: null, headers: null };
        },
      },
    } as never);

    // 1. Valid AR reply -> auto-pauses open invoice immediately, does NOT forward to support Gmail
    const arPayload = JSON.stringify({
      type: 'email.received',
      data: {
        email_id: 'em_ar_1',
        from: 'buyer@reply.test',
        to: [arAddress],
        subject: 'Re: Invoice INV-REPLY-77',
      },
    });
    const arRes = await RESEND_WEBHOOK_POST(
      new Request('http://localhost:3000/api/webhooks/resend', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signSvix(arPayload, TEST_WH_SECRET, 'svix_ar_1'),
        },
        body: arPayload,
      })
    );
    expect(arRes.status).toBe(200);
    expect(await arRes.json()).toMatchObject({
      received: true,
      routed: 'ar_auto_pause',
      handled: true,
      pausedInvoiceIds: [openInv.id],
      senderAuthStatus: 'pass',
    });
    expect(forwardedEmails).toHaveLength(0);

    const [invAfter] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, openInv.id));
    expect(invAfter.reminderEnabled).toBe(false);

    // 2. support@egretbill.com still forwards untouched!
    const supPayload = JSON.stringify({
      type: 'email.received',
      data: {
        email_id: 'em_sup_1',
        from: 'help@customer.test',
        to: ['support@egretbill.com'],
        subject: 'Support question',
      },
    });
    const supRes = await RESEND_WEBHOOK_POST(
      new Request('http://localhost:3000/api/webhooks/resend', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...signSvix(supPayload, TEST_WH_SECRET, 'svix_sup_1'),
        },
        body: supPayload,
      })
    );
    expect(supRes.status).toBe(200);
    expect(forwardedEmails).toHaveLength(1);
    expect(forwardedEmails[0].to).toBe('nikhilkhanpara@gmail.com');
  });
});
