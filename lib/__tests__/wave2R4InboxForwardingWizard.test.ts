import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as POLICY_GET } from '../../app/api/v1/autopilot/policy/route';
import { setLlmFetchForTests } from '../adapters/llmExtractionProvider';
import * as schema from '../server/db/schema';
import {
  buildOrgInboundAddress,
  detectForwardingVerificationEmail,
  ensureOrgInboundSlug,
  handleArInboundEmailReply,
  handleBillInboundEmail,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

describe('Wave 2 R4: 60-Second Email Auto-Forwarding Wizard & Verification Catcher', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setLlmFetchForTests(null);
    delete process.env.AUTOPILOT_GLOBAL_KILL;
    delete process.env.AUTOPILOT_DISABLE_INBOUND;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acct_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_test';
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_test_r4_secret';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setLlmFetchForTests(null);
    process.env = { ...origEnv };
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('detects Gmail forwarding verification and extracts 9-digit code + allowlisted URL', () => {
    const detected = detectForwardingVerificationEmail({
      from: 'Gmail Team <forwarding-noreply@google.com>',
      subject: 'Gmail Forwarding Confirmation - Receive Mail from owner@example.com',
      text: [
        'owner@example.com has requested to automatically forward mail to your email address.',
        'Confirmation code: 123456789',
        'To allow this request, click https://mail-settings.google.com/mail/vf-123.',
      ].join('\n'),
      senderAuthStatus: 'pass',
    });

    expect(detected).toEqual({
      provider: 'gmail',
      fromAddress: 'forwarding-noreply@google.com',
      subject: 'Gmail Forwarding Confirmation - Receive Mail from owner@example.com',
      confirmationCode: '123456789',
      confirmationUrl: 'https://mail-settings.google.com/mail/vf-123',
      senderAuthStatus: 'pass',
    });
  });

  it('strips phishing URLs and hides allowlisted URLs when senderAuthStatus fails', () => {
    const phish = detectForwardingVerificationEmail({
      from: 'forwarding-noreply@google.com',
      subject: 'Gmail Forwarding Confirmation',
      text: 'Confirmation code: 987654321\nClick https://evil.example.com/phish to verify.',
      senderAuthStatus: 'pass',
    });
    expect(phish?.provider).toBe('gmail');
    expect(phish?.confirmationCode).toBe('987654321');
    expect(phish?.confirmationUrl).toBeNull();

    const failedAuth = detectForwardingVerificationEmail({
      from: 'forwarding-noreply@google.com',
      subject: 'Gmail Forwarding Confirmation',
      text: 'Confirmation code: 987654321\nClick https://mail-settings.google.com/mail/vf-123',
      senderAuthStatus: 'fail',
    });
    expect(failedAuth?.provider).toBe('gmail');
    expect(failedAuth?.confirmationCode).toBe('987654321');
    expect(failedAuth?.confirmationUrl).toBeNull();
  });

  it('detects Outlook forwarding confirmation emails and extracts verification code', () => {
    const detected = detectForwardingVerificationEmail({
      from: 'Microsoft <account-security-noreply@microsoft.com>',
      subject: 'Verify email forwarding rule',
      text: 'Verification code: 44556677\nManage settings at https://outlook.live.com/mail/0/options/mail/forwarding',
      senderAuthStatus: 'pass',
    });

    expect(detected?.provider).toBe('outlook');
    expect(detected?.confirmationCode).toBe('44556677');
    expect(detected?.confirmationUrl).toBe(
      'https://outlook.live.com/mail/0/options/mail/forwarding'
    );
  });

  it('returns null for ordinary client invoice emails mentioning confirm and forward', () => {
    const regular = detectForwardingVerificationEmail({
      from: 'Accounts Payable <billing@acme.example>',
      subject: 'Re: Invoice #1042 - please confirm before we forward to finance',
      text: 'Hi, can you confirm the PO number on Invoice #1042 so we can forward it for payment?',
      senderAuthStatus: 'pass',
    });
    expect(regular).toBeNull();
  });

  it('catches bill+ verification without creating drafts or calling LLM, is idempotent, and isolates orgs', async () => {
    dbHandle = await createTestDb();
    const orgA = await seedWorkspace(dbHandle.db, {
      email: 'owner-a@example.com',
      name: 'Org Alpha',
      plan: 'pro',
    });
    const orgB = await seedWorkspace(dbHandle.db, {
      email: 'owner-b@example.com',
      name: 'Org Beta',
      plan: 'pro',
    });

    const slugA = await ensureOrgInboundSlug(dbHandle.db, orgA.organization.id);
    const billAddrA = buildOrgInboundAddress('bill', slugA);
    const routingA = parseInboundRoutingAddress([billAddrA]);
    expect(routingA).not.toBeNull();

    const llmSpy = vi.fn(async () => {
      throw new Error('LLM should never be called for forwarding verification emails');
    });
    setLlmFetchForTests(llmSpy);

    const payload = {
      routing: routingA!,
      emailId: 'email_fwd_bill_001',
      from: 'forwarding-noreply@google.com',
      subject: 'Gmail Forwarding Confirmation - Receive Mail from owner-a@example.com',
      text: [
        'owner-a@example.com has requested to automatically forward mail to your email address.',
        'Confirmation code: 551122334',
        'https://mail-settings.google.com/mail/vf-bill-001',
      ].join('\n'),
      headers: {
        'Authentication-Results': 'mx.resend.com; spf=pass; dkim=pass; dmarc=pass',
      },
      now: new Date(),
    };

    const first = await handleBillInboundEmail(dbHandle.db, payload);
    expect(first).toMatchObject({
      handled: true,
      organizationId: orgA.organization.id,
      forwardingVerification: true,
      senderAuthStatus: 'pass',
    });
    expect(first.duplicate).toBeUndefined();
    expect(llmSpy).not.toHaveBeenCalled();

    // Replay same emailId -> idempotent duplicate
    const replay = await handleBillInboundEmail(dbHandle.db, payload);
    expect(replay).toMatchObject({
      handled: true,
      duplicate: true,
      organizationId: orgA.organization.id,
      forwardingVerification: true,
    });

    const drafts = await dbHandle.db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.organizationId, orgA.organization.id));
    expect(drafts).toHaveLength(0);

    const actions = await dbHandle.db
      .select()
      .from(schema.agentActions)
      .where(eq(schema.agentActions.organizationId, orgA.organization.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]?.actionType).toBe('inbound.forwarding_verification_received');
    expect(actions[0]?.entityType).toBe('inbound_verification');
    expect(actions[0]?.trustMode).toBe('deterministic');
    expect(actions[0]?.status).toBe('executed');

    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, orgA.organization.id));
    expect(
      audits.filter((row) => row.action === 'autopilot.forwarding_verification_received')
    ).toHaveLength(1);

    // Org A policy GET surfaces the confirmation code
    const sessionSpy = vi.spyOn(sessionModule, 'requireOrgContext');
    sessionSpy.mockResolvedValue(orgA);

    const resA = await POLICY_GET(new Request('http://localhost/api/v1/autopilot/policy'));
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as {
      forwardingStatus: {
        forwardedDraftsCount: number;
        arRepliesCount: number;
        recentVerifications: Array<{
          provider: string;
          targetKind: string;
          confirmationCode: string | null;
          confirmationUrl: string | null;
          senderAuthStatus: string;
        }>;
      };
    };
    expect(bodyA.forwardingStatus.forwardedDraftsCount).toBe(0);
    expect(bodyA.forwardingStatus.arRepliesCount).toBe(0);
    expect(bodyA.forwardingStatus.recentVerifications).toHaveLength(1);
    expect(bodyA.forwardingStatus.recentVerifications[0]).toMatchObject({
      provider: 'gmail',
      targetKind: 'bill',
      confirmationCode: '551122334',
      confirmationUrl: 'https://mail-settings.google.com/mail/vf-bill-001',
      senderAuthStatus: 'pass',
    });

    // Org B NEVER sees Org A's confirmation code
    sessionSpy.mockResolvedValue(orgB);

    const resB = await POLICY_GET(new Request('http://localhost/api/v1/autopilot/policy'));
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as {
      forwardingStatus: { recentVerifications: unknown[] };
    };
    expect(bodyB.forwardingStatus.recentVerifications).toHaveLength(0);
  });

  it('catches ar+ verification without creating AR threads or pausing open invoice reminders', async () => {
    dbHandle = await createTestDb();
    const orgA = await seedWorkspace(dbHandle.db, {
      email: 'owner-ar@example.com',
      name: 'Org AR Verify',
      plan: 'pro',
    });

    const [openInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: orgA.organization.id,
        invoiceNumber: 'INV-4001',
        publicToken: 'tok_ar_verify_4001',
        status: 'Sent',
        currencyCode: 'USD',
        grandTotalMu: 150000,
        balanceDueMu: 150000,
        reminderEnabled: true,
        clientSnapshot: {
          name: 'Client One',
          email: 'forwarding-noreply@google.com',
          address: '',
        },
        issuerSnapshot: {
          name: 'Studio A',
          ownerName: '',
          email: 'owner-ar@example.com',
          phone: '',
          website: '',
          address: '',
          taxId: '',
          documentType: 'invoice',
        },
        issueDate: '2026-12-01',
        dueDate: '2026-12-31',
      })
      .returning();

    const slugA = await ensureOrgInboundSlug(dbHandle.db, orgA.organization.id);
    const arAddrA = buildOrgInboundAddress('ar', slugA);
    const routingA = parseInboundRoutingAddress([arAddrA]);
    expect(routingA).not.toBeNull();

    const res = await handleArInboundEmailReply(dbHandle.db, {
      routing: routingA!,
      emailId: 'email_fwd_ar_001',
      from: 'forwarding-noreply@google.com',
      subject: 'Gmail Forwarding Confirmation for INV-4001',
      text: 'Confirmation code: 778899001\nhttps://mail-settings.google.com/mail/vf-ar-001',
      headers: {
        'Authentication-Results': 'mx.resend.com; spf=pass; dkim=pass; dmarc=pass',
      },
      now: new Date(),
    });

    expect(res).toEqual({
      handled: true,
      organizationId: orgA.organization.id,
      forwardingVerification: true,
      senderAuthStatus: 'pass',
    });

    const threads = await dbHandle.db
      .select()
      .from(schema.arInboxThreads)
      .where(eq(schema.arInboxThreads.organizationId, orgA.organization.id));
    expect(threads).toHaveLength(0);

    const [reloadedInv] = await dbHandle.db
      .select({ reminderEnabled: schema.invoices.reminderEnabled })
      .from(schema.invoices)
      .where(eq(schema.invoices.id, openInv.id));
    expect(reloadedInv?.reminderEnabled).toBe(true);

    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(orgA);

    const policyRes = await POLICY_GET(new Request('http://localhost/api/v1/autopilot/policy'));
    const body = (await policyRes.json()) as {
      forwardingStatus: {
        recentVerifications: Array<{ targetKind: string; confirmationCode: string | null }>;
      };
    };
    expect(body.forwardingStatus.recentVerifications[0]).toMatchObject({
      targetKind: 'ar',
      confirmationCode: '778899001',
    });
  });
});
