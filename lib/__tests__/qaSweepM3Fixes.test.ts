import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as APPROVE_DRAFT_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { POST as RESOLVE_THREAD_POST } from '../../app/api/v1/autopilot/inbox/[id]/resolve/route';
import { POST as RECONCILE_APPLY_POST } from '../../app/api/v1/autopilot/reconcile/apply/route';
import { GET as EXPORT_PACK_GET } from '../../app/api/v1/exports/pack/route';
import { PUT as PROFILE_PUT } from '../../app/api/v1/profile/route';
import { GET as TEAM_GET } from '../../app/api/v1/team/route';
import { POST as BILLING_CANCEL_POST } from '../../app/api/billing/cancel/route';
import { POST as BILLING_SAVE_OFFER_POST } from '../../app/api/billing/save-offer/route';
import * as dodoModule from '../billing/dodo';
import {
  escapeCsvField,
  neutralizeCsvFormula,
  serializeTaxSummaryToCsv,
} from '../csvExport';
import { setLlmFetchForTests } from '../adapters/llmExtractionProvider';
import { calculateFeeSavings } from '../feeCalculator';
import { extractAndComputeDraft } from '../server/autopilotExtractor';
import { enqueueAutopilotJob, executeAutopilotJob } from '../server/autopilotJobs';
import { buildBookkeeperOverview } from '../server/bookkeeperOverview';
import * as schema from '../server/db/schema';
import {
  sanitizeInboundEmailHtml,
  sendInvoiceEmail,
  sendMagicLinkEmail,
  sendPaymentReceiptEmail,
  sendReplyToVerificationEmail,
  sendTeamInviteEmail,
  setResendClientForTests,
} from '../server/email';
import { handleBillInboundEmail, parseInboundRoutingAddress, ensureOrgInboundSlug, buildOrgInboundAddress } from '../server/inboundRouting';
import { parseDepositEmailAlert } from '../server/paymentMatcher';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { sendRecurringInvoiceNoticeEmail, sendReminderEmail } from '../server/remindersEmail';
import * as sessionModule from '../server/session';
import { buildWorkspaceTaxSummary } from '../server/taxSummary';
import { sendWeeklyCashDigestEmail } from '../server/weeklyDigest';
import { parseStoreZipEntries } from '../server/zipWriter';
import { parseSmartPasteText } from '../smartPasteParser';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('QA Sweep M3 Regression Tests', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    process.env.AUTOPILOT_DISABLE_LLM = 'true';
    process.env.RESEND_API_KEY = 're_test_mock_key';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    setLlmFetchForTests(null);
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

  it('V12-01 & V12-02: parses European decimals, ¥ (JPY), and ₹ (INR) accurately across Smart Paste, Extractor, and Payment Matcher', async () => {
    const euRes = parseSmartPasteText(
      'Client: Hans Mueller\nWebsite audit: €450,00\nConsulting: €1.234,56'
    );
    expect(euRes.currencyCode).toBe('EUR');
    expect(euRes.lineItems).toHaveLength(2);
    expect(euRes.lineItems[0].unitPrice).toBe(450);
    expect(euRes.lineItems[1].unitPrice).toBe(1234.56);

    const usRes = parseSmartPasteText('Client: US Co\nAudit: $1,234.56');
    expect(usRes.currencyCode).toBe('USD');
    expect(usRes.lineItems[0].unitPrice).toBe(1234.56);

    const euDraft = await extractAndComputeDraft({
      rawText: 'Client: Hans\nConsulting: €1.234,56\nTotal: €1.234,56',
      allowDeterministicFallback: true,
    });
    expect(euDraft.currencyCode).toBe('EUR');
    expect(euDraft.grandTotalMu).toBe(123_456);
    expect(euDraft.statedTotalMu).toBe(123_456);
    expect(euDraft.statedVsComputedMismatch).toBe(false);

    const jpyRes = parseSmartPasteText(
      'Client: Kenji Sato\nDesign sprint: ¥50000\n5 hrs @ ¥10000/hr - Dev'
    );
    expect(jpyRes.currencyCode).toBe('JPY');
    expect(jpyRes.lineItems).toHaveLength(2);
    expect(jpyRes.lineItems[0].unitPrice).toBe(50000);
    expect(jpyRes.lineItems[1]).toMatchObject({ quantity: 5, unitPrice: 10000 });

    const inrDraft = await extractAndComputeDraft({
      rawText: 'Client: Priya\nAdvisory: ₹15,000.50\nTotal: ₹15,000.50',
      allowDeterministicFallback: true,
    });
    expect(inrDraft.currencyCode).toBe('INR');
    expect(inrDraft.grandTotalMu).toBe(1_500_050);
    expect(inrDraft.statedTotalMu).toBe(1_500_050);
    expect(inrDraft.statedVsComputedMismatch).toBe(false);

    const deposits = parseDepositEmailAlert(
      'Received ¥50,000 from Kenji\n\nReceived ₹12,500.25 from Priya\n\nReceived €1.234,56 from Hans',
      'USD'
    );
    expect(deposits.deposits).toHaveLength(3);
    expect(deposits.deposits[0]).toMatchObject({ currencyCode: 'JPY', amountMu: 50000 });
    expect(deposits.deposits[1]).toMatchObject({ currencyCode: 'INR', amountMu: 1250025 });
    expect(deposits.deposits[2]).toMatchObject({ currencyCode: 'EUR', amountMu: 123456 });
  });

  it('V11-02, V12-03, V12-04 & V08-01: enforces email entitlements, Reply-To verification, daily cap, currencySymbol lookup, and isChangeOrder tag', async () => {
    dbHandle = await createTestDb();
    const freeCtx = await seedWorkspace(dbHandle.db, { email: 'free@m3.test', plan: 'free' });
    freeCtx.user.emailVerified = true;

    const [freeDraft] = await dbHandle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: freeCtx.organization.id,
        sourceChannel: 'paste',
        subject: 'Free Draft',
        rawSanitizedText: 'Audit: $100',
        extractedJson: { clientName: 'Buyer', clientEmail: 'buyer@test.com' },
        computedPreviewJson: {
          currencyCode: 'USD',
          taxRatePercent: 0,
          lineItems: [{ id: '1', description: 'Audit', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true }],
          subtotalMu: 10_000,
          taxTotalMu: 0,
          grandTotalMu: 10_000,
        },
      })
      .returning();

    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(freeCtx);
    const freeApprove = await APPROVE_DRAFT_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/drafts/${freeDraft.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ queueSendWithCancelWindow: true, recipientEmail: 'buyer@test.com' }),
      }),
      { params: Promise.resolve({ id: freeDraft.id }) }
    );
    expect(freeApprove.status).toBe(403);
    expect(((await freeApprove.json()) as { error: string }).error).toBe('plan_required');

    // Direct executeAutopilotJob on Free plan skips & cancels job
    const [freeInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: freeCtx.organization.id,
        createdByUserId: freeCtx.user.id,
        invoiceNumber: 'INV-FREE-JOB',
        publicToken: 'tok_free_job_123456',
        status: 'Draft',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Buyer', address: '' },
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    const sendSpy = vi.fn(async () => ({ data: { id: 'msg_should_not_send' }, error: null, headers: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);

    const freeJob = await enqueueAutopilotJob(dbHandle.db, {
      organizationId: freeCtx.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'free_blocked_job',
      payloadJson: { invoiceId: freeInv.id, to: 'buyer@test.com' },
      delaySeconds: 0,
    });
    expect((await executeAutopilotJob(dbHandle.db, freeJob.job)).status).toBe('skipped');
    expect(sendSpy).not.toHaveBeenCalled();

    // Pro workspace with unverified custom Reply-To blocked at both approve and job execution
    const proCtx = await seedWorkspace(dbHandle.db, { email: 'pro@m3.test', plan: 'pro' });
    proCtx.user.emailVerified = true;
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({ email: 'unverified@custom.test', emailVerified: false })
      .where(eq(schema.businessProfiles.organizationId, proCtx.organization.id));

    const [eurCoDraft] = await dbHandle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: proCtx.organization.id,
        sourceChannel: 'change_order',
        subject: 'EUR Change Order',
        rawSanitizedText: 'Extra work: €250,00',
        extractedJson: { clientName: 'Euro Client', clientEmail: 'eu@client.test', isChangeOrder: true },
        computedPreviewJson: {
          currencyCode: 'EUR',
          taxRatePercent: 0,
          lineItems: [{ id: '1', description: 'Extra work', quantity: 1, unitType: 'flat', unitPrice: 250, discount: 0, taxable: true }],
          subtotalMu: 25_000,
          taxTotalMu: 0,
          grandTotalMu: 25_000,
        },
      })
      .returning();

    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(proCtx);
    const unverifiedQueue = await APPROVE_DRAFT_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/drafts/${eurCoDraft.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ queueSendWithCancelWindow: true, recipientEmail: 'eu@client.test' }),
      }),
      { params: Promise.resolve({ id: eurCoDraft.id }) }
    );
    expect(unverifiedQueue.status).toBe(403);
    expect(((await unverifiedQueue.json()) as { error: string }).error).toBe('email_unverified');

    // Approve without delayed send -> creates EUR invoice with € symbol and isChangeOrder: true
    const coApprove = await APPROVE_DRAFT_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/drafts/${eurCoDraft.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ queueSendWithCancelWindow: false }),
      }),
      { params: Promise.resolve({ id: eurCoDraft.id }) }
    );
    expect(coApprove.status).toBe(201);
    const coJson = (await coApprove.json()) as { invoice: { id: string; currencyCode: string; currencySymbol: string } };
    expect(coJson.invoice.currencyCode).toBe('EUR');
    expect(coJson.invoice.currencySymbol).toBe('€');
    const [coInvRow] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, coJson.invoice.id));
    expect((coInvRow.issuerSnapshot as unknown as Record<string, unknown>)?.isChangeOrder).toBe(true);

    // Job execution skips if custom Reply-To is unverified
    const unverifiedJob = await enqueueAutopilotJob(dbHandle.db, {
      organizationId: proCtx.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'unverified_replyto_job',
      payloadJson: { invoiceId: coInvRow.id, to: 'eu@client.test' },
      delaySeconds: 0,
    });
    expect((await executeAutopilotJob(dbHandle.db, unverifiedJob.job)).status).toBe('skipped');
    expect(sendSpy).not.toHaveBeenCalled();

    // Verify daily warm-up cap blocks both approve(queueSend) and executeAutopilotJob
    await dbHandle.db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, proCtx.organization.id));

    const now = new Date();
    await dbHandle.db.insert(schema.invoiceDeliveries).values(
      Array.from({ length: 20 }, (_, i) => ({
        organizationId: proCtx.organization.id,
        invoiceId: coInvRow.id,
        channel: 'email' as const,
        recipient: `c${i}@test.local`,
        status: 'sent' as const,
        createdAt: now,
        updatedAt: now,
      }))
    );

    const [capDraft] = await dbHandle.db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: proCtx.organization.id,
        sourceChannel: 'paste',
        subject: 'Cap Draft',
        rawSanitizedText: 'Work: $100',
        extractedJson: { clientName: 'Cap', clientEmail: 'cap@test.com' },
        computedPreviewJson: { currencyCode: 'USD', taxRatePercent: 0, lineItems: [], subtotalMu: 10_000, taxTotalMu: 0, grandTotalMu: 10_000 },
      })
      .returning();

    const capApprove = await APPROVE_DRAFT_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/drafts/${capDraft.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ queueSendWithCancelWindow: true, recipientEmail: 'cap@test.com' }),
      }),
      { params: Promise.resolve({ id: capDraft.id }) }
    );
    expect(capApprove.status).toBe(429);

    const capJob = await enqueueAutopilotJob(dbHandle.db, {
      organizationId: proCtx.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'cap_blocked_job',
      payloadJson: { invoiceId: coInvRow.id, to: 'cap@test.com' },
      delaySeconds: 0,
    });
    expect((await executeAutopilotJob(dbHandle.db, capJob.job, now)).status).toBe('skipped');
    expect(sendSpy).not.toHaveBeenCalled();

    // External non-member sender holds as 'pending' even with SPF/DKIM/DMARC pass
    const proEurCtx = await seedWorkspace(dbHandle.db, {
      email: 'pro-eur@m3.test',
      plan: 'pro',
      defaultCurrency: 'EUR',
      defaultCurrencySymbol: '',
    });
    const slug = await ensureOrgInboundSlug(dbHandle.db, proEurCtx.organization.id);
    const routing = parseInboundRoutingAddress([buildOrgInboundAddress('bill', slug)])!;
    await dbHandle.db.insert(schema.autopilotPolicies).values({
      organizationId: proEurCtx.organization.id,
      globalTrustLevel: 'autopilot',
      switchSavedClientsAutoSend: true,
      switchNewClientsAutoSend: true,
      maxAutoAmountMu: 500_000,
      minConfidenceBps: 5000,
      dailyAutoActionLimit: 25,
    });
    // SEC-D15-01: Model-extracted recipients require a verified saved client record to auto-send
    await dbHandle.db.insert(schema.clients).values({
      organizationId: proEurCtx.organization.id,
      name: 'Euro Buyer',
      email: 'buyer@eu.test',
      address: '',
    });
    delete process.env.AUTOPILOT_DISABLE_LLM;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_m3_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_m3_test';
    setLlmFetchForTests(async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            response: JSON.stringify({
              clientName: 'Euro Buyer',
              clientEmail: 'buyer@eu.test',
              clientCompany: null,
              poNumber: null,
              currencyCode: 'EUR',
              dueDate: null,
              paymentTerms: 'Net 15',
              taxRatePercent: 0,
              notes: null,
              statedTotalRaw: 300,
              lineItems: [{ description: 'Audit', quantity: 1, unitType: 'flat', unitPrice: 300, taxable: false }],
              fieldConfidenceBps: {},
              overallConfidenceBps: 9800,
              isChangeOrder: false,
            }),
          },
        }),
        { status: 200 }
      )
    );
    const externalBillRes = await handleBillInboundEmail(dbHandle.db, {
      routing,
      emailId: 'em_eur_external_hold',
      from: 'client@eu.test',
      subject: 'Invoice EUR',
      text: 'Client: Euro Buyer <buyer@eu.test>\nAudit: €300,00',
      headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
    });
    expect(externalBillRes.reviewStatus).toBe('pending');
    expect(externalBillRes.failedGates).toContain('sender_not_authorized_org_member');

    // Inbound auto-queue from authorized org member uses CURRENCIES symbol for EUR when profile symbol is blank
    const billRes = await handleBillInboundEmail(dbHandle.db, {
      routing,
      emailId: 'em_eur_symbol_check',
      from: proEurCtx.user.email,
      subject: 'Invoice EUR',
      text: 'Client: Euro Buyer <buyer@eu.test>\nAudit: €300,00',
      headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
    });
    expect(billRes.reviewStatus).toBe('auto_queued');
    const [eurDraftRow] = await dbHandle.db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.sourceEmailId, 'em_eur_symbol_check'));
    const [eurAutoInv] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, eurDraftRow.createdInvoiceId!));
    expect(eurAutoInv.currencyCode).toBe('EUR');
    expect(eurAutoInv.currencySymbol).toBe('€');
  });

  it('V11-01, V11-04 & V11-06: clears reminderSnoozedUntil on resume, logs ar.thread_reopened, and guards profile emailVerified', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'unverified-login@test.local', plan: 'pro' });
    ctx.user.emailVerified = false;
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);

    // V11-04: PUT /api/v1/profile must NOT mark emailVerified = true when ctx.user.emailVerified === false
    const profRes = await PROFILE_PUT(
      new Request('http://localhost:3000/api/v1/profile', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          name: 'Unverified Studio',
          ownerName: 'Owner',
          email: 'unverified-login@test.local',
          phone: '',
          website: '',
          address: '',
          defaultCurrency: 'USD',
          defaultCurrencySymbol: '$',
          defaultTaxRate: 0,
          defaultPaymentTerms: 'Net 15 Days',
          defaultNotes: '',
          defaultTerms: '',
        }),
      })
    );
    expect(profRes.status).toBe(200);
    const [profRow] = await dbHandle.db
      .select()
      .from(schema.businessProfiles)
      .where(eq(schema.businessProfiles.organizationId, ctx.organization.id));
    expect(profRow.emailVerified).toBe(false);

    // V11-01 & V11-06: resolve clears snooze, reopen logs ar.thread_reopened
    const [client] = await dbHandle.db
      .insert(schema.clients)
      .values({ organizationId: ctx.organization.id, name: 'Hub Client', email: 'hub@client.test' })
      .returning();
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-SNOOZE-1',
        publicToken: 'tok_snooze_1_abcdef',
        status: 'Overdue',
        issueDate: '2026-12-01',
        dueDate: '2026-12-10',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Hub Client', email: 'hub@client.test', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
        reminderEnabled: false,
        reminderSnoozedUntil: '2027-01-14',
      })
      .returning();

    const [thread] = await dbHandle.db
      .insert(schema.arInboxThreads)
      .values({
        organizationId: ctx.organization.id,
        invoiceId: inv.id,
        clientId: client.id,
        clientEmail: 'hub@client.test',
        subject: 'Question on INV-SNOOZE-1',
        status: 'open',
        snoozedUntil: '2027-01-14',
        autoRemindersPaused: true,
        pauseReason: 'client_hub_message',
      })
      .returning();

    const resolveRes = await RESOLVE_THREAD_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/inbox/${thread.id}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ status: 'resolved', resumeReminders: true }),
      }),
      { params: Promise.resolve({ id: thread.id }) }
    );
    expect(resolveRes.status).toBe(200);

    const [threadAfter] = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.id, thread.id));
    expect(threadAfter.snoozedUntil).toBeNull();
    expect(threadAfter.autoRemindersPaused).toBe(false);

    const [invAfter] = await dbHandle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, inv.id));
    expect(invAfter.reminderEnabled).toBe(true);
    expect(invAfter.reminderSnoozedUntil).toBeNull();

    const reopenRes = await RESOLVE_THREAD_POST(
      new Request(`http://localhost:3000/api/v1/autopilot/inbox/${thread.id}/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ status: 'open', resumeReminders: false }),
      }),
      { params: Promise.resolve({ id: thread.id }) }
    );
    expect(reopenRes.status).toBe(200);

    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.entityId, thread.id));
    expect(audits.some((a) => a.action === 'ar.thread_reopened')).toBe(true);
  });

  it('V11-05, V20-1 & V12-obs: hardens HTML srcset, strips email header CRLF/control chars, checks URL schemes, and formats JPY without .00', async () => {
    const cleanedSrcset = sanitizeInboundEmailHtml(
      '<img src="https://ok.test/a.png" srcset="https://ok.test/1.png 1x, javascript:alert(1) 2x"><img srcset="https://ok.test/1.png 1x, https://ok.test/2.png 2x">'
    );
    expect(cleanedSrcset).not.toContain('javascript:');
    expect(cleanedSrcset).toContain('srcset="https://ok.test/1.png 1x, https://ok.test/2.png 2x"');

    const sentPayloads: Array<Record<string, unknown>> = [];
    setResendClientForTests({
      emails: {
        async send(payload: Record<string, unknown>) {
          sentPayloads.push(payload);
          return { data: { id: 'msg_hdr_test' }, error: null, headers: null };
        },
        receiving: {
          async get() {
            return {
              data: {
                from: 'client@external.test',
                to: ['support@egretbill.com'],
                reply_to: ['client@external.test\r\nBcc: evil@attacker.com'],
                subject: 'Help\r\nBcc: evil@attacker.com',
                text: 'Hi',
                html: '<p>Hi</p>',
                attachments: [],
              },
              error: null,
            };
          },
        },
      },
    } as never);

    await sendInvoiceEmail({
      to: 'client@test.local',
      replyTo: 'owner@biz.com\r\nBcc: evil@attacker.com',
      businessName: 'Biz\t\u0000Name',
      invoiceNumber: 'INV-1\r\nBcc: evil@attacker.com',
      amountFormatted: '$100.00\r\nCc: evil@attacker.com',
      dueDateFormatted: '2026-12-31',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
      pdfFilename: 'inv\r\n.pdf',
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });

    await sendTeamInviteEmail({
      email: 'invitee@test.local',
      organizationName: 'Org\r\nBcc: evil@attacker.com',
      inviterName: 'Owner\r\nBcc: evil@attacker.com',
      role: 'member',
      inviteUrl: 'https://www.egretbill.com/invite/abc',
    });

    await sendPaymentReceiptEmail({
      to: 'client@test.local',
      replyTo: 'owner@biz.com\r\nBcc: evil@attacker.com',
      businessName: 'Biz',
      invoiceNumber: 'INV-1\nBcc: evil@attacker.com',
      paymentAmountFormatted: '$100\r\n',
      remainingBalanceFormatted: '$0',
      paidAtFormatted: '2026-12-20',
      methodLabel: 'Card',
      pdfFilename: 'rcpt\r\n.pdf',
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });

    await sendReminderEmail({
      to: 'client@test.local',
      replyTo: 'owner@biz.com\r\nBcc: evil@attacker.com',
      businessName: 'Biz',
      invoiceNumber: 'INV-1',
      amountFormatted: '$100',
      dueDate: '2026-12-31',
      bucket: '+1d',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
    });

    await sendRecurringInvoiceNoticeEmail({
      to: 'client@test.local',
      replyTo: 'owner@biz.com\r\nBcc: evil@attacker.com',
      businessName: 'Biz',
      invoiceNumber: 'INV-2',
      amountFormatted: '$200',
      hostedUrl: 'https://www.egretbill.com/i/tok_1234567890123456',
      pdfFilename: 'rec\r\n.pdf',
      pdfBuffer: Buffer.from('%PDF-1.4'),
    });

    await sendWeeklyCashDigestEmail({
      to: 'owner@test.local',
      businessName: 'Tokyo Studio',
      digest: {
        generatedAtIso: '2026-12-20T00:00:00.000Z',
        isoWeekKey: '2026-W51',
        collectedLast7dByCurrency: { JPY: 15000, USD: 120.5 },
        openOverdueCount: 1,
        openOverdueTotalByCurrency: { JPY: 8000 },
        dueNext7dCount: 0,
        pendingDraftsCount: 0,
        openDisputesCount: 0,
        threshold1099Usd: 2000,
        craGstCliff: null,
      },
    });

    for (const payload of sentPayloads) {
      for (const field of ['subject', 'from', 'replyTo']) {
        if (typeof payload[field] === 'string') {
          expect(payload[field]).not.toMatch(/[\r\n\t\u0000-\u001F\u007F]/);
        }
      }
      if (Array.isArray(payload.attachments)) {
        for (const att of payload.attachments as Array<{ filename: string }>) {
          expect(att.filename).not.toMatch(/[\r\n\t\u0000-\u001F\u007F]/);
        }
      }
    }

    const digestPayload = sentPayloads[sentPayloads.length - 1];
    expect(String(digestPayload.text)).toContain('JPY 15000');
    expect(String(digestPayload.text)).not.toContain('JPY 15000.00');
    expect(String(digestPayload.text)).toContain('USD 120.50');

    await expect(
      sendMagicLinkEmail({ email: 'a@b.test', url: 'javascript:alert(1)' })
    ).rejects.toThrow();
    await expect(
      sendTeamInviteEmail({
        email: 'a@b.test',
        organizationName: 'Org',
        inviterName: 'Owner',
        role: 'member',
        inviteUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow();
    await expect(
      sendReplyToVerificationEmail({
        email: 'a@b.test',
        businessName: 'Org',
        verifyUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow();
  });

  it('V13-1, V13-2, V13-4 & V15-BUG-1: fixes CRA cross-quarter double-count, ZIP pack cross-year payments/CSV reconciliation, formula escaping, and Bookkeeper overview CAD/Paid detection', async () => {
    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, {
      email: 'v13-m3@test.local',
      plan: 'pro',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(org);

    // 1. Cross-quarter CAD invoice ($18k issued 2025 Q4, paid 2026 Q1) -> NOT $36k!
    const [crossInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        invoiceNumber: 'CAD-18K-CROSS',
        publicToken: 'tok_cad_18k_cross',
        status: 'Paid',
        issueDate: '2025-12-20',
        currencyCode: 'CAD',
        currencySymbol: 'CA$',
        clientSnapshot: { name: 'Cross Quarter Client', address: 'Toronto' },
        subtotalMu: 1_800_000,
        taxableSubtotalMu: 1_800_000,
        grandTotalMu: 1_800_000,
        amountPaidMu: 1_800_000,
        balanceDueMu: 0,
      })
      .returning();

    await dbHandle.db.insert(schema.payments).values({
      organizationId: org.organization.id,
      invoiceId: crossInv.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_cross_cad_18k',
      amountMu: 1_800_000,
      currencyCode: 'CAD',
      status: 'succeeded',
      paidAt: new Date('2026-01-10T12:00:00.000Z'),
    });

    const summary = await buildWorkspaceTaxSummary(dbHandle.db, org.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });
    expect(summary.craGstCliff?.rollingFourQuartersMaxCad).toBe(18_000);
    expect(summary.craGstCliff?.rollingFourQuartersExceeded).toBe(false);
    expect(summary.craGstCliff?.status).toBe('below');

    // 2. CPA ZIP Pack includes 2026 payment for 2025 invoice in ledgers/payments.csv + Cash Basis Collected in tax-summary.csv
    const packRes = await EXPORT_PACK_GET(
      new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=calendar&csvFormat=standard')
    );
    expect(packRes.status).toBe(200);
    const entries = parseStoreZipEntries(Buffer.from(await packRes.arrayBuffer()));
    const byName = new Map(entries.map((e) => [e.name, e.data.toString('utf8')]));
    expect(byName.get('ledgers/payments.csv')).toContain('CAD-18K-CROSS');
    expect(byName.get('ledgers/payments.csv')).toContain('18000.00');
    expect(byName.get('reports/tax-summary.csv')).toContain('Cash Basis Collected');
    expect(byName.get('reports/tax-summary.csv')).toContain('18000.00');

    // 3. CSV formula injection covers space+tab/CR and newline
    expect(neutralizeCsvFormula(' \t=1')).toBe("' \t=1");
    expect(neutralizeCsvFormula('\n=1')).toBe("'\n=1");
    expect(escapeCsvField(' \r=1')).toBe('"\' \r=1"');
    const summaryCsv = serializeTaxSummaryToCsv(
      { startDate: '2026-01-01', endDate: '2026-12-31' },
      [
        {
          currencyCode: 'CAD',
          invoiceCount: 0,
          paidCount: 0,
          unpaidCount: 0,
          grossSales: 0,
          netSubtotal: 0,
          taxableSales: 0,
          exemptSales: 0,
          reverseChargeSales: 0,
          primaryTaxCollected: 0,
          secondaryTaxCollected: 0,
          withholdingTaxTotal: 0,
          netPayableTotal: 0,
          collectedCash: 0,
          cashBasisCollected: 18000,
          creditsApplied: 0,
        },
      ]
    );
    expect(summaryCsv).toContain('18000.00');

    // 4. Bookkeeper overview detects Paid CAD invoice without payments row
    const orgB = await seedWorkspace(dbHandle.db, {
      email: 'bk-paid-cad@test.local',
      name: 'Paid CAD Corp',
      plan: 'business',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });
    await dbHandle.db.insert(schema.member).values({
      id: 'mem_m3_bk_cad',
      organizationId: orgB.organization.id,
      userId: org.user.id,
      role: 'accountant',
    });
    const curYear = new Date().getUTCFullYear();
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: orgB.organization.id,
      invoiceNumber: 'INV-PAID-CAD-NO-PAYROW',
      publicToken: 'tok_paid_cad_no_payrow',
      status: 'Paid',
      issueDate: `${curYear}-06-01`,
      currencyCode: 'CAD',
      currencySymbol: 'CA$',
      clientSnapshot: { name: 'Maple', address: '' },
      grandTotalMu: 3_500_000,
      amountPaidMu: 3_500_000,
      balanceDueMu: 0,
    });

    const overview = await buildBookkeeperOverview(dbHandle.db, {
      userId: org.user.id,
      activeOrganizationId: org.organization.id,
      now: new Date(`${curYear}-07-01T12:00:00.000Z`),
    });
    const bkOrgB = overview.workspaces.find((w) => w.id === orgB.organization.id)!;
    expect(bkOrgB.hasCurrentYearRevenue).toBe(true);
    expect(bkOrgB.craGstStatus).toBe('exceeded');
    expect(bkOrgB.needsAttention).toBe(true);
  });

  it('V17-01, V16-01..03, V18-01, V14-04 & V14-05: fee calculator ($144/yr), billing provider guards, team dualApproval currency fallback, and UI parity', async () => {
    const feeRes = calculateFeeSavings({
      annualRevenue: 60000,
      avgInvoiceAmount: 1500,
      percentRate: 3.5,
      flatFee: 0,
    });
    expect(feeRes.proAnnualCostUsd).toBe(144);
    expect(feeRes.proYearsCovered).toBe(14.6);
    expect(feeRes.netAnnualSavingsVsPro).toBe(1956);

    dbHandle = await createTestDb();
    const org = await seedWorkspace(dbHandle.db, {
      email: 'billing-m3@test.local',
      plan: 'business',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });
    await dbHandle.db
      .update(schema.organization)
      .set({
        billingProvider: 'paddle',
        billingSubscriptionId: 'sub_legacy_paddle_1',
        subscriptionStatus: 'active',
      })
      .where(eq(schema.organization.id, org.organization.id));

    const [updatedOrg] = await dbHandle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, org.organization.id));
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue({
      ...org,
      organization: updatedOrg,
    });
    vi.spyOn(dodoModule, 'getBillingProvider').mockReturnValue({
      providerName: 'dodo',
      isConfigured: () => true,
    } as never);

    const cancelRes = await BILLING_CANCEL_POST(
      new Request('http://localhost:3000/api/billing/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'cancel' }),
      })
    );
    expect(cancelRes.status).toBe(400);

    const saveOfferRes = await BILLING_SAVE_OFFER_POST(
      new Request('http://localhost:3000/api/billing/save-offer', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000' },
      })
    );
    expect(saveOfferRes.status).toBe(400);

    const teamRes = await TEAM_GET(new Request('http://localhost:3000/api/v1/team'));
    expect(teamRes.status).toBe(200);
    const teamJson = (await teamRes.json()) as { dualApproval?: { currencyCode?: string } };
    expect(teamJson.dualApproval?.currencyCode).toBe('CAD');

    // UI source regression checks
    const autopilotSrc = readFileSync(path.join(REPO_ROOT, 'components/AutopilotClient.tsx'), 'utf8');
    expect(autopilotSrc).toContain("t.status === 'resolved'");
    expect(autopilotSrc).toContain('Reopen');

    const taxPrepSrc = readFileSync(path.join(REPO_ROOT, 'components/TaxPrepClient.tsx'), 'utf8');
    expect(taxPrepSrc).toContain('activeCurrency.cashBasisCollected');
    expect(taxPrepSrc).toContain('Accrual income minus expenses');

    const billingSrc = readFileSync(path.join(REPO_ROOT, 'app/settings/billing/page.tsx'), 'utf8');
    expect(billingSrc).toContain("data.subscriptionStatus === 'trialing'");
    expect(billingSrc).toContain('acceptedTermsVersion: TERMS_VERSION');
    expect(billingSrc).toContain('text-slate-700 hover:text-emerald-800');

    const teamSrc = readFileSync(path.join(REPO_ROOT, 'app/settings/team/page.tsx'), 'utf8');
    expect(teamSrc).toContain('PLAN_PRICING.business.extraSeatYearlyCents');
    expect(teamSrc).toContain('PLAN_PRICING.business.extraSeatMonthlyCents');
    expect(teamSrc).toContain('setDaCurrencyCode(data.dualApproval.currencyCode)');
  });

  it('Gate 2 repair: excludes active late fee from withholding base in reconcile/apply and taxSummary', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, { email: 'gate2-lf@test.local', plan: 'pro' });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);

    // $100.00 base + $25.00 active late fee = $125.00 grandTotal, 20% withholding -> $20.00 withholding, $105.00 net payable
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'INV-LF-WH-1',
        publicToken: 'tok_lf_wh_1_abcdef',
        status: 'Overdue',
        issueDate: '2026-06-01',
        dueDate: '2026-06-10',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Withholding Client', address: '1 Main St' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
          lateFeeAppliedAt: '2026-06-15T00:00:00.000Z',
          lateFeeAmountMu: 2_500,
        },
        withholdingRateBps: 2_000,
        subtotalMu: 12_500,
        taxableSubtotalMu: 12_500,
        grandTotalMu: 12_500,
        amountPaidMu: 0,
        balanceDueMu: 10_500,
      })
      .returning();

    const summary = await buildWorkspaceTaxSummary(dbHandle.db, ctx.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });
    expect(summary.byCurrency.USD.withholdingTaxTotalMu).toBe(2_000);
    expect(summary.byCurrency.USD.netPayableTotalMu).toBe(10_500);

    const applyRes = await RECONCILE_APPLY_POST(
      new Request('http://localhost:3000/api/v1/autopilot/reconcile/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          sendReceipt: false,
          items: [
            {
              depositFingerprint: 'fp_lf_wh_10500',
              paidAt: '2026-06-20T12:00:00.000Z',
              method: 'bank_transfer',
              allocations: [{ invoiceId: inv.id, amountMu: 10_500 }],
            },
          ],
        }),
      })
    );
    expect(applyRes.status).toBe(201);
    const applyJson = (await applyRes.json()) as {
      appliedPaymentCount: number;
      invoicesUpdated: Array<{ status: string; balanceDueMu: number }>;
    };
    expect(applyJson.appliedPaymentCount).toBe(1);
    expect(applyJson.invoicesUpdated[0]).toMatchObject({ status: 'Paid', balanceDueMu: 0 });
  });
});
