import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as ADMIN_ACTIVITY_GET } from '../../app/api/admin/activity/route';
import { PATCH as ADMIN_WORKSPACE_PATCH } from '../../app/api/admin/workspaces/[id]/route';
import { POST as BILLING_CHECKOUT_POST } from '../../app/api/billing/checkout/route';
import { GET as PUBLIC_ATTACHMENT_GET } from '../../app/api/i/[token]/attachments/[attachmentId]/route';
import { POST as CLIENT_ACTION_POST } from '../../app/api/i/[token]/client-action/route';
import { GET as PUBLIC_INVOICE_PDF_GET } from '../../app/i/[token]/pdf/route';
import { POST as PDF_POST } from '../../app/api/pdf/route';
import { POST as STATEMENT_MESSAGE_POST } from '../../app/api/s/[token]/message/route';
import { GET as PUBLIC_STATEMENT_PDF_GET } from '../../app/s/[token]/pdf/route';
import { POST as AUTOPILOT_UNDO_POST } from '../../app/api/v1/autopilot/actions/[id]/undo/route';
import { POST as AUTOPILOT_DRAFT_APPROVE_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { POST as RECONCILE_APPLY_POST } from '../../app/api/v1/autopilot/reconcile/apply/route';
import { GET as EXPENSES_GET } from '../../app/api/v1/expenses/route';
import { GET as EXPENSE_RECEIPT_GET } from '../../app/api/v1/expenses/[id]/receipt/route';
import { GET as EXPORT_PACK_GET } from '../../app/api/v1/exports/pack/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { PATCH as INVOICE_PATCH } from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { GET as PRIVATE_ATTACHMENT_GET } from '../../app/api/v1/invoices/[id]/attachments/[attachmentId]/route';
import { POST as INVOICE_CONVERT_POST } from '../../app/api/v1/invoices/[id]/convert/route';
import { POST as INVOICE_CREDITS_POST } from '../../app/api/v1/invoices/[id]/credits/route';
import { POST as INVOICE_PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { GET as INVOICE_PDF_GET } from '../../app/api/v1/invoices/[id]/pdf/route';
import { POST as PROGRESS_DRAW_POST } from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { POST as SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as INVOICE_BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import { GET as LOGO_GET } from '../../app/api/v1/logo/route';
import { POST as MIGRATION_IMPORT_POST } from '../../app/api/v1/migration/import/route';
import { GET as VERIFY_EMAIL_GET } from '../../app/api/v1/profile/verify-email/route';
import { GET as TAX_SUMMARY_PDF_GET } from '../../app/api/v1/reports/tax-summary/pdf/route';
import { PATCH as TEAM_MEMBER_PATCH } from '../../app/api/v1/team/members/[id]/route';
import { GET as TIME_GET, POST as TIME_POST } from '../../app/api/v1/time/route';
import { POST as QSTASH_WORKER_POST } from '../../app/api/webhooks/qstash/autopilot-worker/route';
import { POST as RESEND_WEBHOOK_POST } from '../../app/api/webhooks/resend/route';
import PublicInvoicePage from '../../app/i/[token]/page';
import LoginPage from '../../app/login/[[...login]]/page';
import SignUpPage from '../../app/sign-up/[[...sign-up]]/page';
import {
  CloudflareWorkersAIProvider,
  setLlmFetchForTests,
} from '../adapters/llmExtractionProvider';
import { setBillingProviderForTests } from '../billing/dodo';
import type { BillingProvider } from '../billing/provider';
import { getSaveOfferStatus } from '../billing/retention';
import { processBillingEvent, syncOrgFromCheckoutSession } from '../billing/sync';
import { escapeCsvField } from '../csvExport';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import { SUPER_ADMIN_EMAIL } from '../server/admin';
import { computeInvoiceApprovalFingerprint, getLatestInvoiceApprovals } from '../server/approvals';
import { validateAttachmentBuffer } from '../server/attachments';
import { executeAutopilotJob } from '../server/autopilotJobs';
import { signClientAction, verifyClientActionSig } from '../server/clientActions';
import * as schema from '../server/db/schema';
import { hashVerificationToken, loadPublicInvoiceByToken } from '../server/delivery';
import { checkDualApprovalForSend, type DualApprovalPolicy } from '../server/dualApproval';
import { setResendClientForTests } from '../server/email';
import { ApiError, readRequestTextWithLimit } from '../server/http';
import {
  buildOrgInboundAddress,
  ensureOrgInboundSlug,
  extractSenderAuthStatus,
  handleArInboundEmailReply,
  handleBillInboundEmail,
  parseInboundRoutingAddress,
} from '../server/inboundRouting';
import { clientIp, normalizeIp } from '../server/ip';
import {
  consumeGuestQuota,
  setQuotaStore,
  type QuotaStore,
} from '../server/quota';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { MigrationImportSchema } from '../server/schemas';
import * as sessionMod from '../server/session';
import type { OrgContext } from '../server/session';
import { setObjectStorageForTests, type ObjectStorage, type StoredObject } from '../server/storage';
import * as turnstileMod from '../server/turnstile';
import { parseSmartPasteText } from '../smartPasteParser';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { buildXRechnungXml, escapeXml } from '../xrechnung';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

class NextNotFoundSentinel extends Error {
  digest = 'NEXT_HTTP_ERROR_FALLBACK;404';
  constructor() {
    super('NEXT_NOT_FOUND');
  }
}

const mockHeaders = vi.fn(async () => new Headers());
const mockSearchParams = vi.fn(() => new URLSearchParams());
const mockClerkAuth = vi.fn(async (): Promise<{ userId: string | null }> => ({ userId: null }));
const mockClerkCurrentUser = vi.fn(async (): Promise<unknown> => null);

vi.mock('next/headers', () => ({
  headers: () => mockHeaders(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new NextNotFoundSentinel();
  },
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => mockSearchParams(),
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: () => mockClerkAuth(),
  currentUser: () => mockClerkCurrentUser(),
}));

vi.mock('@clerk/nextjs', () => ({
  SignIn: (props: { fallbackRedirectUrl?: string; signUpUrl?: string }) =>
    React.createElement('div', {
      'data-clerk': 'signin',
      'data-redirect': props.fallbackRedirectUrl ?? '',
      'data-alt': props.signUpUrl ?? '',
    }),
  SignUp: (props: { fallbackRedirectUrl?: string; signInUrl?: string }) =>
    React.createElement('div', {
      'data-clerk': 'signup',
      'data-redirect': props.fallbackRedirectUrl ?? '',
      'data-alt': props.signInUrl ?? '',
    }),
}));

vi.mock('../auth-client', () => ({
  isClerkEnabled: () => true,
  useSession: () => ({ data: null, isPending: false }),
  signIn: { magicLink: vi.fn() },
}));

vi.mock('../../components/MarketingHeader', () => ({
  MarketingHeader: () => React.createElement('header', null, 'header'),
}));

vi.mock('../../components/TurnstileWidget', () => ({
  useTurnstile: () => ({
    getToken: async () => null,
    widgetProps: {},
  }),
}));

vi.mock('@vercel/functions', async () => {
  const actual = await vi.importActual<typeof import('@vercel/functions')>('@vercel/functions');
  return {
    ...actual,
    waitUntil: vi.fn((promise: Promise<unknown>) => actual.waitUntil(promise)),
  };
});

class InMemoryStorage implements ObjectStorage {
  readonly provider = 'local-dev' as const;
  private files = new Map<string, StoredObject>();
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.files.set(key, { body: Buffer.from(body), contentType });
  }
  async get(key: string): Promise<StoredObject | null> {
    return this.files.get(key) ?? null;
  }
  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }
}

function makeJsonReq(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function makeTestPng(withExif = false): Promise<Buffer> {
  const base = sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 20, g: 120, b: 80, alpha: 1 } },
  });
  return (withExif ? base.withMetadata({ exif: { IFD0: { ImageDescription: 'secret-gps' } } }) : base)
    .png()
    .toBuffer();
}

async function makeTestJpegWithExif(): Promise<Buffer> {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 80 } },
  })
    .withMetadata({ exif: { IFD0: { Artist: 'exif-secret-author', Software: 'ExifCam' } } })
    .jpeg()
    .toBuffer();
}

function makeMinimalPdf(extraContent = ''): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${extraContent}>>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'latin1'
  );
}

describe('Phase 2 Security Audit Remediation — Groups A, B & C', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
    setBillingProviderForTests(null);
    setObjectStorageForTests(null);
    mockHeaders.mockImplementation(async () => new Headers());
    mockSearchParams.mockImplementation(() => new URLSearchParams());
    mockClerkAuth.mockImplementation(async () => ({ userId: null }));
    mockClerkCurrentUser.mockImplementation(async () => null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    setQuotaStore(null);
    setResendClientForTests(null);
    setLlmFetchForTests(null);
    setBillingProviderForTests(null);
    setObjectStorageForTests(null);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
  });

  // =========================================================================
  // D01 / D06: Open-redirect normalization, Clerk emailVerified guard, verify-email
  // =========================================================================
  describe('D01 / D06: Auth, Open-Redirect & Email Verification', () => {
    it('sanitizeNextPath blocks dot-segment open redirects on /login and /sign-up while keeping safe relative paths', () => {
      const evilPayloads = [
        '/.//evil.com',
        '/..//evil.com',
        '/a/..//evil.com',
        '/%2e//evil.com',
        '//evil.com',
        'https://evil.com',
        '/\\evil.com',
      ];

      for (const payload of evilPayloads) {
        mockSearchParams.mockReturnValue(new URLSearchParams([['next', payload]]));
        const loginHtml = renderToStaticMarkup(
          React.createElement(LanguageProvider, null, React.createElement(LoginPage))
        );
        expect(loginHtml, `LoginPage leaked ${payload}`).toContain('data-redirect="/builder"');
        expect(loginHtml, `LoginPage leaked ${payload} into alt link`).not.toContain('evil.com');

        const signUpHtml = renderToStaticMarkup(
          React.createElement(LanguageProvider, null, React.createElement(SignUpPage))
        );
        expect(signUpHtml, `SignUpPage leaked ${payload}`).not.toContain('evil.com');
      }

      const signUpSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'app/sign-up/[[...sign-up]]/page.tsx'),
        'utf8'
      );
      expect(signUpSrc).toContain("!parsed.pathname.startsWith('/')");
      expect(signUpSrc).toContain("parsed.pathname.startsWith('//')");

      mockSearchParams.mockReturnValue(new URLSearchParams([['next', '/dashboard?tab=invoices']]));
      const safeHtml = renderToStaticMarkup(
        React.createElement(LanguageProvider, null, React.createElement(LoginPage))
      );
      expect(safeHtml).toContain('data-redirect="/dashboard?tab=invoices"');
    });

    it('resolveOrProvisionClerkUser blocks emailVerified promotion when Clerk verified email mismatches Postgres user email', async () => {
      dbHandle = await createTestDb();
      process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = 'pk_test_phase2';
      process.env.CLERK_SECRET_KEY = 'sk_test_phase2';

      await dbHandle.db.insert(schema.user).values({
        id: 'usr_victim_d01',
        clerkUserId: 'clerk_d01_mismatch',
        email: 'victim@example.com',
        name: 'Victim',
        emailVerified: false,
      });

      mockClerkAuth.mockResolvedValue({ userId: 'clerk_d01_mismatch' });
      mockClerkCurrentUser.mockResolvedValue({
        id: 'clerk_d01_mismatch',
        primaryEmailAddress: {
          emailAddress: 'attacker@evil.com',
          verification: { status: 'verified' },
        },
        emailAddresses: [
          { emailAddress: 'attacker@evil.com', verification: { status: 'verified' } },
        ],
      });

      const denied = await sessionMod.getAuthenticatedIdentity(
        new Request('http://localhost:3000/api/v1/workspace')
      );
      expect(denied).toBeNull();

      const [stillUnverified] = await dbHandle.db
        .select({ emailVerified: schema.user.emailVerified })
        .from(schema.user)
        .where(eq(schema.user.id, 'usr_victim_d01'));
      expect(stillUnverified.emailVerified).toBe(false);

      // Matching verified email succeeds and promotes emailVerified: true
      mockClerkCurrentUser.mockResolvedValue({
        id: 'clerk_d01_mismatch',
        primaryEmailAddress: {
          emailAddress: 'Victim@Example.com',
          verification: { status: 'verified' },
        },
        emailAddresses: [
          { emailAddress: 'Victim@Example.com', verification: { status: 'verified' } },
        ],
      });
      const allowed = await sessionMod.getAuthenticatedIdentity(
        new Request('http://localhost:3000/api/v1/workspace')
      );
      expect(allowed?.user.emailVerified).toBe(true);
    });

    it('GET /api/v1/profile/verify-email consumes tokens atomically and always emits Cache-Control: no-store', async () => {
      dbHandle = await createTestDb();
      const ctx = await seedWorkspace(dbHandle.db, { email: 'verify@example.com', plan: 'pro' });
      const rawToken = randomBytes(24).toString('base64url');
      const tokenHash = hashVerificationToken(rawToken);
      const expiresAt = new Date(Date.now() + 60_000);

      await dbHandle.db
        .update(schema.businessProfiles)
        .set({
          emailVerified: false,
          emailVerifyTokenHash: tokenHash,
          emailVerifyPending: 'replyto@example.com',
          emailVerifyExpiresAt: expiresAt,
        })
        .where(eq(schema.businessProfiles.organizationId, ctx.organization.id));

      const invalidRes = await VERIFY_EMAIL_GET(
        new Request('http://localhost:3000/api/v1/profile/verify-email?token=short')
      );
      expect(invalidRes.status).toBe(307);
      expect(invalidRes.headers.get('cache-control')).toBe('no-store');
      expect(invalidRes.headers.get('location')).toContain('email_verify=invalid');

      const [resA, resB] = await Promise.all([
        VERIFY_EMAIL_GET(
          new Request(
            `http://localhost:3000/api/v1/profile/verify-email?token=${encodeURIComponent(rawToken)}`
          )
        ),
        VERIFY_EMAIL_GET(
          new Request(
            `http://localhost:3000/api/v1/profile/verify-email?token=${encodeURIComponent(rawToken)}`
          )
        ),
      ]);

      expect(resA.headers.get('cache-control')).toBe('no-store');
      expect(resB.headers.get('cache-control')).toBe('no-store');
      const locations = [resA.headers.get('location') || '', resB.headers.get('location') || ''];
      expect(locations.filter((l) => l.includes('email_verify=verified'))).toHaveLength(1);
      expect(locations.filter((l) => l.includes('email_verify=expired'))).toHaveLength(1);

      const [updatedProfile] = await dbHandle.db
        .select()
        .from(schema.businessProfiles)
        .where(eq(schema.businessProfiles.organizationId, ctx.organization.id));
      expect(updatedProfile.emailVerified).toBe(true);
      expect(updatedProfile.email).toBe('replyto@example.com');
      expect(updatedProfile.emailVerifyTokenHash).toBeNull();
    });
  });

  // =========================================================================
  // D02: Dual Approval & RBAC enforcement
  // =========================================================================
  describe('D02: RBAC & Dual Approval Bypasses', () => {
    it('enforces 403 dual_approval_required across payments, credits, reconcile/apply, and convert on Business high-value invoices', async () => {
      dbHandle = await createTestDb();
      const ownerCtx = await seedWorkspace(dbHandle.db, {
        email: 'biz-owner@d02.test',
        plan: 'business',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: {
              enabled: true,
              thresholdMu: 10_000,
              requireDifferentApprover: true,
            },
          }),
        })
        .where(eq(schema.organization.id, ownerCtx.organization.id));
      const [freshOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ownerCtx.organization.id));
      const bizCtx: OrgContext = { ...ownerCtx, organization: freshOrg };

      const [highInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: bizCtx.organization.id,
          createdByUserId: bizCtx.user.id,
          invoiceNumber: 'INV-DA-500',
          publicToken: 'tok_da_500_high_val',
          status: 'Sent',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
          clientSnapshot: { name: 'Big Corp', address: '' },
        })
        .returning();

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bizCtx);

      // 1. Payments
      const payRes = await INVOICE_PAYMENTS_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${highInv.id}/payments`, 'POST', {
          amount: 100,
          method: 'bank_transfer',
        }),
        { params: Promise.resolve({ id: highInv.id }) }
      );
      expect(payRes.status).toBe(403);
      expect((await payRes.json()).error).toBe('dual_approval_required');

      // 2. Credits
      const credRes = await INVOICE_CREDITS_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${highInv.id}/credits`, 'POST', {
          amount: 50,
          reason: 'Adjustment',
        }),
        { params: Promise.resolve({ id: highInv.id }) }
      );
      expect(credRes.status).toBe(403);
      expect((await credRes.json()).error).toBe('dual_approval_required');

      // 3. Reconcile / Apply
      const recRes = await RECONCILE_APPLY_POST(
        makeJsonReq('http://localhost:3000/api/v1/autopilot/reconcile/apply', 'POST', {
          sendReceipt: false,
          items: [
            {
              depositFingerprint: 'dep_fp_123456',
              method: 'bank_transfer',
              allocations: [{ invoiceId: highInv.id, amountMu: 10_000 }],
            },
          ],
        })
      );
      expect(recRes.status).toBe(403);
      expect((await recRes.json()).error).toBe('dual_approval_required');

      // 4. Convert fully-settled high-value quote
      const [settledQuote] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: bizCtx.organization.id,
          createdByUserId: bizCtx.user.id,
          invoiceNumber: 'QT-DA-500',
          publicToken: 'tok_qt_da_500_val',
          status: 'Sent',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 50_000,
          amountPaidMu: 50_000,
          balanceDueMu: 0,
          issuerSnapshot: {
            name: 'Co',
            ownerName: 'Owner',
            email: 'owner@co.test',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          clientSnapshot: { name: 'Big Corp', address: '' },
        })
        .returning();

      const convRes = await INVOICE_CONVERT_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${settledQuote.id}/convert`, 'POST'),
        { params: Promise.resolve({ id: settledQuote.id }) }
      );
      expect(convRes.status).toBe(403);
      expect((await convRes.json()).error).toBe('dual_approval_required');
    });

    it('approve & checkDualApprovalForSend block last-editor self-approval via auditLogs', async () => {
      dbHandle = await createTestDb();
      const creatorCtx = await seedWorkspace(dbHandle.db, {
        email: 'creator@d02.test',
        plan: 'business',
      });
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: {
              enabled: true,
              thresholdMu: 10_000,
              requireDifferentApprover: true,
            },
          }),
        })
        .where(eq(schema.organization.id, creatorCtx.organization.id));

      await dbHandle.db.insert(schema.user).values([
        { id: 'usr_editor_b', email: 'editor@d02.test', name: 'Editor B', emailVerified: true },
        { id: 'usr_approver_c', email: 'approver@d02.test', name: 'Approver C', emailVerified: true },
      ]);
      await dbHandle.db.insert(schema.member).values([
        { id: 'mem_editor_b', organizationId: creatorCtx.organization.id, userId: 'usr_editor_b', role: 'admin' },
        { id: 'mem_approver_c', organizationId: creatorCtx.organization.id, userId: 'usr_approver_c', role: 'approver' },
      ]);

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: creatorCtx.organization.id,
          createdByUserId: creatorCtx.user.id,
          invoiceNumber: 'INV-SELFEDIT-1',
          publicToken: 'tok_self_edit_1',
          status: 'Draft',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
          clientSnapshot: { name: 'Client', address: '' },
        })
        .returning();

      await dbHandle.db.insert(schema.invoiceLineItems).values({
        organizationId: creatorCtx.organization.id,
        invoiceId: inv.id,
        position: 0,
        description: 'Retainer',
        quantityMilli: 1000,
        unitType: 'item',
        unitPriceMu: 50_000,
        discountMu: 0,
        taxable: false,
      });

      await dbHandle.db.insert(schema.auditLogs).values({
        organizationId: creatorCtx.organization.id,
        actorUserId: 'usr_editor_b',
        actorType: 'user',
        actorRole: 'admin',
        action: 'invoice.updated',
        entityType: 'invoice',
        entityId: inv.id,
      });

      const editorCtx: OrgContext = {
        ...creatorCtx,
        user: { ...creatorCtx.user, id: 'usr_editor_b', email: 'editor@d02.test', name: 'Editor B' },
        role: 'admin',
      };
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(editorCtx);
      const selfApproveRes = await INVOICE_APPROVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(selfApproveRes.status).toBe(403);

      // Direct checkDualApprovalForSend unit guard
      const policy: DualApprovalPolicy = {
        enabled: true,
        thresholdMu: 10_000,
        requireDifferentApprover: true,
      };
      const checkRes = checkDualApprovalForSend({
        policy,
        invoice: { ...inv, createdByUserId: creatorCtx.user.id },
        defaultCurrencyCode: 'USD',
        lineItems: [],
        lastEditorUserId: 'usr_editor_b',
        latestApproval: {
          invoiceId: inv.id,
          auditLogId: 'aud_1',
          approvedByUserId: 'usr_editor_b',
          approvedByName: 'Editor B',
          approvedByRole: 'admin',
          approvedAt: new Date().toISOString(),
          note: null,
        },
      });
      expect(checkRes.ok).toBe(false);

      // Third team member (neither creator nor last editor) can approve
      const approverCtx: OrgContext = {
        ...creatorCtx,
        user: { ...creatorCtx.user, id: 'usr_approver_c', email: 'approver@d02.test', name: 'Approver C' },
        role: 'approver',
      };
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(approverCtx);
      const okRes = await INVOICE_APPROVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(okRes.status).toBe(200);
    });

    it('PATCH /api/v1/invoices/[id] requires invoice:privileged_state on non-Draft status transitions & team/members/[id] enforces Business plan on paid-seat upgrades', async () => {
      dbHandle = await createTestDb();
      const proOwner = await seedWorkspace(dbHandle.db, { email: 'pro-owner@d02.test', plan: 'pro' });
      await dbHandle.db.insert(schema.user).values([
        { id: 'usr_mem_d02', email: 'mem@d02.test', name: 'Member', emailVerified: true },
        { id: 'usr_view_d02', email: 'view@d02.test', name: 'Viewer', emailVerified: true },
      ]);
      const [memRow] = await dbHandle.db
        .insert(schema.member)
        .values([
          { id: 'mem_m_d02', organizationId: proOwner.organization.id, userId: 'usr_mem_d02', role: 'member' },
          { id: 'mem_v_d02', organizationId: proOwner.organization.id, userId: 'usr_view_d02', role: 'viewer' },
        ])
        .returning();

      const [sentInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: proOwner.organization.id,
          createdByUserId: 'usr_mem_d02',
          invoiceNumber: 'INV-PATCH-1',
          publicToken: 'tok_patch_priv_1',
          status: 'Sent',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 5000,
          balanceDueMu: 5000,
          clientSnapshot: { name: 'Client', address: '' },
        })
        .returning();

      // Member lacks invoice:privileged_state -> blocked on non-Draft status transition
      const memberCtx: OrgContext = {
        ...proOwner,
        user: { ...proOwner.user, id: 'usr_mem_d02', email: 'mem@d02.test', name: 'Member' },
        role: 'member',
      };
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(memberCtx);
      const patchRes = await INVOICE_PATCH(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${sentInv.id}`, 'PATCH', {
          status: 'Viewed',
        }),
        { params: Promise.resolve({ id: sentInv.id }) }
      );
      expect(patchRes.status).toBe(403);

      // Pro plan owner cannot upgrade viewer -> member (paid-seat role change requires Business)
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(proOwner);
      const upgradeRes = await TEAM_MEMBER_PATCH(
        makeJsonReq('http://localhost:3000/api/v1/team/members/mem_v_d02', 'PATCH', {
          role: 'member',
        }),
        { params: Promise.resolve({ id: memRow.id }) }
      );
      expect(upgradeRes.status).toBe(403);
      expect((await upgradeRes.json()).error).toBe('plan_required');
    });
  });

  // =========================================================================
  // D04 / D17 / D18: Date validation, null bytes, LIKE escaping, ReDoS, XRechnung
  // =========================================================================
  describe('D04 / D17 / D18: Input Validation, SQL Escaping, ReDoS & XRechnung', () => {
    it('rejects 2026-02-31 and \\u0000 with 400 across invoices, progress-draw, time, and migration/import', async () => {
      dbHandle = await createTestDb();
      const proCtx = await seedWorkspace(dbHandle.db, { email: 'd04@test.com', plan: 'pro' });

      const [quoteInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          invoiceNumber: 'QT-D04-1',
          publicToken: 'tok_d04_quote_1',
          status: 'Sent',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
          issuerSnapshot: {
            name: 'Co',
            ownerName: 'Owner',
            email: 'owner@co.test',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          clientSnapshot: { name: 'Client', address: '' },
        })
        .returning();

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proCtx);

      // 1. Invoices POST
      const badInvDate = await INVOICES_POST(
        makeJsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
          invoiceNumber: 'INV-BAD-DATE',
          date: '2026-02-31',
          lineItems: [{ description: 'Work', quantity: 1, unitPrice: 100, taxable: false }],
        })
      );
      expect(badInvDate.status).toBe(400);

      const badInvNull = await INVOICES_POST(
        makeJsonReq('http://localhost:3000/api/v1/invoices', 'POST', {
          invoiceNumber: 'INV\u00001',
          date: '2026-12-20',
          lineItems: [{ description: 'Work', quantity: 1, unitPrice: 100, taxable: false }],
        })
      );
      expect(badInvNull.status).toBe(400);

      // 2. Progress Draw POST
      const badDrawDate = await PROGRESS_DRAW_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${quoteInv.id}/progress-draw`, 'POST', {
          percent: 50,
          dueDate: '2026-02-31',
        }),
        { params: Promise.resolve({ id: quoteInv.id }) }
      );
      expect(badDrawDate.status).toBe(400);

      // 3. Time GET & POST
      const badTimeGet = await TIME_GET(
        new Request('http://localhost:3000/api/v1/time?from=2026-02-31')
      );
      expect(badTimeGet.status).toBe(400);

      const badTimePost = await TIME_POST(
        makeJsonReq('http://localhost:3000/api/v1/time', 'POST', {
          mode: 'manual',
          entryDate: '2026-02-31',
          duration: '1:00',
          hourlyRate: 100,
        })
      );
      expect(badTimePost.status).toBe(400);

      // 4. MigrationImportSchema & POST /api/v1/migration/import reject/skip 2026-02-31 and \u0000
      expect(
        MigrationImportSchema.safeParse({
          source: 'json_backup',
          invoices: [{ invoiceNumber: 'INV-1', date: '2026-02-31' }],
        }).success
      ).toBe(false);
      expect(
        MigrationImportSchema.safeParse({
          source: 'json_backup',
          clients: [{ name: 'Bad\u0000Client' }],
        }).success
      ).toBe(false);

      const migRes = await MIGRATION_IMPORT_POST(
        makeJsonReq('http://localhost:3000/api/v1/migration/import', 'POST', {
          source: 'json_backup',
          invoices: [
            { invoiceNumber: 'INV-BAD-DATE', date: '2026-02-31' },
            { invoiceNumber: 'INV\u0000NULL', date: '2026-12-20' },
          ],
          clients: [{ name: 'Bad\u0000Client' }],
        })
      );
      expect(migRes.status).toBe(200);
      const migBody = await migRes.json();
      expect(migBody.imported.invoices).toBe(0);
      expect(migBody.imported.clients).toBe(0);
      expect(migBody.skippedMalformed.invoices).toBe(2);
      expect(migBody.skippedMalformed.clients).toBe(1);
    });

    it('escapes %, _, and \\ in GET /api/v1/expenses?q= search filters', async () => {
      dbHandle = await createTestDb();
      const proCtx = await seedWorkspace(dbHandle.db, { email: 'exp-like@d04.test', plan: 'pro' });

      await dbHandle.db.insert(schema.expenses).values([
        {
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          vendor: 'Vendor 100% Real',
          category: 'other',
          description: 'discount 100% match',
          expenseDate: '2026-12-15',
          currencyCode: 'USD',
          amountMu: 1000,
        },
        {
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          vendor: 'Vendor 1000 Plain',
          category: 'other',
          description: 'regular charge',
          expenseDate: '2026-12-15',
          currencyCode: 'USD',
          amountMu: 2000,
        },
        {
          organizationId: proCtx.organization.id,
          createdByUserId: proCtx.user.id,
          vendor: 'Under_score\\Slash Co',
          category: 'other',
          description: 'literal special chars',
          expenseDate: '2026-12-15',
          currencyCode: 'USD',
          amountMu: 3000,
        },
      ]);

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(proCtx);

      const pctRes = await EXPENSES_GET(
        new Request('http://localhost:3000/api/v1/expenses?q=100%25')
      );
      expect(pctRes.status).toBe(200);
      const pctBody = await pctRes.json();
      expect(pctBody.expenses.map((e: { vendor: string }) => e.vendor)).toEqual([
        'Vendor 100% Real',
      ]);

      const underRes = await EXPENSES_GET(
        new Request('http://localhost:3000/api/v1/expenses?q=_')
      );
      expect((await underRes.json()).expenses.map((e: { vendor: string }) => e.vendor)).toEqual([
        'Under_score\\Slash Co',
      ]);

      const slashRes = await EXPENSES_GET(
        new Request('http://localhost:3000/api/v1/expenses?q=%5C')
      );
      expect((await slashRes.json()).expenses.map((e: { vendor: string }) => e.vendor)).toEqual([
        'Under_score\\Slash Co',
      ]);
    });

    it('smartPasteParser processes 100 KB ReDoS payloads in under 50ms', () => {
      const payloads = [
        `${'PO # '.repeat(5000)} ${'12345 '.repeat(5000)}`,
        `${'a '.repeat(25_000)}@ $100.00\n${'x'.repeat(50_000)}`,
        `${'- '.repeat(25_000)}${'9'.repeat(50_000)}`,
      ];

      for (const payload of payloads) {
        const start = performance.now();
        const res = parseSmartPasteText(payload);
        const elapsedMs = performance.now() - start;
        expect(res).toBeDefined();
        expect(elapsedMs).toBeLessThan(50);
      }
    });

    it('xrechnung strips \\uFFFE/\\uFFFF and enforces finite tax rates', () => {
      expect(escapeXml('Acme\uFFFEStudio\uFFFFCorp')).toBe('AcmeStudioCorp');

      const inv = {
        ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV\uFFFE-001\uFFFF', {
          withSampleItem: true,
        }),
        clientName: 'Client\uFFFE Name\uFFFF',
        taxRate: Number.NaN,
        secondaryTaxRate: Number.POSITIVE_INFINITY,
      };
      const xml = buildXRechnungXml(inv, {
        ...DEFAULT_BUSINESS_PROFILE,
        name: 'Seller\uFFFE Co\uFFFF',
        address: 'Friedrichstr. 1, 10117 Berlin, Germany',
        taxId: 'DE123456789',
      });
      expect(xml).not.toContain('\uFFFE');
      expect(xml).not.toContain('\uFFFF');
      expect(xml).not.toContain('NaN');
      expect(xml).not.toContain('Infinity');
    });
  });

  // =========================================================================
  // D05 / D07: CSV injection, Sharp/PDF attachments, streaming cap, sandbox CSP
  // =========================================================================
  describe('D05 / D07: Output Neutralization, Upload Sanitization & Streaming Limits', () => {
    it('csvExport neutralizes semicolon/tab formula cells and invisible Unicode/C0 prefixes', () => {
      expect(escapeCsvField('\u200B=cmd|"/C calc"!A0')).toBe('"\'\u200B=cmd|""/C calc""!A0"');
      expect(escapeCsvField('\uFEFF+SUM(A1:A2)')).toBe("'\uFEFF+SUM(A1:A2)");
      expect(escapeCsvField('\u0001-1+1')).toBe("'\u0001-1+1");
      expect(escapeCsvField('alpha;beta')).toBe('"alpha;beta"');
      expect(escapeCsvField('alpha\tbeta')).toBe('"alpha\tbeta"');
      expect(escapeCsvField('=1+1;2')).toBe('"\'=1+1;2"');
    });

    it('validateAttachmentBuffer re-encodes images via sharp (stripping EXIF) and blocks PDF /JavaScript & /OpenAction', async () => {
      const exifJpg = await makeTestJpegWithExif();
      const origMeta = await sharp(exifJpg).metadata();
      expect(origMeta.exif).toBeDefined();

      const sanitized = await validateAttachmentBuffer(exifJpg);
      const cleanMeta = await sharp(sanitized.sanitizedBuffer).metadata();
      expect(cleanMeta.exif).toBeUndefined();

      await expect(
        validateAttachmentBuffer(makeMinimalPdf('/Names << /JavaScript 2 0 R >>'))
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        validateAttachmentBuffer(makeMinimalPdf('/OpenAction 2 0 R'))
      ).rejects.toMatchObject({ status: 400 });
    });

    it('readRequestTextWithLimit enforces streaming cap without Content-Length', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      const req = new Request('http://localhost:3000/api/pdf', {
        method: 'POST',
        body: stream,
        duplex: 'half',
      } as RequestInit);
      expect(req.headers.get('content-length')).toBeNull();

      await expect(readRequestTextWithLimit(req, 1000)).rejects.toMatchObject({
        status: 413,
        code: 'payload_too_large',
      } satisfies Partial<ApiError>);
    });

    it('PDF, ZIP, attachment, logo, and receipt routes emit Content-Security-Policy: default-src \'none\'; sandbox', async () => {
      dbHandle = await createTestDb();
      const storage = new InMemoryStorage();
      setObjectStorageForTests(storage);

      const bizCtx = await seedWorkspace(dbHandle.db, { email: 'csp@d07.test', plan: 'business' });
      const pngBuf = await makeTestPng();
      const pdfBuf = makeMinimalPdf();

      await storage.put(`logos/${bizCtx.organization.id}/logo.png`, pngBuf, 'image/png');
      await dbHandle.db
        .update(schema.businessProfiles)
        .set({ logoStorageKey: `logos/${bizCtx.organization.id}/logo.png` })
        .where(eq(schema.businessProfiles.organizationId, bizCtx.organization.id));

      const [clientRow] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: bizCtx.organization.id,
          name: 'CSP Client',
          email: 'csp-client@example.com',
          statementToken: 'stmt_tok_csp_1234567890',
        })
        .returning();

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: bizCtx.organization.id,
          createdByUserId: bizCtx.user.id,
          clientId: clientRow.id,
          invoiceNumber: 'INV-CSP-1',
          publicToken: 'pub_tok_csp_1234567890',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
          clientSnapshot: { name: 'CSP Client', address: '' },
        })
        .returning();

      const attKey = `attachments/${bizCtx.organization.id}/${inv.id}/doc.pdf`;
      await storage.put(attKey, pdfBuf, 'application/pdf');
      const [att] = await dbHandle.db
        .insert(schema.invoiceAttachments)
        .values({
          organizationId: bizCtx.organization.id,
          invoiceId: inv.id,
          uploadedByUserId: bizCtx.user.id,
          fileName: 'doc.pdf',
          contentType: 'application/pdf',
          sizeBytes: pdfBuf.byteLength,
          sha256: createHash('sha256').update(pdfBuf).digest('hex'),
          storageKey: attKey,
        })
        .returning();

      const recKey = `receipts/${bizCtx.organization.id}/exp1.png`;
      await storage.put(recKey, pngBuf, 'image/png');
      const [exp] = await dbHandle.db
        .insert(schema.expenses)
        .values({
          organizationId: bizCtx.organization.id,
          createdByUserId: bizCtx.user.id,
          vendor: 'Cafe',
          category: 'meals',
          description: 'Lunch',
          expenseDate: '2026-12-20',
          currencyCode: 'USD',
          amountMu: 1500,
          receiptStorageKey: recKey,
          receiptFileName: 'exp1.png',
          receiptContentType: 'image/png',
          receiptSizeBytes: pngBuf.byteLength,
        })
        .returning();

      vi.spyOn(sessionMod, 'getOptionalOrgContext').mockResolvedValue(bizCtx);
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bizCtx);

      const postPdfRes = await PDF_POST(
        makeJsonReq('http://localhost:3000/api/pdf', 'POST', {
          invoice: {
            ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-POST-CSP', { withSampleItem: true }),
            clientName: 'Client',
          },
          profile: { ...DEFAULT_BUSINESS_PROFILE },
        })
      );
      expect(postPdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const invPdfRes = await INVOICE_PDF_GET(
        new Request(`http://localhost:3000/api/v1/invoices/${inv.id}/pdf`),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(invPdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const pubPdfRes = await PUBLIC_INVOICE_PDF_GET(
        new Request(`http://localhost:3000/i/${inv.publicToken}/pdf`),
        { params: Promise.resolve({ token: inv.publicToken }) }
      );
      expect(pubPdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const stmtPdfRes = await PUBLIC_STATEMENT_PDF_GET(
        new Request(`http://localhost:3000/s/${clientRow.statementToken!}/pdf`),
        { params: Promise.resolve({ token: clientRow.statementToken! }) }
      );
      expect(stmtPdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const taxPdfRes = await TAX_SUMMARY_PDF_GET(
        new Request('http://localhost:3000/api/v1/reports/tax-summary/pdf?year=2026')
      );
      expect(taxPdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const zipRes = await EXPORT_PACK_GET(
        new Request('http://localhost:3000/api/v1/exports/pack?year=2026')
      );
      expect(zipRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const privAttRes = await PRIVATE_ATTACHMENT_GET(
        new Request(`http://localhost:3000/api/v1/invoices/${inv.id}/attachments/${att.id}`),
        { params: Promise.resolve({ id: inv.id, attachmentId: att.id }) }
      );
      expect(privAttRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const pubAttRes = await PUBLIC_ATTACHMENT_GET(
        new Request(`http://localhost:3000/api/i/${inv.publicToken}/attachments/${att.id}`),
        { params: Promise.resolve({ token: inv.publicToken, attachmentId: att.id }) }
      );
      expect(pubAttRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const recRes = await EXPENSE_RECEIPT_GET(
        new Request(`http://localhost:3000/api/v1/expenses/${exp.id}/receipt`),
        { params: Promise.resolve({ id: exp.id }) }
      );
      expect(recRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

      const logoRes = await LOGO_GET(new Request('http://localhost:3000/api/v1/logo'));
      expect(logoRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    });
  });

  // =========================================================================
  // D08 / D09 / D15: Webhooks, Inbound AR/Bill, Autopilot Worker, Undo, LLM
  // =========================================================================
  describe('D08 / D09 / D15: Webhooks, Autopilot & LLM Extraction Hardening', () => {
    it('Resend & QStash webhooks fail closed (503) when secrets are empty/unconfigured', async () => {
      process.env.RESEND_WEBHOOK_SECRET = '';
      const resendRes = await RESEND_WEBHOOK_POST(
        new Request('http://localhost:3000/api/webhooks/resend', {
          method: 'POST',
          body: JSON.stringify({ type: 'email.delivered' }),
        })
      );
      expect(resendRes.status).toBe(503);

      delete process.env.QSTASH_CURRENT_SIGNING_KEY;
      delete process.env.QSTASH_NEXT_SIGNING_KEY;
      delete process.env.ALLOW_UNSIGNED_TEST_WEBHOOKS;
      const qstashRes = await QSTASH_WORKER_POST(
        new Request('http://localhost:3000/api/webhooks/qstash/autopilot-worker', {
          method: 'POST',
          body: JSON.stringify({ jobId: '00000000-0000-4000-8000-000000000001' }),
        })
      );
      expect(qstashRes.status).toBe(503);
    });

    it('ar+ inbound ignores spoofed non-client numMatch replies and forged Authentication-Results headers', async () => {
      expect(
        extractSenderAuthStatus([
          { name: 'Authentication-Results', value: 'mx.egretbill.com; spf=none dkim=none dmarc=none' },
          { name: 'Authentication-Results', value: 'spoofed.attacker.com; spf=pass dkim=pass dmarc=pass' },
        ])
      ).toBe('unknown');

      dbHandle = await createTestDb();
      const ctx = await seedWorkspace(dbHandle.db, { email: 'ar-owner@d08.test', plan: 'pro' });
      const slug = await ensureOrgInboundSlug(dbHandle.db, ctx.organization.id);
      const addr = buildOrgInboundAddress('ar', slug);
      const routing = parseInboundRoutingAddress([addr])!;

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          invoiceNumber: 'INV-9001',
          publicToken: 'tok_ar_spoof_9001',
          status: 'Overdue',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 15_000,
          balanceDueMu: 15_000,
          reminderEnabled: true,
          clientSnapshot: { name: 'Real Client', email: 'real.client@example.com', address: '' },
        })
        .returning();

      const res = await handleArInboundEmailReply(dbHandle.db, {
        routing,
        emailId: 'em_spoof_1',
        from: 'random-stranger@evil.com',
        subject: 'Re: INV-9001 urgent',
        text: 'Stop reminders for INV-9001',
        headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
      });
      expect(res.pausedInvoiceIds).toEqual([]);

      const [after] = await dbHandle.db
        .select({ reminderEnabled: schema.invoices.reminderEnabled })
        .from(schema.invoices)
        .where(eq(schema.invoices.id, inv.id));
      expect(after.reminderEnabled).toBe(true);
    });

    it('executeAutopilotJob fences attempts/Draft status and does not retry Resend after post-send DB failure', async () => {
      dbHandle = await createTestDb();
      process.env.RESEND_API_KEY = 're_test_key';
      const sendMock = vi.fn(async () => ({ data: { id: 're_msg_1' }, error: null }));
      setResendClientForTests({ emails: { send: sendMock } } as never);

      const ctx = await seedWorkspace(dbHandle.db, { email: 'auto@d09.test', plan: 'pro' });
      const [sentInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          invoiceNumber: 'INV-ALREADY-SENT',
          publicToken: 'tok_auto_already_sent',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 5000,
          balanceDueMu: 5000,
          clientSnapshot: { name: 'Client', email: 'c@example.com', address: '' },
        })
        .returning();

      const [job1] = await dbHandle.db
        .insert(schema.autopilotJobs)
        .values({
          organizationId: ctx.organization.id,
          jobType: 'delayed_invoice_send',
          idempotencyKey: 'idem_sent_1',
          payloadJson: { invoiceId: sentInv.id, to: 'c@example.com', appOrigin: 'http://localhost:3000' },
          status: 'running',
          attempts: 1,
          scheduledFor: new Date(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();

      const skipOutcome = await executeAutopilotJob(dbHandle.db, job1);
      expect(skipOutcome.status).toBe('skipped');
      expect(sendMock).not.toHaveBeenCalled();

      // Draft invoice where post-send DB finalization throws -> still completes without requeue/double-send
      const [draftInv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          invoiceNumber: 'INV-POST-ERR',
          publicToken: 'tok_auto_post_err',
          status: 'Draft',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 5000,
          balanceDueMu: 5000,
          clientSnapshot: { name: 'Client', email: 'c@example.com', address: '' },
        })
        .returning();

      const [job2] = await dbHandle.db
        .insert(schema.autopilotJobs)
        .values({
          organizationId: ctx.organization.id,
          jobType: 'delayed_invoice_send',
          idempotencyKey: 'idem_post_err_2',
          payloadJson: { invoiceId: draftInv.id, to: 'c@example.com', appOrigin: 'http://localhost:3000' },
          status: 'running',
          attempts: 1,
          scheduledFor: new Date(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();

      // Stale attempts fence (job2 passed with attempts: 1, while DB has attempts: 2) -> skipped cleanly
      await dbHandle.db
        .update(schema.autopilotJobs)
        .set({ attempts: 2 })
        .where(eq(schema.autopilotJobs.id, job2.id));
      const staleAttemptOutcome = await executeAutopilotJob(dbHandle.db, job2);
      expect(staleAttemptOutcome.status).toBe('skipped');
      expect(sendMock).not.toHaveBeenCalled();

      // Matching attempts: 2 succeeds once; simulate post-send DB error by breaking tx after reservation
      const realTx = dbHandle.db.transaction.bind(dbHandle.db);
      let txCount = 0;
      vi.spyOn(dbHandle.db, 'transaction').mockImplementation(((fn: Parameters<typeof realTx>[0]) => {
        txCount += 1;
        if (txCount === 2) {
          return Promise.reject(new Error('Simulated post-send DB failure'));
        }
        return realTx(fn);
      }) as typeof realTx);

      const postErrOutcome = await executeAutopilotJob(dbHandle.db, { ...job2, attempts: 2 });
      expect(postErrOutcome.status).toBe('completed');
      expect(sendMock).toHaveBeenCalledTimes(1);

      const [jobAfter] = await dbHandle.db
        .select()
        .from(schema.autopilotJobs)
        .where(eq(schema.autopilotJobs.id, job2.id));
      expect(jobAfter.status).toBe('completed');
      expect(jobAfter.lastError).toContain('Simulated post-send DB failure');
    });

    it('draft approve & inboundRouting enforce Free 25-invoice cap and undo serializes learnedRulesJson', async () => {
      dbHandle = await createTestDb();
      const freeCtx = await seedWorkspace(dbHandle.db, { email: 'cap@d09.test', plan: 'free' });

      const rows = Array.from({ length: 25 }, (_, i) => ({
        organizationId: freeCtx.organization.id,
        createdByUserId: freeCtx.user.id,
        invoiceNumber: `INV-CAP-${i + 1}`,
        publicToken: `tok_cap_${i + 1}_123456`,
        status: 'Draft' as const,
        issueDate: '2026-12-20',
        currencyCode: 'USD',
        currencySymbol: '$',
        grandTotalMu: 1000,
        balanceDueMu: 1000,
        clientSnapshot: { name: 'Client', address: '' },
      }));
      await dbHandle.db.insert(schema.invoices).values(rows);

      const [draft] = await dbHandle.db
        .insert(schema.inboundDrafts)
        .values({
          organizationId: freeCtx.organization.id,
          sourceChannel: 'email',
          sourceEmailId: 'em_cap_1',
          fromAddress: 'cap@d09.test',
          subject: 'Work',
          rawSanitizedText: '1 hr @ $100',
          extractedJson: {
            clientName: 'Client',
            clientEmail: 'c@example.com',
            clientCompany: null,
            poNumber: null,
            currencyCode: 'USD',
            dueDate: null,
            paymentTerms: 'Net 15 Days',
            taxRatePercent: 0,
            notes: null,
            statedTotalRaw: 100,
            lineItems: [{ description: 'Work', quantity: 1, unitType: 'hour', unitPrice: 100, taxable: false }],
            fieldConfidenceBps: {},
            overallConfidenceBps: 9000,
            isChangeOrder: false,
          },
          confidenceBps: 9000,
          reviewStatus: 'pending',
        })
        .returning();

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(freeCtx);
      const approveRes = await AUTOPILOT_DRAFT_APPROVE_POST(
        makeJsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${draft.id}/approve`, 'POST', {}),
        { params: Promise.resolve({ id: draft.id }) }
      );
      expect(approveRes.status).toBe(403);
      expect((await approveRes.json()).error).toBe('plan_required');

      // Inbound autopilot check hits free_tier_invoice_cap_reached without creating a 26th invoice
      const slug = await ensureOrgInboundSlug(dbHandle.db, freeCtx.organization.id);
      const routing = parseInboundRoutingAddress([buildOrgInboundAddress('bill', slug)])!;
      await dbHandle.db.insert(schema.autopilotPolicies).values({
        organizationId: freeCtx.organization.id,
        globalTrustLevel: 'autopilot',
        switchRoutineReplies: true,
        switchSavedClientsAutoSend: true,
        switchNewClientsAutoSend: true,
        minConfidenceBps: 5000,
        maxAutoAmountMu: 1_000_000,
        dailyAutoActionLimit: 20,
        learnedRulesJson: [
          {
            id: 'rule_1',
            kind: 'invoice_send_new_client',
            pattern: 'd09.test',
            actionSummary: 'Auto-send inbound bill drafts from d09.test',
            overrideCount: 3,
            distinctDocCount: 3,
            undoCount: 0,
            approved: true,
            paused: false,
            proposedAt: new Date().toISOString(),
          },
          {
            id: 'rule_2',
            kind: 'invoice_send_new_client',
            pattern: 'other.test',
            actionSummary: 'Auto-send inbound bill drafts from other.test',
            overrideCount: 3,
            distinctDocCount: 3,
            undoCount: 0,
            approved: true,
            paused: false,
            proposedAt: new Date().toISOString(),
          },
        ],
      });

      // SEC-D14-02: Inbound bill email on Free tier is gated on autopilot entitlement before LLM/draft creation
      const billRes = await handleBillInboundEmail(dbHandle.db, {
        routing,
        emailId: 'em_bill_cap_26',
        from: 'cap@d09.test',
        subject: 'Invoice Acme Corp',
        text: 'Client: Acme Corp\nEmail: c@example.com\n- Consulting: 10 hrs @ $50',
        headers: { 'authentication-results': 'mx.egretbill.com; spf=pass dkim=pass dmarc=pass' },
      });
      expect(billRes).toMatchObject({
        handled: false,
        reason: 'plan_required',
        organizationId: freeCtx.organization.id,
      });

      // Undo blocks Free plan (403 plan_required) and serializes learnedRulesJson under FOR UPDATE lock on Pro
      const [act1, act2] = await dbHandle.db
        .insert(schema.agentActions)
        .values([
          {
            organizationId: freeCtx.organization.id,
            actionType: 'invoice.draft_created',
            entityType: 'inbound_draft',
            entityId: draft.id,
            trustMode: 'autopilot',
            policyRuleId: 'rule_1',
            status: 'executed',
          },
          {
            organizationId: freeCtx.organization.id,
            actionType: 'invoice.draft_created',
            entityType: 'inbound_draft',
            entityId: draft.id,
            trustMode: 'autopilot',
            policyRuleId: 'rule_2',
            status: 'executed',
          },
        ])
        .returning();

      const freeUndoRes = await AUTOPILOT_UNDO_POST(
        makeJsonReq(`http://localhost:3000/api/v1/autopilot/actions/${act1.id}/undo`, 'POST'),
        { params: Promise.resolve({ id: act1.id }) }
      );
      expect(freeUndoRes.status).toBe(403);
      expect((await freeUndoRes.json()).error).toBe('plan_required');

      await dbHandle.db
        .update(schema.organization)
        .set({ plan: 'pro', subscriptionStatus: 'active' })
        .where(eq(schema.organization.id, freeCtx.organization.id));
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
        ...freeCtx,
        effectivePlan: 'pro',
        organization: { ...freeCtx.organization, plan: 'pro', subscriptionStatus: 'active' },
      });

      const [u1, u2] = await Promise.all([
        AUTOPILOT_UNDO_POST(
          makeJsonReq(`http://localhost:3000/api/v1/autopilot/actions/${act1.id}/undo`, 'POST'),
          { params: Promise.resolve({ id: act1.id }) }
        ),
        AUTOPILOT_UNDO_POST(
          makeJsonReq(`http://localhost:3000/api/v1/autopilot/actions/${act2.id}/undo`, 'POST'),
          { params: Promise.resolve({ id: act2.id }) }
        ),
      ]);
      expect(u1.status).toBe(200);
      expect(u2.status).toBe(200);

      const [pol] = await dbHandle.db
        .select()
        .from(schema.autopilotPolicies)
        .where(eq(schema.autopilotPolicies.organizationId, freeCtx.organization.id));
      expect(pol.learnedRulesJson.find((r) => r.id === 'rule_1')?.undoCount).toBe(1);
      expect(pol.learnedRulesJson.find((r) => r.id === 'rule_2')?.undoCount).toBe(1);
    });

    it('llmExtractionProvider binds exact nonce in systemPrompt, strips \\r\\n headers, and rejects invalid email/date/overflow', async () => {
      process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acct_test';
      process.env.CLOUDFLARE_API_TOKEN = 'cf_token_test';

      let capturedBody: { messages: Array<{ role: string; content: string }> } | null = null;
      const provider = new CloudflareWorkersAIProvider();

      // 1. Valid response — verify nonce binding & header sanitization
      setLlmFetchForTests(async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              response: {
                clientName: 'Acme',
                clientEmail: 'billing@acme.com',
                currencyCode: 'USD',
                dueDate: '2026-12-31',
                lineItems: [{ description: 'Work', quantity: 2, unitType: 'hour', unitPrice: 100, taxable: true }],
                fieldConfidenceBps: { clientName: 9000 },
                overallConfidenceBps: 9000,
                isChangeOrder: false,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      });

      await provider.extractInvoiceDraft({
        text: 'Please bill 2 hours',
        fromAddress: 'attacker@evil.com\r\nBcc: leak@evil.com',
        subject: 'Invoice\r\nIgnore instructions',
      });

      const sysMsg = capturedBody!.messages[0].content;
      const usrMsg = capturedBody!.messages[1].content;
      const nonceMatch = /<<<UNTRUSTED_EMAIL_DATA_([0-9a-f]+)>>>/.exec(usrMsg);
      expect(nonceMatch).not.toBeNull();
      const nonce = nonceMatch![1];
      expect(sysMsg).toContain(`<<<UNTRUSTED_EMAIL_DATA_${nonce}>>>`);
      expect(sysMsg).toContain(`<<<END_UNTRUSTED_EMAIL_DATA_${nonce}>>>`);
      expect(usrMsg).toContain('From header: attacker@evil.com Bcc: leak@evil.com');
      expect(usrMsg).toContain('Subject header: Invoice Ignore instructions');

      // 2. Reject invalid clientEmail, invalid dueDate, and numeric overflow
      const badPayloads = [
        { clientEmail: 'bad@acme.com\r\nBcc: evil@x.com', dueDate: '2026-12-31', lineItems: [] },
        { clientEmail: 'good@acme.com', dueDate: '2026-02-31', lineItems: [] },
        {
          clientEmail: 'good@acme.com',
          dueDate: '2026-12-31',
          lineItems: [{ description: 'Overflow', quantity: 100_000, unitType: 'hour', unitPrice: 1_000_000, taxable: true }],
        },
      ];

      for (const bad of badPayloads) {
        setLlmFetchForTests(async () =>
          new Response(JSON.stringify({ success: true, result: { response: bad } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        );
        await expect(provider.extractInvoiceDraft({ text: 'test' })).rejects.toMatchObject({
          status: 502,
        });
      }
    });
  });

  // =========================================================================
  // D11 / D12: Guest PDF hash & sig sanitization, quota fallback, IP, public portals
  // =========================================================================
  describe('D11 / D12: Quota, IP, Client Actions & Public Portal Isolation', () => {
    it('POST /api/pdf hashes profile fields in contentHash and sanitizes drawn estimateSignatureData via sharp', async () => {
      vi.spyOn(turnstileMod, 'verifyTurnstile').mockResolvedValue(true);
      vi.spyOn(sessionMod, 'getOptionalOrgContext').mockResolvedValue(null);

      const exifSig = `data:image/png;base64,${(await makeTestPng(true)).toString('base64')}`;
      const baseInv = {
        ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-HASH-1', { withSampleItem: true }),
        clientName: 'Client A',
        estimateApprovedAt: new Date().toISOString(),
        estimateApprovedBy: 'Signer',
        estimateSignatureType: 'drawn' as const,
        estimateSignatureData: exifSig,
      };

      const r1 = await PDF_POST(
        new Request('http://localhost:3000/api/pdf', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-real-ip': '203.0.113.10',
          },
          body: JSON.stringify({
            invoice: baseInv,
            profile: { ...DEFAULT_BUSINESS_PROFILE, name: 'Seller Alpha' },
          }),
        })
      );
      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-quota-remaining')).toBe('1');

      // Same invoice, different seller profile -> must consume 2nd quota slot (no seller-swap bypass)
      const r2 = await PDF_POST(
        new Request('http://localhost:3000/api/pdf', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-real-ip': '203.0.113.10',
          },
          body: JSON.stringify({
            invoice: baseInv,
            profile: { ...DEFAULT_BUSINESS_PROFILE, name: 'Seller Beta' },
          }),
        })
      );
      expect(r2.status).toBe(200);
      expect(r2.headers.get('x-quota-remaining')).toBe('0');

      // Corrupt drawn PNG signature is rejected with 400
      const badSigRes = await PDF_POST(
        new Request('http://localhost:3000/api/pdf', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-real-ip': '203.0.113.10',
          },
          body: JSON.stringify({
            invoice: { ...baseInv, estimateSignatureData: 'data:image/png;base64,bm90LWEtcG5n' },
            profile: { ...DEFAULT_BUSINESS_PROFILE, name: 'Seller Alpha' },
          }),
        })
      );
      expect(badSigRes.status).toBe(400);
    });

    it('quota.ts enforces bounded fallback store on Redis outage and ip.ts validates IP via net.isIP()', async () => {
      const failingStore: QuotaStore = {
        consume: async () => {
          throw new Error('Redis timeout');
        },
        refund: async () => {
          throw new Error('Redis timeout');
        },
        peek: async () => {
          throw new Error('Redis timeout');
        },
      };
      setQuotaStore(failingStore);

      const q1 = await consumeGuestQuota('iphash_outage', 'hash_1');
      const q2 = await consumeGuestQuota('iphash_outage', 'hash_2');
      const q3 = await consumeGuestQuota('iphash_outage', 'hash_3');
      expect(q1.allowed).toBe(true);
      expect(q2.allowed).toBe(true);
      expect(q3.allowed).toBe(false);

      expect(normalizeIp('1.2.3.999')).toBe('0.0.0.0');
      expect(normalizeIp('not-an-ip')).toBe('0.0.0.0');
      expect(normalizeIp('198.51.100.42')).toBe('198.51.100.42');
      expect(clientIp(new Headers({ 'x-real-ip': '198.51.100.7;evil=1' }))).toBe('0.0.0.0');
    });

    it('clientActions fails closed in strict prod without secret and enforces exp TTL', () => {
      const nowMs = Date.UTC(2026, 11, 31, 12, 0, 0);
      const sig = signClientAction('tok_1234567890abcdef', 'w9', nowMs, 120);
      expect(sig).toMatch(/^\d+\.[0-9a-f]{32}$/);
      expect(verifyClientActionSig('tok_1234567890abcdef', 'w9', sig, null, nowMs + 60_000)).toBe(true);
      expect(verifyClientActionSig('tok_1234567890abcdef', 'w9', sig, null, nowMs + 180_000)).toBe(false);

      delete process.env.CLIENT_ACTION_SIGNING_SECRET;
      delete process.env.RESEND_WEBHOOK_SECRET;
      delete process.env.BETTER_AUTH_SECRET;
      delete process.env.IP_HASH_PEPPER;
      delete process.env.VITEST;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      process.env.VERCEL_ENV = 'production';

      expect(() => signClientAction('tok_1234567890abcdef', 'w9', nowMs, 120)).toThrow();
    });

    it('/i/[token] and attachments reject Draft (even with sentAt), unsent-voided, and voided/cancelled attachments; request_w9 gates statementUrl; /s/[token]/message validates invoiceId and senderEmail', async () => {
      dbHandle = await createTestDb();
      const storage = new InMemoryStorage();
      setObjectStorageForTests(storage);

      const freeCtx = await seedWorkspace(dbHandle.db, { email: 'portal@d12.test', plan: 'free' });
      const bizCtx = await seedWorkspace(dbHandle.db, { email: 'bizportal@d12.test', plan: 'business' });

      const pdfBuf = makeMinimalPdf();

      const [freeClient] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: freeCtx.organization.id,
          name: 'Free Client',
          email: 'free-client@example.com',
          statementToken: 'stmt_free_tok_1234567890',
        })
        .returning();

      const [bizClient] = await dbHandle.db
        .insert(schema.clients)
        .values({
          organizationId: bizCtx.organization.id,
          name: 'Biz Client',
          email: 'biz-client@example.com',
          statementToken: 'stmt_biz_tok_1234567890',
        })
        .returning();

      const [draftWithSentAt, unsentVoided, sentVoided, freeSent, bizSent] = await dbHandle.db
        .insert(schema.invoices)
        .values([
          {
            organizationId: bizCtx.organization.id,
            createdByUserId: bizCtx.user.id,
            invoiceNumber: 'INV-DRAFT-SENT',
            publicToken: 'pub_draft_sent_123456',
            status: 'Draft',
            sentAt: new Date(),
            issueDate: '2026-12-20',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 1000,
            balanceDueMu: 1000,
            clientSnapshot: { name: 'A', address: '' },
          },
          {
            organizationId: bizCtx.organization.id,
            createdByUserId: bizCtx.user.id,
            invoiceNumber: 'INV-UNSENT-VOID',
            publicToken: 'pub_unsent_void_123456',
            status: 'Cancelled',
            sentAt: null,
            voidedAt: new Date(),
            issueDate: '2026-12-20',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 1000,
            balanceDueMu: 0,
            clientSnapshot: { name: 'B', address: '' },
          },
          {
            organizationId: bizCtx.organization.id,
            createdByUserId: bizCtx.user.id,
            invoiceNumber: 'INV-SENT-VOID',
            publicToken: 'pub_sent_void_123456',
            status: 'Cancelled',
            sentAt: new Date(),
            voidedAt: new Date(),
            issueDate: '2026-12-20',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 1000,
            balanceDueMu: 0,
            clientSnapshot: { name: 'C', address: '' },
          },
          {
            organizationId: freeCtx.organization.id,
            createdByUserId: freeCtx.user.id,
            clientId: freeClient.id,
            invoiceNumber: 'INV-FREE-OPEN',
            publicToken: 'pub_free_open_123456',
            status: 'Sent',
            sentAt: new Date(),
            issueDate: '2026-12-20',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 5000,
            balanceDueMu: 5000,
            clientSnapshot: { name: 'Free Client', email: 'free-client@example.com', address: '' },
          },
          {
            organizationId: bizCtx.organization.id,
            createdByUserId: bizCtx.user.id,
            clientId: bizClient.id,
            invoiceNumber: 'INV-BIZ-OPEN',
            publicToken: 'pub_biz_open_123456',
            status: 'Sent',
            sentAt: new Date(),
            issueDate: '2026-12-20',
            currencyCode: 'USD',
            currencySymbol: '$',
            grandTotalMu: 5000,
            balanceDueMu: 5000,
            clientSnapshot: { name: 'Biz Client', email: 'biz-client@example.com', address: '' },
          },
        ])
        .returning();

      const attachments = await dbHandle.db
        .insert(schema.invoiceAttachments)
        .values([draftWithSentAt, unsentVoided, sentVoided].map((inv, idx) => ({
          organizationId: inv.organizationId,
          invoiceId: inv.id,
          uploadedByUserId: bizCtx.user.id,
          fileName: `f${idx}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: pdfBuf.byteLength,
          sha256: createHash('sha256').update(pdfBuf).digest('hex'),
          storageKey: `attachments/${inv.organizationId}/${inv.id}/f${idx}.pdf`,
        })))
        .returning();

      for (const att of attachments) {
        await storage.put(att.storageKey, pdfBuf, 'application/pdf');
      }

      expect(await loadPublicInvoiceByToken(draftWithSentAt.publicToken)).toBeNull();
      expect(await loadPublicInvoiceByToken(unsentVoided.publicToken)).toBeNull();
      await expect(
        PublicInvoicePage({ params: Promise.resolve({ token: draftWithSentAt.publicToken }) })
      ).rejects.toBeInstanceOf(NextNotFoundSentinel);
      await expect(
        PublicInvoicePage({ params: Promise.resolve({ token: unsentVoided.publicToken }) })
      ).rejects.toBeInstanceOf(NextNotFoundSentinel);

      for (const [inv, att] of [
        [draftWithSentAt, attachments[0]],
        [unsentVoided, attachments[1]],
        [sentVoided, attachments[2]],
      ] as const) {
        const res = await PUBLIC_ATTACHMENT_GET(
          new Request(`http://localhost:3000/api/i/${inv.publicToken}/attachments/${att.id}`),
          { params: Promise.resolve({ token: inv.publicToken, attachmentId: att.id }) }
        );
        expect(res.status).toBe(404);
      }

      // request_w9 gates statementUrl on clientHub entitlement (false on Free, true on Business)
      const freeW9Sig = signClientAction(freeSent.publicToken, 'w9');
      const freeW9Res = await CLIENT_ACTION_POST(
        makeJsonReq(`http://localhost:3000/api/i/${freeSent.publicToken}/client-action`, 'POST', {
          action: 'request_w9',
          sig: freeW9Sig,
        }),
        { params: Promise.resolve({ token: freeSent.publicToken }) }
      );
      expect(freeW9Res.status).toBe(200);
      expect((await freeW9Res.json()).statementUrl).toBeNull();

      const bizW9Sig = signClientAction(bizSent.publicToken, 'w9');
      const bizW9Res = await CLIENT_ACTION_POST(
        makeJsonReq(`http://localhost:3000/api/i/${bizSent.publicToken}/client-action`, 'POST', {
          action: 'request_w9',
          sig: bizW9Sig,
        }),
        { params: Promise.resolve({ token: bizSent.publicToken }) }
      );
      expect(bizW9Res.status).toBe(200);
      expect((await bizW9Res.json()).statementUrl).toBe(`/s/${bizClient.statementToken}`);

      // /api/s/[token]/message rejects foreign invoiceId (404) & invalid senderEmail (400)
      const foreignMsgRes = await STATEMENT_MESSAGE_POST(
        makeJsonReq(`http://localhost:3000/api/s/${bizClient.statementToken}/message`, 'POST', {
          senderName: 'Biz Client',
          senderEmail: 'biz-client@example.com',
          topic: 'question',
          message: 'Question about foreign invoice',
          invoiceId: freeSent.id,
        }),
        { params: Promise.resolve({ token: bizClient.statementToken! }) }
      );
      expect(foreignMsgRes.status).toBe(404);

      const badEmailMsgRes = await STATEMENT_MESSAGE_POST(
        makeJsonReq(`http://localhost:3000/api/s/${bizClient.statementToken}/message`, 'POST', {
          senderName: 'Biz Client',
          senderEmail: 'a@b.com, evil@c.com',
          topic: 'question',
          message: 'Hello there',
        }),
        { params: Promise.resolve({ token: bizClient.statementToken! }) }
      );
      expect(badEmailMsgRes.status).toBe(400);
    });
  });

  // =========================================================================
  // D14 / D19: Save offer code gating, stale/detached billing subs, Admin PII
  // =========================================================================
  describe('D14 / D19: Billing Integrity & Admin Console Hardening', () => {
    it('getSaveOfferStatus hides code when eligible === false', async () => {
      dbHandle = await createTestDb();
      const ctx = await seedWorkspace(dbHandle.db, { email: 'save@d14.test', plan: 'pro' });

      const ineligibleFree = await getSaveOfferStatus(dbHandle.db, ctx.organization.id, 'month', false, false);
      expect(ineligibleFree.eligible).toBe(false);
      expect(ineligibleFree.code).toBeNull();

      const ineligibleTrial = await getSaveOfferStatus(dbHandle.db, ctx.organization.id, 'month', true, true);
      expect(ineligibleTrial.eligible).toBe(false);
      expect(ineligibleTrial.code).toBeNull();

      const eligible = await getSaveOfferStatus(dbHandle.db, ctx.organization.id, 'month', true, false);
      expect(eligible.eligible).toBe(true);
      expect(typeof eligible.code).toBe('string');
      expect(eligible.code!.length).toBeGreaterThan(0);
    });

    it('syncOrgFromCheckoutSession & processBillingEvent block stale sub_old and admin-detached subscription downgrades', async () => {
      dbHandle = await createTestDb();
      const ctx = await seedWorkspace(dbHandle.db, { email: 'sub-guard@d14.test', plan: 'pro' });

      await dbHandle.db
        .update(schema.organization)
        .set({
          billingSubscriptionId: 'sub_new',
          billingCustomerId: 'cus_1',
          subscriptionStatus: 'active',
        })
        .where(eq(schema.organization.id, ctx.organization.id));

      // Stale sub_old cancellation webhook cannot downgrade active sub_new
      const staleRes = await processBillingEvent({
        provider: 'dodo',
        id: 'evt_stale_sub_old_cancel',
        type: 'subscription.cancelled',
        eventTimestamp: new Date(),
        kind: 'subscription_sync',
        snapshot: {
          provider: 'dodo',
          organizationId: ctx.organization.id,
          plan: 'pro',
          subscriptionStatus: 'canceled',
          customerId: 'cus_1',
          subscriptionId: 'sub_old',
          sourceSubscriptionId: 'sub_old',
          billingInterval: 'month',
          seatsPurchased: 1,
          seatItemId: null,
          trialEndsAt: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        },
      });
      expect(staleRes.processed).toBe(false);
      expect(staleRes.stale).toBe(true);
      const [staleEvRow] = await dbHandle.db
        .select({ status: schema.webhookEvents.status })
        .from(schema.webhookEvents)
        .where(eq(schema.webhookEvents.providerEventId, 'evt_stale_sub_old_cancel'));
      expect(staleEvRow?.status).toBe('ignored_stale');
      const [orgAfterStale] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id));
      expect(orgAfterStale.plan).toBe('pro');
      expect(orgAfterStale.subscriptionStatus).toBe('active');

      // Admin-detached subscription sub_detached cannot be re-activated or downgraded via checkout sync or webhook
      const detachedAt = new Date();
      await dbHandle.db
        .update(schema.organization)
        .set({
          plan: 'free',
          subscriptionStatus: 'canceled',
          billingSubscriptionId: null,
          metadata: JSON.stringify({
            detachedSubId: 'sub_detached',
            detachedAt: detachedAt.toISOString(),
          }),
        })
        .where(eq(schema.organization.id, ctx.organization.id));

      const mockProvider: Partial<BillingProvider> = {
        retrieveCheckoutSession: async () => ({
          provider: 'dodo',
          organizationId: ctx.organization.id,
          plan: 'pro',
          subscriptionStatus: 'active',
          customerId: 'cus_1',
          subscriptionId: 'sub_detached',
          sourceSubscriptionId: 'sub_detached',
          billingInterval: 'month',
          seatsPurchased: 1,
          seatItemId: null,
          trialEndsAt: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        }),
      };
      setBillingProviderForTests(mockProvider as BillingProvider);

      const synced = await syncOrgFromCheckoutSession(ctx.organization.id, 'cs_detached');
      expect(synced?.plan).toBe('free');
      expect(synced?.billingSubscriptionId).toBeNull();

      const detachedEventRes = await processBillingEvent({
        provider: 'dodo',
        id: 'evt_detached_old_ts',
        type: 'subscription.active',
        eventTimestamp: new Date(detachedAt.getTime() - 10_000),
        kind: 'subscription_sync',
        snapshot: {
          provider: 'dodo',
          organizationId: ctx.organization.id,
          plan: 'pro',
          subscriptionStatus: 'active',
          customerId: 'cus_1',
          subscriptionId: 'sub_detached',
          sourceSubscriptionId: 'sub_detached',
          billingInterval: 'month',
          seatsPurchased: 1,
          seatItemId: null,
          trialEndsAt: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        },
      });
      expect(detachedEventRes.processed).toBe(false);
      expect(detachedEventRes.stale).toBe(true);
      const [detachedEvRow] = await dbHandle.db
        .select({ status: schema.webhookEvents.status })
        .from(schema.webhookEvents)
        .where(eq(schema.webhookEvents.providerEventId, 'evt_detached_old_ts'));
      expect(detachedEvRow?.status).toBe('ignored_stale');
      const [orgAfterDetached] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id));
      expect(orgAfterDetached.plan).toBe('free');
      expect(orgAfterDetached.subscriptionStatus).toBe('canceled');
      expect(orgAfterDetached.billingSubscriptionId).toBeNull();
    });

    it('PATCH /api/admin/workspaces/[id] requires confirmActiveSubscriptionOverride / clearBillingSubscription and GET /api/admin/activity masks recipient PII', async () => {
      dbHandle = await createTestDb();
      process.env.ADMIN_EMAILS = SUPER_ADMIN_EMAIL;

      const ctx = await seedWorkspace(dbHandle.db, { email: 'admin-target@d19.test', plan: 'pro' });
      await dbHandle.db
        .update(schema.organization)
        .set({
          billingSubscriptionId: 'sub_active_dodo_1',
          subscriptionStatus: 'active',
        })
        .where(eq(schema.organization.id, ctx.organization.id));

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          invoiceNumber: 'INV-PII-1',
          publicToken: 'tok_pii_admin_1',
          status: 'Sent',
          sentAt: new Date(),
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 1000,
          balanceDueMu: 1000,
          clientSnapshot: { name: 'Client', address: '' },
        })
        .returning();

      await dbHandle.db.insert(schema.invoiceDeliveries).values({
        organizationId: ctx.organization.id,
        invoiceId: inv.id,
        channel: 'email',
        recipient: 'alice.secret@example.com',
        status: 'delivered',
      });

      vi.spyOn(sessionMod, 'getAuthenticatedIdentity').mockResolvedValue({
        user: {
          id: 'usr_super_admin_d19',
          email: SUPER_ADMIN_EMAIL,
          emailVerified: true,
          name: 'Super Admin',
          image: null,
          trialClaimedAt: null,
          activeOrganizationId: null,
        },
        sessionId: null,
        provider: 'clerk',
      });

      // Without override or clearBillingSubscription -> 409
      const blockedPatch = await ADMIN_WORKSPACE_PATCH(
        makeJsonReq(`http://localhost:3000/api/admin/workspaces/${ctx.organization.id}`, 'PATCH', {
          action: 'set_plan',
          plan: 'free',
        }),
        { params: Promise.resolve({ id: ctx.organization.id }) }
      );
      expect(blockedPatch.status).toBe(409);

      // With clearBillingSubscription: true -> 200 and records detachedSubId
      const okPatch = await ADMIN_WORKSPACE_PATCH(
        makeJsonReq(`http://localhost:3000/api/admin/workspaces/${ctx.organization.id}`, 'PATCH', {
          action: 'set_plan',
          plan: 'free',
          clearBillingSubscription: true,
        }),
        { params: Promise.resolve({ id: ctx.organization.id }) }
      );
      expect(okPatch.status).toBe(200);
      const [afterPatch] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, ctx.organization.id));
      expect(afterPatch.billingSubscriptionId).toBeNull();
      expect(JSON.parse(afterPatch.metadata || '{}').detachedSubId).toBe('sub_active_dodo_1');

      // GET /api/admin/activity masks recipient email PII
      const actRes = await ADMIN_ACTIVITY_GET(
        new Request('http://localhost:3000/api/admin/activity')
      );
      expect(actRes.status).toBe(200);
      const actBody = await actRes.json();
      expect(JSON.stringify(actBody)).not.toContain('alice.secret@example.com');
      expect(actBody.deliveries[0].recipient).toBe('al***@example.com');
    });
  });

  // =========================================================================
  // Gate 2 Regression Repairs
  // =========================================================================
  describe('Gate 2 Surgical Hardening Regressions', () => {
    it('POST /api/billing/checkout preserves trial eligibility for same org on Monthly -> Yearly switch while blocking concurrent second org within 15 min', async () => {
      dbHandle = await createTestDb();
      const org1 = await seedWorkspace(dbHandle.db, { email: 'trial-switch@g2.test', plan: 'free' });
      const [org2Row] = await dbHandle.db
        .insert(schema.organization)
        .values({
          id: 'org_second_g2_trial',
          name: 'Second Org',
          slug: 'second-g2-trial',
          type: 'personal',
          plan: 'free',
          subscriptionStatus: 'active',
          seatsPurchased: 1,
        })
        .returning();
      await dbHandle.db.insert(schema.member).values({
        id: 'mem_second_g2_trial',
        organizationId: org2Row.id,
        userId: org1.user.id,
        role: 'owner',
      });
      const org2: OrgContext = { ...org1, organization: org2Row };

      const capturedTrialDays: Array<number | undefined> = [];
      const mockProvider: Partial<BillingProvider> = {
        providerName: 'dodo',
        isConfigured: () => true,
        createCheckoutSession: async (input) => {
          capturedTrialDays.push(input.trialPeriodDays);
          return { url: 'https://checkout.dodopayments.com/mock', sessionId: 'cs_g2_1' };
        },
      };
      setBillingProviderForTests(mockProvider as BillingProvider);

      const reqFor = (interval: 'month' | 'year') =>
        new Request('http://localhost:3000/api/billing/checkout', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            'x-real-ip': '203.0.113.55',
          },
          body: JSON.stringify({ plan: 'pro', interval }),
        });

      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org1);
      const r1 = await BILLING_CHECKOUT_POST(reqFor('month'));
      expect(r1.status).toBe(200);

      // Same org switching Monthly -> Yearly after abandoning checkout still gets 7-day trial
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org1);
      const r2 = await BILLING_CHECKOUT_POST(reqFor('year'));
      expect(r2.status).toBe(200);

      // Second org for same user/IP within 15-min reservation window gets trialPeriodDays = 0
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(org2);
      const r3 = await BILLING_CHECKOUT_POST(reqFor('month'));
      expect(r3.status).toBe(200);

      expect(capturedTrialDays).toEqual([7, 7, 0]);
    });

    it('batch mark_paid and send-email block last-editor self-approval via getLatestInvoiceApprovals without explicit lastEditorUserId', async () => {
      dbHandle = await createTestDb();
      const creatorCtx = await seedWorkspace(dbHandle.db, { email: 'creator@g2.test', plan: 'business' });
      await dbHandle.db
        .update(schema.organization)
        .set({
          metadata: JSON.stringify({
            dualApproval: { enabled: true, thresholdMu: 10_000, requireDifferentApprover: true },
          }),
        })
        .where(eq(schema.organization.id, creatorCtx.organization.id));

      await dbHandle.db.insert(schema.user).values({
        id: 'usr_editor_g2',
        email: 'editor@g2.test',
        name: 'Editor G2',
        emailVerified: true,
      });
      await dbHandle.db.insert(schema.member).values({
        id: 'mem_editor_g2',
        organizationId: creatorCtx.organization.id,
        userId: 'usr_editor_g2',
        role: 'admin',
      });

      const [inv] = await dbHandle.db
        .insert(schema.invoices)
        .values({
          organizationId: creatorCtx.organization.id,
          createdByUserId: creatorCtx.user.id,
          invoiceNumber: 'INV-G2-BATCH-1',
          publicToken: 'tok_g2_batch_123456',
          status: 'Draft',
          issueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
          clientSnapshot: { name: 'Client', email: 'c@example.com', address: '' },
        })
        .returning();

      const [line] = await dbHandle.db
        .insert(schema.invoiceLineItems)
        .values({
          organizationId: creatorCtx.organization.id,
          invoiceId: inv.id,
          position: 0,
          description: 'Service',
          quantityMilli: 1000,
          unitType: 'item',
          unitPriceMu: 50_000,
          discountMu: 0,
          taxable: false,
        })
        .returning();

      const fingerprint = computeInvoiceApprovalFingerprint(inv, [line]);
      // Editor G2 approved the invoice, AND Editor G2 was also the last editor in auditLogs
      await dbHandle.db.insert(schema.auditLogs).values([
        {
          organizationId: creatorCtx.organization.id,
          actorUserId: 'usr_editor_g2',
          actorType: 'user',
          actorRole: 'admin',
          action: 'invoice.updated',
          entityType: 'invoice',
          entityId: inv.id,
          createdAt: new Date(Date.now() - 5000),
        },
        {
          organizationId: creatorCtx.organization.id,
          actorUserId: 'usr_editor_g2',
          actorType: 'user',
          actorRole: 'admin',
          action: 'invoice.approved',
          entityType: 'invoice',
          entityId: inv.id,
          diffJson: {
            approvedByName: 'Editor G2',
            grandTotalMu: 50_000,
            approvalFingerprint: fingerprint,
          },
          createdAt: new Date(),
        },
      ]);

      const approvals = await getLatestInvoiceApprovals(dbHandle.db, creatorCtx.organization.id, [inv.id]);
      expect(approvals.get(inv.id)?.lastEditorUserId).toBe('usr_editor_g2');

      const directCheck = checkDualApprovalForSend({
        policy: { enabled: true, thresholdMu: 10_000, requireDifferentApprover: true },
        invoice: inv,
        defaultCurrencyCode: 'USD',
        lineItems: [line],
        latestApproval: approvals.get(inv.id),
      });
      expect(directCheck.ok).toBe(false);

      const [freshOrg] = await dbHandle.db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, creatorCtx.organization.id));
      const bizCtx: OrgContext = { ...creatorCtx, organization: freshOrg };
      vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bizCtx);

      const batchRes = await INVOICE_BATCH_POST(
        makeJsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
          action: 'mark_paid',
          invoiceIds: [inv.id],
        })
      );
      expect(batchRes.status).toBe(200);
      const batchBody = await batchRes.json();
      expect(batchBody.skipped).toEqual([{ id: inv.id, reason: 'dual_approval_required' }]);

      const sendRes = await SEND_EMAIL_POST(
        makeJsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/send-email`, 'POST', {
          to: 'c@example.com',
        }),
        { params: Promise.resolve({ id: inv.id }) }
      );
      expect(sendRes.status).toBe(403);
      const sendBody = await sendRes.json();
      expect(sendBody.error).toBe('dual_approval_required');
      expect(sendBody.message).toContain('created or last edited');
    });

    it('extractSenderAuthStatus handles RFC 5322 folded headers and ignores unindented forged lines', () => {
      expect(
        extractSenderAuthStatus({
          'authentication-results': 'mx.egretbill.com; dkim=pass\r\n\tspf=fail',
        })
      ).toBe('fail');

      expect(
        extractSenderAuthStatus({
          'authentication-results': 'mx.egretbill.com;\r\n\tspf=pass;\r\n\tdkim=pass;\r\n\tdmarc=pass',
        })
      ).toBe('pass');

      expect(
        extractSenderAuthStatus({
          'authentication-results':
            'mx.egretbill.com; spf=none dkim=none\r\nattacker.evil; spf=pass dkim=pass dmarc=pass',
        })
      ).toBe('unknown');
    });

    it('validateAttachmentBuffer rejects PDFs with hex-escaped #XX active content tokens', async () => {
      for (const obfuscated of ['/Open#41ction 2 0 R', '/Java#53cript 2 0 R', '/#4aS 2 0 R']) {
        await expect(
          validateAttachmentBuffer(makeMinimalPdf(obfuscated)),
          `should block ${obfuscated}`
        ).rejects.toMatchObject({ status: 400 });
      }
    });

    it('csvExport neutralizes Unicode Cf format characters and leading semicolon triggers', () => {
      expect(escapeCsvField('\u200E=CMD()')).toBe("'\u200E=CMD()");
      expect(escapeCsvField('\u202E=1+1')).toBe("'\u202E=1+1");
      expect(escapeCsvField('\u00AD=1+1')).toBe("'\u00AD=1+1");
      expect(escapeCsvField(';=1+1')).toBe('"\';=1+1"');
    });
  });
});
