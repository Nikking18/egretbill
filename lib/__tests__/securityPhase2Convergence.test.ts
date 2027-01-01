import { deflateSync } from 'node:zlib';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';
import { PATCH as ADMIN_WORKSPACE_PATCH } from '../../app/api/admin/workspaces/[id]/route';
import { GET as DEV_MAGIC_LINK_GET } from '../../app/api/auth/dev-magic-link/route';
import { POST as SAVE_OFFER_POST } from '../../app/api/billing/save-offer/route';
import { POST as BILLING_WEBHOOK_POST } from '../../app/api/billing/webhook/route';
import { POST as CLIENT_ACTION_POST } from '../../app/api/i/[token]/client-action/route';
import { POST as HUB_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { GET as AUTOPILOT_DRAFTS_GET, POST as AUTOPILOT_DRAFTS_POST } from '../../app/api/v1/autopilot/drafts/route';
import { POST as AUTOPILOT_DRAFT_APPROVE_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { GET as AUTOPILOT_INBOX_GET } from '../../app/api/v1/autopilot/inbox/route';
import { GET as AUTOPILOT_POLICY_GET } from '../../app/api/v1/autopilot/policy/route';
import { GET as EXPORT_PACK_GET } from '../../app/api/v1/exports/pack/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { DELETE as ATTACHMENT_DELETE } from '../../app/api/v1/invoices/[id]/attachments/[attachmentId]/route';
import { POST as ATTACHMENT_POST } from '../../app/api/v1/invoices/[id]/attachments/route';
import { POST as CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import { POST as PROGRESS_DRAW_POST } from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { POST as RECORD_PAYMENT_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { PUT as INVOICE_PUT } from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as INVOICES_BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import { GET as TAX_SUMMARY_PDF_GET } from '../../app/api/v1/reports/tax-summary/pdf/route';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as RESEND_WEBHOOK_POST } from '../../app/api/webhooks/resend/route';
import { setLlmFetchForTests } from '../adapters/llmExtractionProvider';
import { getBillingProvider } from '../billing/dodo';
import { processBillingEvent } from '../billing/sync';
import { createBlankInvoice } from '../invoiceDefaults';
import { policyFor, renderInvoicePdf } from '../pdf/render';
import { sanitizeSafeUrl } from '../safeUrl';
import { computeInvoiceApprovalFingerprint, getLatestInvoiceApprovals } from '../server/approvals';
import { validateAttachmentBuffer } from '../server/attachments';
import * as schema from '../server/db/schema';
import { loadPublicInvoiceByToken } from '../server/delivery';
import { checkDualApprovalForSend, getInvoiceMaterialEditorUserIds, requiresDualApproval } from '../server/dualApproval';
import {
  extractBareEmail,
  sanitizeInboundEmailHtml,
  setResendClientForTests,
} from '../server/email';
import { ApiError } from '../server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
  extractSenderAuthStatus,
  handleArInboundEmailReply,
  handleBillInboundEmail,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { clientIp } from '../server/ip';
import { runMigrationImport } from '../server/migration';
import { consumeFreeMonthlyQuota, refundFreeMonthlyQuota } from '../server/monthlyQuota';
import { MemoryQuotaStore, setQuotaStore } from '../server/quota';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { MigrationImportSchema } from '../server/schemas';
import * as sessionModule from '../server/session';
import type { OrgContext } from '../server/session';
import { loadPublicStatementByToken } from '../server/statements';
import { evaluateAutopilotGates } from '../server/trustDial';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(url: string, method: string, body?: unknown, headers?: Record<string, string>) {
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

async function expectValidation400(buf: Buffer, label: string) {
  let caught: unknown;
  try {
    await validateAttachmentBuffer(buf);
  } catch (err) {
    caught = err;
  }
  expect(caught, `Expected ${label} to be rejected`).toBeInstanceOf(ApiError);
  expect((caught as ApiError).status, `Expected 400 for ${label}`).toBe(400);
}

describe('Phase 2 Security Convergence Regression Suite', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  // =========================================================================
  // 1. SEC-11 PDF Scanner
  // =========================================================================
  describe('1. SEC-11 PDF Scanner', () => {
    it('rejects all 8 adversarial PDF bypass vectors with 400 while allowing valid @react-pdf/renderer PDFs', async () => {
      const disguisedObjStmPayload = deflateSync(Buffer.from('1 0 << /JavaScript 2 0 R >>'));
      const vectors: Array<[string, Buffer]> = [
        [
          'ObjStm disguised with /Length1 and /Subtype /Image',
          Buffer.concat([
            Buffer.from(
              `%PDF-1.4\n1 0 obj\n<< /Type /ObjStm /Subtype /Image /Length1 ${disguisedObjStmPayload.length} /Filter /FlateDecode /Length ${disguisedObjStmPayload.length} >>\nstream\n`,
              'latin1'
            ),
            disguisedObjStmPayload,
            Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
          ]),
        ],
        [
          'whole-PDF /Length jump-over-endstream',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Length 999999 >>\nstream\nhello\nendstream\nendobj\n2 0 obj\n<< /S /JavaScript >>\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          '/LZWDecode on /ObjStm',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /ObjStm /Filter /LZWDecode /Length 4 >>\nstream\nabcd\nendstream\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          'corrupted FlateDecode stream trailer',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length 12 >>\nstream\nnot-valid-zl\nendstream\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          'unreferenced /AA << /E << /S /URI ... >> >>',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /AA << /E << /S /URI /URI (https://evil.test) >> >> >>\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          '/URI (javascript:alert(1))',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /Action /S /URI /URI (javascript:alert(1)) >>\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          '/AcroForm interactive form',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /AcroForm << /Fields [] >> >>\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          '/Widget annotation',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /Annot /Subtype /Widget >>\nendobj\n%%EOF\n',
            'latin1'
          ),
        ],
        [
          'post-%%EOF <script> payload',
          Buffer.from(
            '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n<script>alert(1)</script>\n',
            'latin1'
          ),
        ],
      ];

      for (const [label, buf] of vectors) {
        await expectValidation400(buf, label);
      }

      const sampleInvoice = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-SEC11-OK');
      sampleInvoice.clientName = 'Valid PDF Client';
      sampleInvoice.lineItems = [
        {
          id: 'li-1',
          description: 'Security Audit',
          quantity: 1,
          unitType: 'flat',
          unitPrice: 500,
          discount: 0,
          taxable: false,
        },
      ];
      const realPdf = await renderInvoicePdf(sampleInvoice, DEFAULT_BUSINESS_PROFILE, policyFor('free'));
      const validated = await validateAttachmentBuffer(realPdf);
      expect(validated.contentType).toBe('application/pdf');
      expect(validated.sizeBytes).toBeGreaterThan(500);
    });
  });

  // =========================================================================
  // 2. SEC-10 Inbound Routing
  // =========================================================================
  describe('2. SEC-10 Inbound Routing', () => {
    it('extracts trailing angle-bracket address, enforces strict DMARC+SPF/DKIM auth, drops invalid HMACs without support forwarding, and blocks unknown-auth verification/reopen', async () => {
      // Display-name spoofing: quoted victim address before real attacker address
      expect(extractBareEmail('"Client <victim@client.com>" <attacker@attacker.com>')).toBe(
        'attacker@attacker.com'
      );

      // Sender auth edge cases: all 3 spoofed / unaligned headers must NOT return 'pass'
      expect(
        extractSenderAuthStatus({
          'Authentication-Results': 'mx.resend.dev; spf=pass dkim=pass dmarc=none',
        })
      ).toBe('unknown');
      expect(
        extractSenderAuthStatus({
          'Authentication-Results':
            'mx.resend.dev; spf=none smtp.mailfrom=dkim=pass.dmarc=pass@attacker.com',
        })
      ).toBe('unknown');
      expect(
        extractSenderAuthStatus({
          'Authentication-Results':
            'mx.resend.dev; arc=pass (i=1 spf=pass dkim=pass dmarc=pass) dmarc=none',
        })
      ).toBe('unknown');
      expect(
        extractSenderAuthStatus({
          'Authentication-Results': 'mx.resend.dev; spf=pass; dkim=pass; dmarc=pass',
        })
      ).toBe('pass');

      // Failed bill+ / ar+ HMACs must NOT fall back to SUPPORT_FORWARD_TO
      dbHandle = await createTestDb();
      process.env.RESEND_API_KEY = 're_test_key';
      process.env.SUPPORT_FORWARD_TO = 'support-inbox@egretbill.com';
      delete process.env.RESEND_WEBHOOK_SECRET;
      const sendSpy = vi.fn(async () => ({ data: { id: 'fwd_should_not_run' }, error: null }));
      setResendClientForTests({
        emails: {
          send: sendSpy,
          receiving: { get: vi.fn() },
        },
      } as never);

      for (const badRecipient of [
        'bill+acme.000000000000@egretbill.com',
        'ar+acme.000000000000@egretbill.com',
      ]) {
        const res = await RESEND_WEBHOOK_POST(
          new Request('http://localhost:3000/api/webhooks/resend', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'svix-id': `msg_${badRecipient}`,
              'svix-timestamp': String(Math.floor(Date.now() / 1000)),
              'svix-signature': 'v1,unsigned',
            },
            body: JSON.stringify({
              type: 'email.received',
              data: {
                email_id: `em_${badRecipient}`,
                from: 'attacker@evil.test',
                to: [badRecipient],
                subject: 'Forged HMAC',
              },
            }),
          })
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { forwarded?: boolean; reason?: string };
        expect(body.forwarded).toBe(false);
        expect(body.reason).toBe('ignored_invalid_inbound_routing');
      }
      expect(sendSpy).not.toHaveBeenCalled();

      // senderAuthStatus === 'unknown' cannot record forwarding verification or reopen resolved AR threads
      const ctx = await seedWorkspace(dbHandle.db, { email: 'sec10@test.local', plan: 'pro' });
      const slug = await ensureOrgInboundSlug(dbHandle.db, ctx.organization.id);
      const billRouting = parseInboundRoutingAddress([buildOrgInboundAddress('bill', slug)])!;
      const arRouting = parseInboundRoutingAddress([buildOrgInboundAddress('ar', slug)])!;

      const unauthBillVerify = await handleBillInboundEmail(dbHandle.db, {
        routing: billRouting,
        emailId: 'em_unknown_fwd_verify',
        from: 'forwarding-noreply@google.com',
        subject: 'Gmail Forwarding Confirmation',
        text: 'Confirmation code: 123456789\nhttps://mail-settings.google.com/mail/vf-123',
        headers: {}, // unknown auth
      });
      expect(unauthBillVerify.forwardingVerification).toBeUndefined();
      const verifyActions = await dbHandle.db
        .select()
        .from(schema.agentActions)
        .where(
          and(
            eq(schema.agentActions.organizationId, ctx.organization.id),
            eq(schema.agentActions.actionType, 'inbound.forwarding_verification_received')
          )
        );
      expect(verifyActions).toHaveLength(0);

      const [openInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          invoiceNumber: 'INV-SEC10-AR',
          publicToken: 'tok_sec10_ar_resolved_1',
          status: 'Overdue',
          issueDate: '2026-12-01',
          dueDate: '2026-12-15',
          currencyCode: 'USD',
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
          reminderEnabled: true,
          clientSnapshot: { name: 'Client', email: 'client@buyer.test', address: '' },
        })
        .returning();

      const [resolvedThread] = await dbHandle.db
        .insert(schema.arInboxThreads)
        .values({
          organizationId: ctx.organization.id,
          invoiceId: openInv.id,
          clientEmail: 'client@buyer.test',
          subject: 'Invoice INV-SEC10-AR',
          status: 'resolved',
          autoRemindersPaused: false,
        })
        .returning();

      await handleArInboundEmailReply(dbHandle.db, {
        routing: arRouting,
        emailId: 'em_ar_unknown_reopen',
        from: 'client@buyer.test',
        subject: 'Re: INV-SEC10-AR',
        text: 'Spoofed reply with no auth',
        headers: {},
      });

      const [reloadedThread] = await dbHandle.db
        .select()
        .from(schema.arInboxThreads)
        .where(eq(schema.arInboxThreads.id, resolvedThread.id));
      expect(reloadedThread.status).toBe('resolved');
      expect(reloadedThread.autoRemindersPaused).toBe(false);
    });
  });

  // =========================================================================
  // 3. SEC-15 Trust Dial & Autopilot
  // =========================================================================
  describe('3. SEC-15 Trust Dial & Autopilot', () => {
    it('blocks currency mismatch, blocks deterministic_fallback, holds external bill+ senders, and masks policy secrets for viewer/approver', async () => {
      const basePolicy = {
        globalTrustLevel: 'autopilot' as const,
        switchRoutineReplies: true,
        switchSavedClientsAutoSend: true,
        switchNewClientsAutoSend: true,
        maxAutoAmountMu: 500_000,
        minConfidenceBps: 5000,
        dailyAutoActionLimit: 10,
      };

      // Currency mismatch (EUR / USD on JPY org) fails Gate 4
      for (const cur of ['EUR', 'USD']) {
        const res = evaluateAutopilotGates({
          policy: basePolicy,
          moduleName: 'invoice_send',
          actionCategory: 'invoice_send_saved_client',
          confidenceBps: 9800,
          extractionMode: 'llm',
          statedVsComputedMismatch: false,
          validEntityFk: true,
          recipientEmail: 'client@example.com',
          amountMu: 10_000,
          currencyCode: cur,
          defaultCurrencyCode: 'JPY',
          autoActionsToday: 0,
          emailSendingPaused: false,
        });
        expect(res.allowed).toBe(false);
        expect(res.failedGates).toContain('gate_4_currency_mismatch');
      }

      // deterministic_fallback fails Gate 2 even with minConfidenceBps: 5000
      const fallbackRes = evaluateAutopilotGates({
        policy: basePolicy,
        moduleName: 'invoice_send',
        actionCategory: 'invoice_send_saved_client',
        confidenceBps: 9900,
        extractionMode: 'deterministic_fallback',
        statedVsComputedMismatch: false,
        validEntityFk: true,
        recipientEmail: 'client@example.com',
        amountMu: 10_000,
        currencyCode: 'USD',
        defaultCurrencyCode: 'USD',
        autoActionsToday: 0,
        emailSendingPaused: false,
      });
      expect(fallbackRes.allowed).toBe(false);
      expect(fallbackRes.failedGates).toContain('gate_2_confidence_below_threshold');

      // External non-member sender to bill+ holds as 'pending' even with LLM pass + auth pass
      dbHandle = await createTestDb();
      const ctx = await seedWorkspace(dbHandle.db, { email: 'owner@sec15.test', plan: 'pro' });
      const slug = await ensureOrgInboundSlug(dbHandle.db, ctx.organization.id);
      const routing = parseInboundRoutingAddress([buildOrgInboundAddress('bill', slug)])!;
      await dbHandle.db.insert(schema.autopilotPolicies).values({
        organizationId: ctx.organization.id,
        ...basePolicy,
      });

      process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_sec15';
      process.env.CLOUDFLARE_API_TOKEN = 'cf_tok_sec15';
      setLlmFetchForTests(async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: {
              response: JSON.stringify({
                clientName: 'Buyer',
                clientEmail: 'buyer@client.test',
                clientCompany: null,
                poNumber: null,
                currencyCode: 'USD',
                dueDate: null,
                paymentTerms: 'Net 15',
                taxRatePercent: 0,
                notes: null,
                statedTotalRaw: 150,
                lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 150, taxable: false }],
                fieldConfidenceBps: {},
                overallConfidenceBps: 9900,
                isChangeOrder: false,
              }),
            },
          }),
          { status: 200 }
        )
      );

      const externalRes = await handleBillInboundEmail(dbHandle.db, {
        routing,
        emailId: 'em_sec15_ext',
        from: 'outsider@external.test',
        subject: 'Bill',
        text: 'Work $150',
        headers: { 'Authentication-Results': 'mx.resend.dev; spf=pass; dkim=pass; dmarc=pass' },
      });
      expect(externalRes.reviewStatus).toBe('pending');
      expect(externalRes.failedGates).toContain('sender_not_authorized_org_member');

      // Seed a forwarding verification row with confirmationCode
      await dbHandle.db.insert(schema.agentActions).values({
        organizationId: ctx.organization.id,
        actionType: 'inbound.forwarding_verification_received',
        entityType: 'inbound_verification',
        entityId: 'em_sec15_verify',
        trustMode: 'deterministic',
        reasoning: 'Captured verification code',
        evidenceRefsJson: {
          provider: 'gmail',
          targetKind: 'bill',
          confirmationCode: '998877665',
          confirmationUrl: 'https://mail-settings.google.com/mail/vf-sec15',
          senderAuthStatus: 'pass',
        },
        status: 'executed',
      });

      // GET /api/v1/autopilot/policy masks bill address & recentVerifications for viewer/approver
      for (const role of ['viewer', 'approver'] as const) {
        vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce({ ...ctx, role });
        const res = await AUTOPILOT_POLICY_GET(
          new Request('http://localhost:3000/api/v1/autopilot/policy')
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          inboundAddresses: { bill: string | null; ar: string };
          forwardingStatus: { recentVerifications: unknown[] };
        };
        expect(body.inboundAddresses.bill).toBeNull();
        expect(body.forwardingStatus.recentVerifications).toEqual([]);
      }

      // Owner sees bill address & verification code
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ctx);
      const ownerRes = await AUTOPILOT_POLICY_GET(
        new Request('http://localhost:3000/api/v1/autopilot/policy')
      );
      expect(ownerRes.status).toBe(200);
      const ownerBody = (await ownerRes.json()) as {
        inboundAddresses: { bill: string | null };
        forwardingStatus: { recentVerifications: Array<{ confirmationCode: string | null }> };
      };
      expect(ownerBody.inboundAddresses.bill).toContain('bill+');
      expect(ownerBody.forwardingStatus.recentVerifications[0]?.confirmationCode).toBe('998877665');
    });
  });

  // =========================================================================
  // 4. SEC-05 & SEC-04 Dual Approval & RBAC
  // =========================================================================
  describe('4. SEC-05 & SEC-04 Dual Approval & RBAC', () => {
    it('enforces cross-currency fail-closed, receipt non-exemption, progress-draw quote inheritance, accountant approve 403, PUT Draft settlement bypass guard, fingerprint coverage, non-Draft attachment RBAC, and materialEditorUserIds', async () => {
      const policy = {
        enabled: true,
        thresholdMu: 500_000,
        requireDifferentApprover: true,
        currencyCode: 'USD',
      };
      // Cross-currency returns true; 'receipt' is NOT exempt
      expect(requiresDualApproval(policy, 100, 'invoice', 'EUR', 'USD')).toBe(true);
      expect(requiresDualApproval(policy, 500_000, 'receipt', 'USD', 'USD')).toBe(true);
      // Progress draw inherits sourceQuoteGrandTotalMu even when draw total is below threshold
      expect(requiresDualApproval(policy, 150_000, 'invoice', 'USD', 'USD', 600_000)).toBe(true);

      // Fingerprint catches agreementTitle, agreementBody, clientId while ignoring server-managed late-fee line item
      const baseInv = {
        clientId: 'cli_1',
        invoiceNumber: 'INV-FP-1',
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        paymentTerms: 'Net 15',
        projectTitle: '',
        poNumber: '',
        currencyCode: 'USD',
        currencySymbol: '$',
        invoiceLanguage: 'en',
        clientSnapshot: { name: 'Client', address: '' },
        issuerSnapshot: {
          name: 'Biz',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          agreementTitle: 'MSA v1',
          agreementBody: 'Original terms',
          lateFeeAppliedAt: '2026-12-20T00:00:00.000Z',
          lateFeeAmountMu: 2500,
          lateFeeLineItemId: 'li-late-fee',
        },
        discountType: 'flat',
        discountValue: 0,
        taxRateBps: 0,
        taxRatePpm: 0,
        shippingFeeMu: 0,
        taxMode: 'exclusive',
        withholdingRateBps: 0,
        depositRequiredMu: null,
        grandTotalMu: 102_500,
        notes: '',
        paymentInstructions: '',
        paymentLink: '',
        terms: '',
      };
      const baseLine = {
        id: 'li-1',
        position: 0,
        description: 'Consulting',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 100_000,
        discountMu: 0,
        taxable: false,
      };
      const lateFeeLine = {
        id: 'li-late-fee',
        position: 1,
        description: 'Late Fee',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 2500,
        discountMu: 0,
        taxable: false,
      };
      const fpWithLateFee = computeInvoiceApprovalFingerprint(baseInv, [baseLine, lateFeeLine]);
      const fpWithoutLateFee = computeInvoiceApprovalFingerprint(
        {
          ...baseInv,
          grandTotalMu: 100_000,
          issuerSnapshot: {
            ...baseInv.issuerSnapshot,
            lateFeeAppliedAt: undefined,
            lateFeeAmountMu: undefined,
            lateFeeLineItemId: undefined,
          },
        },
        [baseLine]
      );
      expect(fpWithLateFee).toBe(fpWithoutLateFee);
      expect(
        computeInvoiceApprovalFingerprint(
          { ...baseInv, clientId: 'cli_2' },
          [baseLine, lateFeeLine]
        )
      ).not.toBe(fpWithLateFee);
      expect(
        computeInvoiceApprovalFingerprint(
          {
            ...baseInv,
            issuerSnapshot: { ...baseInv.issuerSnapshot, agreementTitle: 'MSA v2' },
          },
          [baseLine, lateFeeLine]
        )
      ).not.toBe(fpWithLateFee);
      expect(
        computeInvoiceApprovalFingerprint(
          {
            ...baseInv,
            issuerSnapshot: { ...baseInv.issuerSnapshot, agreementBody: 'Altered terms' },
          },
          [baseLine, lateFeeLine]
        )
      ).not.toBe(fpWithLateFee);

      // DB-backed RBAC & Dual Approval checks
      dbHandle = await createTestDb();
      const ownerCtx = await seedWorkspace(dbHandle.db, {
        email: 'owner@sec04.test',
        plan: 'business',
      });
      await dbHandle.db
        .update(schema.businessProfiles)
        .set({ emailVerified: true })
        .where(eq(schema.businessProfiles.organizationId, ownerCtx.organization.id));
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: {
              enabled: true,
              thresholdMu: 500_000,
              requireDifferentApprover: true,
              currencyCode: 'USD',
            },
          }),
        })
        .where(eq(schema.organization.id, ownerCtx.organization.id));

      // Seed real users & members for accountant, member, adminB
      await dbHandle.db.insert(schema.user).values([
        { id: 'usr_acct_sec04', name: 'Acct', email: 'acct@sec04.test', emailVerified: true },
        { id: 'usr_mem_sec04', name: 'Member', email: 'mem@sec04.test', emailVerified: true },
        { id: 'usr_adminb_sec04', name: 'Admin B', email: 'adminb@sec04.test', emailVerified: true },
      ]);
      await dbHandle.db.insert(schema.member).values([
        { id: 'mem_acct_sec04', organizationId: ownerCtx.organization.id, userId: 'usr_acct_sec04', role: 'accountant' },
        { id: 'mem_mem_sec04', organizationId: ownerCtx.organization.id, userId: 'usr_mem_sec04', role: 'member' },
        { id: 'mem_adminb_sec04', organizationId: ownerCtx.organization.id, userId: 'usr_adminb_sec04', role: 'admin' },
      ]);

      const accountantCtx: OrgContext = {
        ...ownerCtx,
        role: 'accountant',
        user: { ...ownerCtx.user, id: 'usr_acct_sec04', email: 'acct@sec04.test', name: 'Acct' },
      };
      const memberCtx: OrgContext = {
        ...ownerCtx,
        role: 'member',
        user: { ...ownerCtx.user, id: 'usr_mem_sec04', email: 'mem@sec04.test', name: 'Member' },
      };
      const adminBCtx: OrgContext = {
        ...ownerCtx,
        role: 'admin',
        user: { ...ownerCtx.user, id: 'usr_adminb_sec04', email: 'adminb@sec04.test', name: 'Admin B' },
      };

      // Quote ($6,000) split into Progress Draw ($2,000) inherits $6,000 -> requires Dual Approval
      const [quoteInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'QUO-SEC05-1',
          publicToken: 'tok_quo_sec05_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', email: 'client@sec04.test', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          subtotalMu: 600_000,
          grandTotalMu: 600_000,
          balanceDueMu: 600_000,
        })
        .returning();
      await dbHandle.db.insert(schema.invoiceLineItems).values({
        invoiceId: quoteInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'Big Project',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 600_000,
        discountMu: 0,
        taxable: false,
      });

      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ownerCtx);
      const drawRes = await PROGRESS_DRAW_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quoteInv.id}/progress-draw`, 'POST', {
          percent: 33.33,
          label: 'Deposit',
        }),
        { params: Promise.resolve({ id: quoteInv.id }) }
      );
      expect(drawRes.status).toBe(201);
      const { invoice: drawInv } = (await drawRes.json()) as { invoice: { id: string } };

      // Sending the $2k progress draw without approval is blocked (inherited $6k >= $5k threshold!)
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ownerCtx);
      const drawSendBlocked = await INVOICE_SEND_EMAIL_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${drawInv.id}/send-email`, 'POST', {
          to: 'client@sec04.test',
        }),
        { params: Promise.resolve({ id: drawInv.id }) }
      );
      expect(drawSendBlocked.status).toBe(403);
      const drawSendBody = (await drawSendBlocked.json()) as { error: string; message: string };
      expect(drawSendBody.error).toBe('forbidden');
      expect(drawSendBody.message).toMatch(/dual approval/i);

      // Accountant cannot POST /approve -> 403
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(accountantCtx);
      const acctApproveRes = await INVOICE_APPROVE_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${drawInv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: drawInv.id }) }
      );
      expect(acctApproveRes.status).toBe(403);

      // lastEditorUserId laundering blocked:
      // Admin B edits drawInv, then Owner performs a status-only update (or material edit);
      // Admin B is STILL in materialEditorUserIds and cannot approve!
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminBCtx);
      const adminBEdit = await INVOICE_PUT(
        jsonReq(`http://localhost:3000/api/v1/invoices/${drawInv.id}`, 'PUT', {
          invoiceNumber: 'INV-DRAW-LAUNDER',
          date: '2026-12-02',
          dueDate: '2026-12-20',
          paymentTerms: 'Net 15',
          status: 'Draft',
          clientName: 'Client',
          clientEmail: 'client@sec04.test',
          currencyCode: 'USD',
          currencySymbol: '$',
          notes: 'Admin B edited total',
          lineItems: [
            { description: 'Deposit', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false },
          ],
        }),
        { params: Promise.resolve({ id: drawInv.id }) }
      );
      expect(adminBEdit.status).toBe(200);

      // Owner writes a non-material status/payment audit row (simulating laundering attempt)
      await dbHandle.db.insert(schema.auditLogs).values({
        organizationId: ownerCtx.organization.id,
        actorUserId: ownerCtx.user.id,
        actorType: 'user',
        actorRole: 'owner',
        action: 'invoice.updated',
        entityType: 'invoice',
        entityId: drawInv.id,
        diffJson: {
          previousStatus: 'Draft',
          nextStatus: 'Draft',
          previousAmountPaidMu: 0,
          nextAmountPaidMu: 0,
        },
      });

      const matEditors = await getInvoiceMaterialEditorUserIds(
        dbHandle.db,
        ownerCtx.organization.id,
        drawInv.id
      );
      expect(matEditors.has('usr_adminb_sec04')).toBe(true);

      // Even if Admin B wasn't the absolute latest audit row, Admin B is blocked from self-approving!
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminBCtx);
      const launderApprove = await INVOICE_APPROVE_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${drawInv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: drawInv.id }) }
      );
      expect(launderApprove.status).toBe(403);

      // Also verify checkDualApprovalForSend blocks when materialEditorUserIds contains approverId
      const latestMap = await getLatestInvoiceApprovals(
        dbHandle.db,
        ownerCtx.organization.id,
        [drawInv.id]
      );
      expect(latestMap.get(drawInv.id)).toBeUndefined();
      const syntheticCheck = checkDualApprovalForSend({
        policy,
        invoice: {
          ...baseInv,
          grandTotalMu: 600_000,
          createdByUserId: 'someone_else',
          currencyCode: 'USD',
        },
        defaultCurrencyCode: 'USD',
        lineItems: [baseLine],
        latestApproval: {
          invoiceId: drawInv.id,
          approvedAt: new Date().toISOString(),
          approvedByUserId: 'usr_adminb_sec04',
          approvedByName: 'Admin B',
          approvedByRole: 'admin',
          note: null,
          approvalFingerprint: computeInvoiceApprovalFingerprint(
            { ...baseInv, grandTotalMu: 600_000 },
            [baseLine]
          ),
          auditLogId: 'aud_1',
          lastEditorUserId: ownerCtx.user.id,
          materialEditorUserIds: ['usr_adminb_sec04'],
        },
      });
      expect(syntheticCheck.ok).toBe(false);

      // Non-Draft attachment RBAC: member cannot POST or DELETE attachments on Sent invoice (403)
      const [sentInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'INV-ATT-RBAC',
          publicToken: 'tok_att_rbac_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          grandTotalMu: 700_000,
          balanceDueMu: 100_000,
          amountPaidMu: 600_000,
        })
        .returning();
      await dbHandle.db.insert(schema.invoiceLineItems).values({
        invoiceId: sentInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'Sent work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 700_000,
        discountMu: 0,
        taxable: false,
      });
      await dbHandle.db.insert(schema.payments).values({
        organizationId: ownerCtx.organization.id,
        invoiceId: sentInv.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_sec04_sent',
        amountMu: 600_000,
        currencyCode: 'USD',
        status: 'succeeded',
      });
      const [existingAtt] = await dbHandle.db
        .insert(schema.invoiceAttachments)
        .values({
          organizationId: ownerCtx.organization.id,
          invoiceId: sentInv.id,
          fileName: 'scope.png',
          contentType: 'image/png',
          sizeBytes: 64,
          storageKey: 'attachments/test/scope.png',
          sha256: 'abc',
        })
        .returning();

      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      const fd = new FormData();
      fd.append('file', new File([png1x1], 'test.png', { type: 'image/png' }));
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const attPostRes = await ATTACHMENT_POST(
        new Request(`http://localhost:3000/api/v1/invoices/${sentInv.id}/attachments`, {
          method: 'POST',
          headers: { origin: 'http://localhost:3000' },
          body: fd,
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(attPostRes.status).toBe(403);

      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const attDelRes = await ATTACHMENT_DELETE(
        jsonReq(
          `http://localhost:3000/api/v1/invoices/${sentInv.id}/attachments/${existingAtt.id}`,
          'DELETE'
        ),
        { params: Promise.resolve({ id: sentInv.id, attachmentId: existingAtt.id }) }
      );
      expect(attDelRes.status).toBe(403);

      // PUT status: 'Draft' settling below settledBeforeMu enforces invoice:privileged_state & Dual Approval
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const putMemberBypass = await INVOICE_PUT(
        jsonReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}`, 'PUT', {
          invoiceNumber: 'INV-ATT-RBAC',
          date: '2026-12-01',
          dueDate: '2026-12-20',
          paymentTerms: 'Net 15',
          status: 'Draft',
          clientName: 'Client',
          currencyCode: 'USD',
          currencySymbol: '$',
          lineItems: [
            { description: 'Reduced to 5500 below 6000 paid', quantity: 1, unitType: 'flat', unitPrice: 5500, discount: 0, taxable: false },
          ],
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(putMemberBypass.status).toBe(403);

      // Owner has invoice:privileged_state, so passes RBAC, and STILL hits Dual Approval (effectiveTargetStatus = 'Paid', 550_000 >= 500_000)
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ownerCtx);
      const putOwnerDual = await INVOICE_PUT(
        jsonReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}`, 'PUT', {
          invoiceNumber: 'INV-ATT-RBAC',
          date: '2026-12-01',
          dueDate: '2026-12-20',
          paymentTerms: 'Net 15',
          status: 'Draft',
          clientName: 'Client',
          currencyCode: 'USD',
          currencySymbol: '$',
          lineItems: [
            { description: 'Reduced to 5500 below 6000 paid', quantity: 1, unitType: 'flat', unitPrice: 5500, discount: 0, taxable: false },
          ],
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(putOwnerDual.status).toBe(403);
      expect(((await putOwnerDual.json()) as { error: string }).error).toBe('dual_approval_required');
    });
  });

  // =========================================================================
  // 5. SEC-07 Billing & Entitlements
  // =========================================================================
  describe('5. SEC-07 Billing & Entitlements', () => {
    it('ignores post-detach webhooks and out-of-order payment.failed, blocks Free routes with 403 plan_required, strips saveOffer.code for non-billing members, and blocks double-redemption', async () => {
      dbHandle = await createTestDb();
      process.env.ADMIN_EMAILS = 'nikhilkhanpara@gmail.com';
      const ownerCtx = await seedWorkspace(dbHandle.db, {
        email: 'owner@sec07.test',
        plan: 'pro',
        subscriptionStatus: 'active',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingCustomerId: 'cus_sec07_1',
          billingSubscriptionId: 'sub_sec07_detached',
        })
        .where(eq(schema.organization.id, ownerCtx.organization.id));

      // Admin detaches subscription -> sets Free + records detachedSubId in metadata
      vi.spyOn(sessionModule, 'getAuthenticatedIdentity').mockResolvedValueOnce({
        user: {
          id: 'usr_super_admin',
          email: 'nikhilkhanpara@gmail.com',
          emailVerified: true,
          name: 'Super Admin',
          image: null,
          trialClaimedAt: null,
          activeOrganizationId: null,
        },
        sessionId: 'sess_admin',
        provider: 'better-auth',
      });
      const detachRes = await ADMIN_WORKSPACE_PATCH(
        jsonReq(`http://localhost:3000/api/admin/workspaces/${ownerCtx.organization.id}`, 'PATCH', {
          action: 'set_plan',
          plan: 'free',
          clearBillingSubscription: true,
        }),
        { params: Promise.resolve({ id: ownerCtx.organization.id }) }
      );
      expect(detachRes.status).toBe(200);

      // Post-detach subscription.renewed / active webhook is ignored -> org stays Free!
      const postDetachRes = await processBillingEvent({
        kind: 'subscription_sync',
        id: 'evt_post_detach_renewed',
        type: 'subscription.renewed',
        provider: 'dodo',
        eventTimestamp: new Date(Date.now() + 60_000),
        snapshot: {
          provider: 'dodo',
          organizationId: ownerCtx.organization.id,
          customerId: 'cus_sec07_1',
          subscriptionId: 'sub_sec07_detached',
          sourceSubscriptionId: 'sub_sec07_detached',
          seatItemId: null,
          plan: 'pro',
          subscriptionStatus: 'active',
          billingInterval: 'month',
          seatsPurchased: 1,
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
          cancelAtPeriodEnd: false,
          trialEndsAt: null,
        },
      });
      expect(postDetachRes.stale).toBe(true);

      // Out-of-order payment.failed ignored when org has no active billingSubscriptionId
      const oooFailRes = await processBillingEvent({
        kind: 'payment_failed',
        id: 'evt_ooo_payment_failed',
        type: 'payment.failed',
        provider: 'dodo',
        organizationId: ownerCtx.organization.id,
        customerId: 'cus_sec07_1',
        subscriptionId: 'sub_sec07_other',
        eventTimestamp: new Date(Date.now() + 120_000),
      });
      expect(oooFailRes.stale).toBe(true);

      const [orgAfterWebhooks] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ownerCtx.organization.id));
      expect(orgAfterWebhooks.plan).toBe('free');
      expect(orgAfterWebhooks.billingSubscriptionId).toBeNull();

      // Free workspace blocked (403 plan_required) across gated routes
      const freeCtx = await seedWorkspace(dbHandle.db, { email: 'free@sec07.test', plan: 'free' });
      const [freeInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: freeCtx.organization.id,
          createdByUserId: freeCtx.user.id,
          invoiceNumber: 'INV-FREE-SEC07',
          publicToken: 'tok_free_sec07_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Client', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
        })
        .returning();
      const [freeDraft] = await dbHandle.db
        .insert(schema.inboundDrafts)
        .values({
          organizationId: freeCtx.organization.id,
          sourceChannel: 'paste',
          subject: 'Free',
          rawSanitizedText: 'Work $100',
          extractedJson: {},
        })
        .returning();

      const assertPlanRequired = async (res: Response, label: string) => {
        expect(res.status, label).toBe(403);
        const body = (await res.json()) as { error?: string };
        expect(body.error, label).toBe('plan_required');
      };

      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(freeCtx);
      await assertPlanRequired(
        await EXPORT_PACK_GET(new Request('http://localhost:3000/api/v1/exports/pack')),
        'exports/pack'
      );
      await assertPlanRequired(
        await TAX_SUMMARY_PDF_GET(new Request('http://localhost:3000/api/v1/reports/tax-summary/pdf')),
        'tax-summary/pdf'
      );
      await assertPlanRequired(
        await INVOICES_BATCH_POST(
          jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
            action: 'export_zip',
            invoiceIds: [freeInv.id],
          })
        ),
        'batch export_zip'
      );
      await assertPlanRequired(
        await AUTOPILOT_POLICY_GET(new Request('http://localhost:3000/api/v1/autopilot/policy')),
        'autopilot/policy'
      );
      await assertPlanRequired(
        await AUTOPILOT_DRAFTS_GET(new Request('http://localhost:3000/api/v1/autopilot/drafts')),
        'autopilot/drafts GET'
      );
      await assertPlanRequired(
        await AUTOPILOT_DRAFTS_POST(
          jsonReq('http://localhost:3000/api/v1/autopilot/drafts', 'POST', {
            rawText: 'Work $100 for client',
          })
        ),
        'autopilot/drafts POST'
      );
      await assertPlanRequired(
        await AUTOPILOT_DRAFT_APPROVE_POST(
          jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${freeDraft.id}/approve`, 'POST', {}),
          { params: Promise.resolve({ id: freeDraft.id }) }
        ),
        'autopilot/drafts/approve'
      );
      await assertPlanRequired(
        await AUTOPILOT_INBOX_GET(new Request('http://localhost:3000/api/v1/autopilot/inbox')),
        'autopilot/inbox'
      );
      await assertPlanRequired(
        await CHANGE_ORDER_POST(
          jsonReq(`http://localhost:3000/api/v1/invoices/${freeInv.id}/change-order`, 'POST', {
            scopeText: 'Add extra consulting hours',
          }),
          { params: Promise.resolve({ id: freeInv.id }) }
        ),
        'change-order'
      );

      // saveOffer.code stripped for non-billing members + double-redemption blocked
      const paidCtx = await seedWorkspace(dbHandle.db, {
        email: 'paid@sec07.test',
        plan: 'pro',
        subscriptionStatus: 'active',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingSubscriptionId: 'sub_save_offer_1',
        })
        .where(eq(schema.organization.id, paidCtx.organization.id));

      const [updatedPaidOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, paidCtx.organization.id));
      const livePaidCtx: OrgContext = { ...paidCtx, organization: updatedPaidOrg };

      for (const nonBillingRole of ['admin', 'member', 'accountant', 'approver', 'viewer'] as const) {
        vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce({
          ...livePaidCtx,
          role: nonBillingRole,
        });
        const wsRes = await WORKSPACE_GET(new Request('http://localhost:3000/api/v1/workspace'));
        expect(wsRes.status).toBe(200);
        const wsBody = (await wsRes.json()) as {
          saveOffer: { code: string | null };
          organization: { saveOfferCode: string | null };
        };
        expect(wsBody.saveOffer.code, nonBillingRole).toBeNull();
        expect(wsBody.organization.saveOfferCode, nonBillingRole).toBeNull();
      }

      const provider = getBillingProvider();
      vi.spyOn(provider, 'isConfigured').mockReturnValue(true);
      vi.spyOn(provider, 'applySubscriptionDiscount').mockResolvedValue(undefined);
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(livePaidCtx);

      const claim1 = await SAVE_OFFER_POST(
        jsonReq('http://localhost:3000/api/billing/save-offer', 'POST')
      );
      expect(claim1.status).toBe(200);
      const claim2 = await SAVE_OFFER_POST(
        jsonReq('http://localhost:3000/api/billing/save-offer', 'POST')
      );
      expect(claim2.status).toBe(409);
      expect(((await claim2.json()) as { error: string }).error).toBe('save_offer_already_claimed');
    });
  });

  // =========================================================================
  // 6. SEC-08 Public Portals
  // =========================================================================
  describe('6. SEC-08 Public Portals', () => {
    it('excludes unsent Paid invoices on Free statements, blocks /s/[token]/message on Free, scrubs public invoice internals/voided attachments, and omits raw statementUrl from agent_actions', async () => {
      dbHandle = await createTestDb();
      const now = new Date();
      const freeCtx = await seedWorkspace(dbHandle.db, { email: 'pub@sec08.test', plan: 'free' });
      const stmtToken = 'stmt_sec08_tok_1234567890';
      const [client] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: freeCtx.organization.id,
          name: 'Portal Client',
          email: 'portal@client.test',
          statementToken: stmtToken,
        })
        .returning();

      // Only unsent Paid invoice -> Free /s/[token] must return null (0 sent items)
      await dbHandle.db.insert(schema.invoices).values({
        organizationId: freeCtx.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-UNSENT-PAID-08',
        publicToken: 'tok_unsent_paid_08_abcdef',
        status: 'Paid',
        sentAt: null,
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        grandTotalMu: 15_000,
        amountPaidMu: 15_000,
        balanceDueMu: 0,
        clientSnapshot: { name: 'Portal Client', address: '' },
      });
      expect(await loadPublicStatementByToken(stmtToken)).toBeNull();

      // Add a sent open invoice -> statement loads, still excludes unsent Paid, and /s/[token]/message returns 403 plan_required on Free
      await dbHandle.db.insert(schema.invoices).values({
        organizationId: freeCtx.organization.id,
        clientId: client.id,
        invoiceNumber: 'INV-SENT-OPEN-08',
        publicToken: 'tok_sent_open_08_abcdef',
        status: 'Sent',
        sentAt: now,
        issueDate: '2026-12-02',
        dueDate: '2026-12-20',
        currencyCode: 'USD',
        grandTotalMu: 20_000,
        balanceDueMu: 20_000,
        clientSnapshot: { name: 'Portal Client', address: '' },
      });
      const freeStmt = await loadPublicStatementByToken(stmtToken);
      expect(freeStmt).not.toBeNull();
      expect(freeStmt!.paidInvoices).toHaveLength(0);

      const freeMsgRes = await HUB_MESSAGE_POST(
        new Request(`http://localhost:3000/api/s/${stmtToken}/message`, {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            senderName: 'Client',
            senderEmail: 'portal@client.test',
            topic: 'question',
            message: 'Can I pay next week?',
          }),
        }),
        { params: Promise.resolve({ token: stmtToken }) }
      );
      expect(freeMsgRes.status).toBe(403);
      expect(((await freeMsgRes.json()) as { error: string }).error).toBe('plan_required');

      // loadPublicInvoiceByToken scrubs internal fields and voided attachments
      const proCtx = await seedWorkspace(dbHandle.db, { email: 'pro@sec08.test', plan: 'pro' });
      const [proClient] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: proCtx.organization.id,
          name: 'Pro Client',
          email: 'pro@client.test',
          statementToken: 'stmt_pro_sec08_12345678',
        })
        .returning();
      const [voidedPubInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          clientId: proClient.id,
          invoiceNumber: 'INV-PUB-SCRUB-1',
          publicToken: 'tok_pub_scrub_12345678',
          status: 'Cancelled',
          sentAt: now,
          voidedAt: now,
          voidReason: 'Canceled',
          issueDate: '2026-12-05',
          currencyCode: 'USD',
          grandTotalMu: 30_000,
          balanceDueMu: 0,
          reminderSnoozedUntil: '2026-12-30',
          clientSnapshot: { name: 'Pro Client', email: 'pro@client.test', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            lateFeeRule: { enabled: true, mode: 'percent', value: 5, graceDays: 3, label: 'Late Fee' },
          },
        })
        .returning();
      await dbHandle.db.insert(schema.invoiceAttachments).values({
        organizationId: proCtx.organization.id,
        invoiceId: voidedPubInv.id,
        fileName: 'secret.pdf',
        contentType: 'application/pdf',
        sizeBytes: 100,
        storageKey: 'attachments/pro/secret.pdf',
        sha256: 'deadbeef',
      });

      const scrubbedBundle = await loadPublicInvoiceByToken('tok_pub_scrub_12345678');
      expect(scrubbedBundle).not.toBeNull();
      expect(scrubbedBundle!.invoice.createdByUserId).toBeNull();
      expect(scrubbedBundle!.invoice.lateFeeRule).toBeNull();
      expect(scrubbedBundle!.invoice.reminderSnoozedUntil).toBeNull();
      expect(scrubbedBundle!.invoice.attachments).toEqual([]);
      expect(scrubbedBundle!.attachments).toEqual([]);

      // agent_actions does not store raw statementUrl on request_w9
      const [openProInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          clientId: proClient.id,
          invoiceNumber: 'INV-PUB-W9-1',
          publicToken: 'tok_pub_w9_1234567890',
          status: 'Sent',
          sentAt: now,
          issueDate: '2026-12-05',
          currencyCode: 'USD',
          grandTotalMu: 30_000,
          balanceDueMu: 30_000,
          clientSnapshot: { name: 'Pro Client', email: 'pro@client.test', address: '' },
        })
        .returning();

      const w9Res = await CLIENT_ACTION_POST(
        new Request('http://localhost:3000/api/i/tok_pub_w9_1234567890/client-action', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({ action: 'request_w9', note: 'Need W-9' }),
        }),
        { params: Promise.resolve({ token: 'tok_pub_w9_1234567890' }) }
      );
      expect(w9Res.status).toBe(200);
      const w9Body = (await w9Res.json()) as { statementUrl: string | null };
      expect(w9Body.statementUrl).toBe('/s/stmt_pro_sec08_12345678');

      const [w9Action] = await dbHandle.db
        .select()
        .from(schema.agentActions)
        .where(
          and(
            eq(schema.agentActions.organizationId, proCtx.organization.id),
            eq(schema.agentActions.entityId, openProInv.id)
          )
        );
      expect(JSON.stringify(w9Action.evidenceRefsJson)).not.toContain('stmt_pro_sec08_12345678');
      expect((w9Action.evidenceRefsJson as Record<string, unknown>).statementUrl).toBeUndefined();
      expect((w9Action.evidenceRefsJson as Record<string, unknown>).hasStatementLink).toBe(true);
    });
  });

  // =========================================================================
  // 7. SEC-12, SEC-14, SEC-16, SEC-17, SEC-18, SEC-19, SEC-06
  // =========================================================================
  describe('7. SEC-12, SEC-14, SEC-16, SEC-17, SEC-18, SEC-19, SEC-06', () => {
    it('blocks SSRF hosts, hardens migration prototype/status/clamping, enforces immutable audit_logs trigger, sanitizes HTML linearly, rejects oversized/null webhooks, enforces proxy hops, protects concurrent quota grace, sets sandbox CSP on all 11 export routes, and hides dev-magic-link under VERCEL_ENV', async () => {
      // SEC-12: sanitizeSafeUrl rejects trailing-dot localhost, IPv4-compatible IPv6, nip.io, TEST-NET-1
      for (const badUrl of [
        'https://localhost.',
        'http://[::127.0.0.1]',
        'https://127.0.0.1.nip.io',
        'https://192.0.2.1',
      ]) {
        expect(
          sanitizeSafeUrl(badUrl, ['https:', 'http:'], { rejectPrivateHosts: true }),
          badUrl
        ).toBeNull();
      }

      // SEC-14: MigrationImportSchema strips __proto__/constructor & runMigrationImport sets voidedAt + clamps amountPaidMu
      const pollutedJson = JSON.parse(
        '{"source":"json_backup","__proto__":{"polluted":true},"constructor":{"bad":1},"invoices":[{"invoiceNumber":"INV-CANC-IMP","status":"Cancelled","date":"2026-12-01","amountPaid":99999,"lineItems":[{"description":"Item","quantity":1,"unitType":"flat","unitPrice":100,"discount":0,"taxable":false}]}]}'
      ) as unknown;
      const parsedMig = MigrationImportSchema.parse(pollutedJson);
      expect(Object.prototype.hasOwnProperty.call(parsedMig, 'polluted')).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      dbHandle = await createTestDb();
      const migCtx = await seedWorkspace(dbHandle.db, { email: 'mig@sec14.test', plan: 'pro' });
      const migRes = await runMigrationImport(migCtx, parsedMig);
      expect(migRes.imported.invoices).toBe(1);

      const [importedInv] = await dbHandle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.organizationId, migCtx.organization.id));
      expect(importedInv.status).toBe('Cancelled');
      expect(importedInv.voidedAt).not.toBeNull();
      expect(importedInv.amountPaidMu).toBeLessThanOrEqual(importedInv.grandTotalMu);
      expect(importedInv.balanceDueMu).toBe(0);

      // SEC-16: audit_logs 0014 trigger blocks UPDATE and DELETE in PGlite
      const [aud] = await dbHandle.db
        .insert(schema.auditLogs)
        .values({
          organizationId: migCtx.organization.id,
          actorType: 'system',
          actorRole: 'system',
          action: 'test.immutable',
          entityType: 'invoice',
          entityId: importedInv.id,
        })
        .returning();
      await expect(
        dbHandle.client.query(`UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, [aud.id])
      ).rejects.toThrow(/append-only/i);
      await expect(
        dbHandle.client.query(`DELETE FROM audit_logs WHERE id = $1`, [aud.id])
      ).rejects.toThrow(/append-only/i);

      // SEC-17: sanitizeInboundEmailHtml handles "<script>".repeat(20_000) in linear time
      const t0 = performance.now();
      const cleanedHtml = sanitizeInboundEmailHtml('<script>'.repeat(20_000) + '<p>Safe</p>');
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(1_000);
      expect(cleanedHtml.toLowerCase()).not.toContain('<script');

      // SEC-18: webhook routes reject oversized bodies (413) and JSON null (400)
      process.env.RESEND_WEBHOOK_SECRET = 'whsec_dGVzdF9zZWNyZXRfa2V5XzMyX2J5dGVz';
      delete process.env.DODO_PAYMENTS_WEBHOOK_SECRET;
      const dodoProvider = getBillingProvider();
      vi.spyOn(dodoProvider, 'verifyAndParseWebhook').mockResolvedValue({
        kind: 'ignored',
        id: 'evt_ignored',
        type: 'ignored',
        provider: 'dodo',
      });

      const bigBody = 'x'.repeat(300_000);
      const dodoBig = await BILLING_WEBHOOK_POST(
        new Request('http://localhost:3000/api/billing/webhook', {
          method: 'POST',
          headers: {
            'webhook-id': 'wh_1',
            'webhook-signature': 'v1,abc',
            'webhook-timestamp': '1700000000',
          },
          body: bigBody,
        })
      );
      expect(dodoBig.status).toBe(413);

      const dodoNull = await BILLING_WEBHOOK_POST(
        new Request('http://localhost:3000/api/billing/webhook', {
          method: 'POST',
          headers: {
            'webhook-id': 'wh_2',
            'webhook-signature': 'v1,abc',
            'webhook-timestamp': '1700000000',
          },
          body: 'null',
        })
      );
      expect(dodoNull.status).toBe(400);

      const resendBig = await RESEND_WEBHOOK_POST(
        new Request('http://localhost:3000/api/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'sv_1',
            'svix-timestamp': String(Math.floor(Date.now() / 1000)),
            'svix-signature': 'v1,abc',
          },
          body: bigBody,
        })
      );
      expect(resendBig.status).toBe(413);

      const resendNull = await RESEND_WEBHOOK_POST(
        new Request('http://localhost:3000/api/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'sv_2',
            'svix-timestamp': String(Math.floor(Date.now() / 1000)),
            'svix-signature': 'v1,abc',
          },
          body: 'null',
        })
      );
      expect(resendNull.status).toBe(400);

      // SEC-19: x-real-ip does not bypass TRUSTED_PROXY_HOPS in production
      vi.stubEnv('NODE_ENV', 'production');
      delete process.env.VERCEL;
      delete process.env.TRUST_X_REAL_IP;
      process.env.TRUSTED_PROXY_HOPS = '2';
      const spoofedHeaders = new Headers({
        'x-real-ip': '198.51.100.99',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1, 10.0.0.2',
      });
      expect(clientIp(spoofedHeaders)).toBe('10.0.0.1');
      vi.unstubAllEnvs();

      // SEC-06: concurrent idemKey render + failure refund does not wipe active retry grace
      const memStore = new MemoryQuotaStore();
      setQuotaStore(memStore);
      const q1 = await consumeFreeMonthlyQuota(migCtx.organization.id, 'hash_concurrent_1');
      expect(q1.allowed).toBe(true);
      expect(q1.retry).toBe(false);
      expect(q1.used).toBe(1);

      const q2 = await consumeFreeMonthlyQuota(migCtx.organization.id, 'hash_concurrent_1');
      expect(q2.allowed).toBe(true);
      expect(q2.retry).toBe(true);

      // Failing render refunds, but shared retry grace must remain intact & counter not decremented
      await refundFreeMonthlyQuota(migCtx.organization.id, 'hash_concurrent_1');
      const q3 = await consumeFreeMonthlyQuota(migCtx.organization.id, 'hash_concurrent_1');
      expect(q3.allowed).toBe(true);
      expect(q3.retry).toBe(true);
      expect(q3.used).toBe(1);

      // next.config.ts enforces Content-Security-Policy: "default-src 'none'; sandbox" on all 11 routes
      const headersList = await nextConfig.headers!();
      const sandboxRoutes = [
        '/api/v1/logo',
        '/api/v1/invoices/:id/attachments/:attachmentId',
        '/api/i/:token/attachments/:attachmentId',
        '/api/v1/expenses/:id/receipt',
        '/api/pdf',
        '/api/v1/invoices/:id/pdf',
        '/api/v1/reports/tax-summary/pdf',
        '/api/v1/exports/pack',
        '/api/v1/invoices/batch',
        '/i/:token/pdf',
        '/s/:token/pdf',
      ];
      for (const route of sandboxRoutes) {
        const rule = headersList.find((h) => h.source === route);
        expect(rule, `Missing header rule for ${route}`).toBeDefined();
        const csp = rule!.headers.find((h) => h.key === 'Content-Security-Policy');
        expect(csp?.value, `Sandbox CSP mismatch for ${route}`).toBe("default-src 'none'; sandbox");
      }

      // dev-magic-link returns 404 when VERCEL_ENV is set
      process.env.VERCEL_ENV = 'preview';
      delete process.env.RESEND_API_KEY;
      const devLinkRes = await DEV_MAGIC_LINK_GET(
        new Request('http://localhost:3000/api/auth/dev-magic-link?email=dev@example.com')
      );
      expect(devLinkRes.status).toBe(404);
    });
  });

  // =========================================================================
  // 8. Gate 2 Challenger Catch Regressions
  // =========================================================================
  describe('8. Gate 2 Challenger Catch Regressions', () => {
    it('blocks Bypass 1A (unmatched << before /ObjStm) and Bypass 1B (ObjStm /Annots->indirect /AA + deeply nested /AA) while allowing /Resources /ExtGState /AA', async () => {
      // Bypass 1A: Outer dead-space unmatched << before /ObjStm
      const objStm1APayload = deflateSync(Buffer.from('1 0 << /Type /Catalog >>'));
      const bypass1APdf = Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n<<\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${objStm1APayload.length} >>\nstream\n`,
          'latin1'
        ),
        objStm1APayload,
        Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
      ]);
      await expectValidation400(bypass1APdf, 'Bypass 1A unmatched << before /ObjStm');

      // Bypass 1B (part 1): /Pages / /Annots inside /ObjStm referencing indirect /AA << /O << /S /URI ... >> >>
      const objStm1BPayload = deflateSync(
        Buffer.from('2 0 << /Type /Page /Annots [ 3 0 R ] >>\n3 0 << /Type /Annot /AA 4 0 R >>')
      );
      const bypass1BObjStmPdf = Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${objStm1BPayload.length} >>\nstream\n`,
          'latin1'
        ),
        objStm1BPayload,
        Buffer.from(
          '\nendstream\nendobj\n4 0 obj\n<< /O << /S /URI /URI (https://evil.test) >> >>\nendobj\n%%EOF\n',
          'latin1'
        ),
      ]);
      await expectValidation400(bypass1BObjStmPdf, 'Bypass 1B /ObjStm indirect /AA');

      // Bypass 1B (part 2): deeply nested /AA trigger keys
      const bypass1BNestedAaPdf = Buffer.from(
        '%PDF-1.4\n1 0 obj\n<< /Type /Page /AA << /E << /Next << /S /URI /URI (https://evil.test) >> >> >> >>\nendobj\n%%EOF\n',
        'latin1'
      );
      await expectValidation400(bypass1BNestedAaPdf, 'Bypass 1B deeply nested /AA trigger');

      // Positive control: /Resources << /ExtGState << /AA 6 0 R >> >> must still pass
      const validExtGStateAaPdf = Buffer.from(
        '%PDF-1.4\n1 0 obj\n<< /Type /Page /Resources << /ExtGState << /AA 6 0 R >> >> >>\nendobj\n6 0 obj\n<< /Type /ExtGState /ca 0.5 >>\nendobj\n%%EOF\n',
        'latin1'
      );
      const validated = await validateAttachmentBuffer(validExtGStateAaPdf);
      expect(validated.contentType).toBe('application/pdf');
    });

    it('blocks Bypass 2A (unquoted multi-email/unquoted prefix before angle-bracket address in extractBareEmail)', () => {
      expect(extractBareEmail('attacker@evil.com, <owner@org.com>')).toBe('');
      expect(extractBareEmail('attacker@evil.com <owner@org.com>')).toBe('');
    });

    it('blocks Bypass 3A (progress draw inherits quote total on POST /payments) and Note 3B (attachment add/remove invalidates approval & blocks self-reapproval)', async () => {
      dbHandle = await createTestDb();
      const ownerCtx = await seedWorkspace(dbHandle.db, {
        email: 'owner@gate2.test',
        plan: 'business',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: {
              enabled: true,
              thresholdMu: 500_000,
              requireDifferentApprover: true,
              currencyCode: 'USD',
            },
          }),
        })
        .where(eq(schema.organization.id, ownerCtx.organization.id));

      await dbHandle.db.insert(schema.user).values({
        id: 'usr_admin_note3b',
        name: 'Admin Note3B',
        email: 'admin-note3b@gate2.test',
        emailVerified: true,
      });
      await dbHandle.db.insert(schema.member).values({
        id: 'mem_admin_note3b',
        organizationId: ownerCtx.organization.id,
        userId: 'usr_admin_note3b',
        role: 'admin',
      });
      const adminCtx: OrgContext = {
        ...ownerCtx,
        role: 'admin',
        user: {
          ...ownerCtx.user,
          id: 'usr_admin_note3b',
          email: 'admin-note3b@gate2.test',
          name: 'Admin Note3B',
        },
      };

      // Bypass 3A: $6,000 quote split into $3,000 (50%) progress draw under $5,000 Dual Approval threshold
      const [quoteInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'QUO-BYPASS-3A',
          publicToken: 'tok_quo_bypass_3a_1234',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', email: 'client@gate2.test', address: '' },
          issuerSnapshot: {
            name: 'Biz',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          subtotalMu: 600_000,
          grandTotalMu: 600_000,
          balanceDueMu: 600_000,
        })
        .returning();
      await dbHandle.db.insert(schema.invoiceLineItems).values({
        invoiceId: quoteInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'Phase 1-2',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 600_000,
        discountMu: 0,
        taxable: false,
      });

      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ownerCtx);
      const drawRes = await PROGRESS_DRAW_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quoteInv.id}/progress-draw`, 'POST', {
          percent: 50,
          label: '50% Draw',
        }),
        { params: Promise.resolve({ id: quoteInv.id }) }
      );
      expect(drawRes.status).toBe(201);
      const { invoice: drawInv } = (await drawRes.json()) as { invoice: { id: string } };

      // Recording a payment on the $3,000 draw fails with 403 dual_approval_required
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(ownerCtx);
      const payBlockedRes = await RECORD_PAYMENT_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${drawInv.id}/payments`, 'POST', {
          amount: 1000,
          method: 'bank_transfer',
          sendReceipt: false,
          idempotencyKey: 'bypass_3a_pay_1',
        }),
        { params: Promise.resolve({ id: drawInv.id }) }
      );
      expect(payBlockedRes.status).toBe(403);
      expect(((await payBlockedRes.json()) as { error: string }).error).toBe('dual_approval_required');

      // Note 3B: Admin B approves Draft -> Admin B adds attachment -> invalidates approval & blocks self-reapprove (403)
      // Then Owner approves -> Admin B deletes attachment -> invalidates approval & blocks self-reapprove (403)
      const [draftInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ownerCtx.organization.id,
          createdByUserId: ownerCtx.user.id,
          invoiceNumber: 'INV-NOTE-3B',
          publicToken: 'tok_note_3b_123456789',
          status: 'Draft',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Client', address: '' },
          subtotalMu: 600_000,
          grandTotalMu: 600_000,
          balanceDueMu: 600_000,
        })
        .returning();
      await dbHandle.db.insert(schema.invoiceLineItems).values({
        invoiceId: draftInv.id,
        organizationId: ownerCtx.organization.id,
        position: 0,
        description: 'High value draft',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 600_000,
        discountMu: 0,
        taxable: false,
      });

      // Admin B approves initially (Owner was creator)
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminCtx);
      expect(
        (
          await INVOICE_APPROVE_POST(
            jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/approve`, 'POST', {}),
            { params: Promise.resolve({ id: draftInv.id }) }
          )
        ).status
      ).toBe(200);

      // Admin B adds an attachment -> invalidates approval
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      const fd = new FormData();
      fd.append('file', new File([png1x1], 'proof.png', { type: 'image/png' }));
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminCtx);
      const addAttRes = await ATTACHMENT_POST(
        new Request(`http://localhost:3000/api/v1/invoices/${draftInv.id}/attachments`, {
          method: 'POST',
          headers: { origin: 'http://localhost:3000' },
          body: fd,
        }),
        { params: Promise.resolve({ id: draftInv.id }) }
      );
      expect(addAttRes.status).toBe(201);
      const { attachment: addedAtt } = (await addAttRes.json()) as {
        attachment: { id: string };
      };

      const approvalsAfterAdd = await getLatestInvoiceApprovals(
        dbHandle.db,
        ownerCtx.organization.id,
        [draftInv.id]
      );
      expect(approvalsAfterAdd.get(draftInv.id)).toBeUndefined();

      // Admin B cannot self-reapprove after adding attachment -> 403
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminCtx);
      expect(
        (
          await INVOICE_APPROVE_POST(
            jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/approve`, 'POST', {}),
            { params: Promise.resolve({ id: draftInv.id }) }
          )
        ).status
      ).toBe(403);

      // Wait: Owner was original creator so Owner cannot approve either unless a third approver approves;
      // seed a third approver to re-approve, then Admin B removes attachment -> invalidates & blocks Admin B!
      await dbHandle.db.insert(schema.user).values({
        id: 'usr_approver_note3b',
        name: 'Approver Note3B',
        email: 'approver-note3b@gate2.test',
        emailVerified: true,
      });
      await dbHandle.db.insert(schema.member).values({
        id: 'mem_approver_note3b',
        organizationId: ownerCtx.organization.id,
        userId: 'usr_approver_note3b',
        role: 'approver',
      });
      const approverCtx: OrgContext = {
        ...ownerCtx,
        role: 'approver',
        user: {
          ...ownerCtx.user,
          id: 'usr_approver_note3b',
          email: 'approver-note3b@gate2.test',
          name: 'Approver Note3B',
        },
      };
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(approverCtx);
      expect(
        (
          await INVOICE_APPROVE_POST(
            jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/approve`, 'POST', {}),
            { params: Promise.resolve({ id: draftInv.id }) }
          )
        ).status
      ).toBe(200);

      // Admin B removes attachment -> invalidates approval & blocks Admin B self-reapprove -> 403
      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminCtx);
      const delAttRes = await ATTACHMENT_DELETE(
        jsonReq(
          `http://localhost:3000/api/v1/invoices/${draftInv.id}/attachments/${addedAtt.id}`,
          'DELETE'
        ),
        { params: Promise.resolve({ id: draftInv.id, attachmentId: addedAtt.id }) }
      );
      expect(delAttRes.status).toBe(200);

      const approvalsAfterDel = await getLatestInvoiceApprovals(
        dbHandle.db,
        ownerCtx.organization.id,
        [draftInv.id]
      );
      expect(approvalsAfterDel.get(draftInv.id)).toBeUndefined();

      vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValueOnce(adminCtx);
      expect(
        (
          await INVOICE_APPROVE_POST(
            jsonReq(`http://localhost:3000/api/v1/invoices/${draftInv.id}/approve`, 'POST', {}),
            { params: Promise.resolve({ id: draftInv.id }) }
          )
        ).status
      ).toBe(403);
    });

    it('blocks Bypass 4B: multiple admin-detached subscription IDs ignore subsequent subscription.renewed webhooks even after a new active subscription is linked', async () => {
      dbHandle = await createTestDb();
      process.env.ADMIN_EMAILS = 'nikhilkhanpara@gmail.com';
      const orgCtx = await seedWorkspace(dbHandle.db, {
        email: 'owner@bypass4b.test',
        plan: 'pro',
        subscriptionStatus: 'active',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          billingProvider: 'dodo',
          billingInterval: 'month',
          billingCustomerId: 'cus_b4b',
          billingSubscriptionId: 'sub_old_detached_1',
        })
        .where(eq(schema.organization.id, orgCtx.organization.id));

      const mockSuperAdmin = () =>
        vi.spyOn(sessionModule, 'getAuthenticatedIdentity').mockResolvedValueOnce({
          user: {
            id: 'usr_super_admin_b4b',
            email: 'nikhilkhanpara@gmail.com',
            emailVerified: true,
            name: 'Super Admin',
            image: null,
            trialClaimedAt: null,
            activeOrganizationId: null,
          },
          sessionId: 'sess_b4b',
          provider: 'better-auth',
        });

      // Detach #1
      mockSuperAdmin();
      expect(
        (
          await ADMIN_WORKSPACE_PATCH(
            jsonReq(`http://localhost:3000/api/admin/workspaces/${orgCtx.organization.id}`, 'PATCH', {
              action: 'set_plan',
              plan: 'free',
              clearBillingSubscription: true,
            }),
            { params: Promise.resolve({ id: orgCtx.organization.id }) }
          )
        ).status
      ).toBe(200);

      // Org subscribes to #2, then Admin detaches #2 as well -> both #1 and #2 are in detachedSubIds
      await dbHandle.db
        .update(schema.organization)
        .set({
          plan: 'pro',
          subscriptionStatus: 'active',
          billingSubscriptionId: 'sub_old_detached_2',
        })
        .where(eq(schema.organization.id, orgCtx.organization.id));

      mockSuperAdmin();
      expect(
        (
          await ADMIN_WORKSPACE_PATCH(
            jsonReq(`http://localhost:3000/api/admin/workspaces/${orgCtx.organization.id}`, 'PATCH', {
              action: 'set_plan',
              plan: 'free',
              clearBillingSubscription: true,
            }),
            { params: Promise.resolve({ id: orgCtx.organization.id }) }
          )
        ).status
      ).toBe(200);

      // Org later activates a brand new Business subscription `sub_new_active`
      const newRes = await processBillingEvent({
        kind: 'subscription_sync',
        id: 'evt_new_active_b4b',
        type: 'subscription.active',
        provider: 'dodo',
        eventTimestamp: new Date(Date.now() + 10_000),
        snapshot: {
          provider: 'dodo',
          organizationId: orgCtx.organization.id,
          customerId: 'cus_b4b',
          subscriptionId: 'sub_new_active',
          sourceSubscriptionId: 'sub_new_active',
          seatItemId: null,
          plan: 'business',
          subscriptionStatus: 'active',
          billingInterval: 'year',
          seatsPurchased: 3,
          currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
          cancelAtPeriodEnd: false,
          trialEndsAt: null,
        },
      });
      expect(newRes.processed).toBe(true);

      // Subsequent subscription.renewed webhooks from BOTH detached IDs are ignored even though org is active on sub_new_active!
      for (const detachedId of ['sub_old_detached_1', 'sub_old_detached_2']) {
        const renewRes = await processBillingEvent({
          kind: 'subscription_sync',
          id: `evt_renew_${detachedId}`,
          type: 'subscription.renewed',
          provider: 'dodo',
          eventTimestamp: new Date(Date.now() + 60_000),
          snapshot: {
            provider: 'dodo',
            organizationId: orgCtx.organization.id,
            customerId: 'cus_b4b',
            subscriptionId: detachedId,
            sourceSubscriptionId: detachedId,
            seatItemId: null,
            plan: 'pro',
            subscriptionStatus: 'active',
            billingInterval: 'month',
            seatsPurchased: 1,
            currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
            cancelAtPeriodEnd: false,
            trialEndsAt: null,
          },
        });
        expect(renewRes.stale, detachedId).toBe(true);
      }

      const [finalOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, orgCtx.organization.id));
      expect(finalOrg.plan).toBe('business');
      expect(finalOrg.billingSubscriptionId).toBe('sub_new_active');
      expect(finalOrg.billingInterval).toBe('year');
    });
  });
});
