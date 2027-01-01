import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { POST as CANCEL_JOB_POST } from '../../app/api/v1/autopilot/jobs/[id]/cancel/route';
import { GET as EXPENSES_GET } from '../../app/api/v1/expenses/route';
import { POST as REBILL_POST } from '../../app/api/v1/expenses/rebill/route';
import { POST as PROGRESS_DRAW_POST } from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { POST as VOID_POST } from '../../app/api/v1/invoices/[id]/void/route';
import { POST as VERIFY_EMAIL_POST } from '../../app/api/v1/profile/verify-email/route';
import { BusinessSettings } from '../../components/BusinessSettings';
import { MarketingHeader } from '../../components/MarketingHeader';
import { ProgressDrawModal } from '../../components/ProgressDrawModal';
import { PublicEstimateApproveCard } from '../../components/PublicEstimateApproveCard';
import { RecurringScheduleModal } from '../../components/RecurringScheduleModal';
import { UpgradeModal } from '../../components/UpgradeModal';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import type { WorkspacePlanInfo } from '../repo/types';
import {
  MAX_AR_RECURRING_PER_RUN,
  MAX_AR_REMINDERS_PER_RUN,
  runArAutomation,
} from '../server/arAutomation';
import {
  enqueueAutopilotJob,
  executeAutopilotJob,
} from '../server/autopilotJobs';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import {
  computeProgressDrawLineItems,
  type ProgressDrawSourceQuote,
} from '../server/progressDraws';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as remindersEmailMod from '../server/remindersEmail';
import {
  ClientWriteSchema,
  EstimateApproveSchema,
  InvoiceWriteSchema,
  ProfileUpdateSchema,
} from '../server/schemas';
import * as sessionMod from '../server/session';
import { parseSmartPasteText } from '../smartPasteParser';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { Invoice } from '../types';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function jsonReq(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const PRO_PLAN_INFO: WorkspacePlanInfo = {
  mode: 'cloud',
  effectivePlan: 'pro',
  subscriptionStatus: 'active',
  isTrial: false,
  trialExpired: false,
  trialEndsAt: null,
  trialDaysLeft: 0,
  hasUsedTrial: true,
  orgId: 'org_qa_final',
  orgName: 'QA Final Studio',
  role: 'owner',
  isAdmin: false,
  seatsPurchased: 1,
  hasActiveSubscription: true,
  hasBillingCustomer: true,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
  workspaces: [
    {
      id: 'org_qa_final',
      name: 'QA Final Studio',
      type: 'personal',
      plan: 'pro',
      effectivePlan: 'pro',
      role: 'owner',
      seatsPurchased: 1,
    },
  ],
  cloudLimits: null,
  user: {
    id: 'usr_qa_final',
    email: 'owner@qafinal.test',
    name: 'QA Owner',
    image: null,
  },
};

function sampleInvoice(over: Partial<Invoice> = {}): Invoice {
  const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'QUO-1001', {
    withSampleItem: true,
    now: new Date(2026, 11, 23),
  });
  return {
    ...base,
    id: '550e8400-e29b-41d4-a716-446655440001',
    documentType: 'quote',
    clientName: 'Northwind Traders',
    clientEmail: 'ap@northwind.test',
    status: 'Sent',
    ...over,
  };
}

describe('Phase 1 QA Final Pass Regressions', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_API_KEY = 're_test_qa_final_pass';
    delete process.env.DISABLE_AR_CRON;
    delete process.env.AUTOPILOT_GLOBAL_KILL;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) delete process.env[key];
    }
    Object.assign(process.env, origEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('BUG-V02-01 & BUG-V02-02: Smart Paste handles long From: whitespace in linear time (<50ms) and excludes phrased negatives while preserving legitimate fees', () => {
    const t0 = performance.now();
    const redosInput = 'From: ' + ' '.repeat(30_000) + 'end';
    const redosRes = parseSmartPasteText(redosInput);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(redosRes.clientEmail).toBeUndefined();

    const validHeader = parseSmartPasteText(
      'From: "Sarah Chen" <sarah@northstar.co>\nConsulting: $200.00'
    );
    expect(validHeader.clientName).toBe('Sarah Chen');
    expect(validHeader.clientEmail).toBe('sarah@northstar.co');

    const text = [
      'Refund (partial): $50.00',
      'Credit for downtime: $75.00',
      'Credit note #12: $100.00',
      'Discount 20%: $40.00',
      'Reversal - $25.00',
      'Credit card processing fee: $35.00',
      'Discounted audit: $400.00',
    ].join('\n');

    const res = parseSmartPasteText(text);
    const descriptions = res.lineItems.map((l) => l.description);
    expect(descriptions).toEqual(['Credit card processing fee', 'Discounted audit']);
    expect(res.lineItems.map((l) => l.unitPrice)).toEqual([35, 400]);
  });

  it('V03-01 & V03-02: PublicEstimateApproveCard resets hasDrawn on mode switch, paints dot on pointerdown, and guards draw/submit with refs', () => {
    const html = renderToStaticMarkup(
      React.createElement(PublicEstimateApproveCard, {
        token: 'tok_v03_check_123456',
        documentType: 'quote',
        estimateApprovedAt: null,
        estimateApprovedBy: null,
      })
    );
    expect(html).toContain('Type Signature');
    expect(html).toContain('Draw Signature');
    expect(html).toContain('Approve Quote');

    const src = readRepoFile('components/PublicEstimateApproveCard.tsx');
    expect(src).toContain('const isDrawingRef = useRef<boolean>(false);');
    expect(src).toContain('const submittingRef = useRef<boolean>(false);');
    expect(src).toMatch(/switchMode\s*=\s*\(nextMode:\s*'typed'\s*\|\s*'drawn'\)\s*=>\s*\{[\s\S]*?isDrawingRef\.current\s*=\s*false;\s*setHasDrawn\(false\);\s*setMode\(nextMode\);/);
    expect(src).toContain("onClick={() => switchMode('typed')}");
    expect(src).toContain("onClick={() => switchMode('drawn')}");
    expect(src).toMatch(/handlePointerDown[\s\S]*?ctx\.arc\(x,\s*y,\s*1\.1,\s*0,\s*Math\.PI\s*\*\s*2\);\s*ctx\.fill\(\);/);
    expect(src).toMatch(/handleApprove[\s\S]*?if\s*\(submittingRef\.current\)\s*return;/);
  });

  it('V04-01..04: Progress draws avoid phantom $0.01 lines on $4.51 CAD 0%+7% inclusive, reject ¥10 @ 1% & 0.004% with 400, and keep modal scrollable & final estimate exact', async () => {
    // V04-01: $4.51 CAD (451 mu) with 0% primary + 7% secondary inclusive tax
    // Taxable net at 7% inclusive: 451 - round(451 - 451 / 1.07) = 451 - 30 = 421 mu
    const cadQuote: ProgressDrawSourceQuote = {
      id: 'quote_cad_451',
      invoiceNumber: 'QUO-CAD-451',
      projectTitle: 'CAD Inclusive',
      currencyCode: 'CAD',
      currencySymbol: 'CA$',
      subtotalMu: 451,
      discountTotalMu: 0,
      taxableSubtotalMu: 421,
      taxTotalMu: 30,
      shippingFeeMu: 0,
      grandTotalMu: 451,
      taxRateBps: 0,
      taxRatePpm: 0,
      taxMode: 'inclusive',
      withholdingRateBps: 0,
      issuerSnapshot: {
        name: 'CAD Studio',
        ownerName: '',
        email: '',
        phone: '',
        website: '',
        address: '',
        secondaryTaxRate: 7,
      },
    };

    const draw1 = computeProgressDrawLineItems({
      sourceQuote: cadQuote,
      priorDraws: [],
      requestedPercentBps: 5000,
      drawIndex: 1,
    });
    expect(draw1.lineItems.some((l) => /adjustment|rounding/i.test(l.description))).toBe(false);

    const draw2 = computeProgressDrawLineItems({
      sourceQuote: cadQuote,
      priorDraws: [
        {
          percentBps: 5000,
          subtotalMu: draw1.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: draw1.taxableSubtotalMu,
          taxTotalMu: draw1.taxTotalMu,
          shippingFeeMu: 0,
        },
      ],
      requestedPercentBps: 5000,
      drawIndex: 2,
    });
    expect(draw2.lineItems.some((l) => /adjustment|rounding/i.test(l.description))).toBe(false);
    expect(draw1.grandTotalMu + draw2.grandTotalMu).toBe(451);

    // V04-02: route rejects ¥10 @ 1% (rounds to 0) and percent=0.004 with HTTP 400
    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'v04-route@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const [jpyQuote] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'QUO-JPY-10',
        publicToken: 'tok_jpy_10_progress_draw',
        status: 'Sent',
        issueDate: '2026-12-10',
        currencyCode: 'JPY',
        currencySymbol: '¥',
        subtotalMu: 10,
        taxableSubtotalMu: 10,
        taxTotalMu: 0,
        grandTotalMu: 10,
        balanceDueMu: 10,
        clientSnapshot: { name: 'Tokyo Co', email: 'tokyo@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
        },
      })
      .returning();

    const tinyPctRes = await PROGRESS_DRAW_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${jpyQuote.id}/progress-draw`, 'POST', {
        percent: 0.004,
      }),
      { params: Promise.resolve({ id: jpyQuote.id }) }
    );
    expect(tinyPctRes.status).toBe(400);

    const zeroRoundRes = await PROGRESS_DRAW_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${jpyQuote.id}/progress-draw`, 'POST', {
        percent: 1,
      }),
      { params: Promise.resolve({ id: jpyQuote.id }) }
    );
    expect(zeroRoundRes.status).toBe(400);
    const zeroRoundJson = (await zeroRoundRes.json()) as { error?: string };
    expect(zeroRoundJson.error).toBe('validation_error');

    // V04-03 & V04-04: ProgressDrawModal scroll classes + final remainingTotalMu estimation
    const modalHtml = renderToStaticMarkup(
      React.createElement(ProgressDrawModal, {
        open: true,
        onClose: () => {},
        sourceQuote: sampleInvoice(),
        onCreated: () => {},
      })
    );
    expect(modalHtml).toContain('max-h-[90vh]');
    expect(modalHtml).toContain('overflow-y-auto');

    const modalSrc = readRepoFile('components/ProgressDrawModal.tsx');
    expect(modalSrc).toMatch(/requestedBps\s*===\s*summary\.remainingPercentBps[\s\S]*?\?\s*summary\.remainingTotalMu/);
  });

  it('V06 HIGH-1, HIGH-2, MEDIUM-1 & UI: prevents Free-plan starvation/deadlock, skips Paid/Sent retry without overwrite, prevents reminder starvation, and fixes modal/error UI', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const now = new Date('2026-12-15T10:00:00.000Z');
    const todayIso = '2026-12-15';

    // HIGH-1: Seed > MAX_AR_RECURRING_PER_RUN (55) Free-plan active due schedules + 1 Pro-plan due schedule
    const freeOrgIds: string[] = [];
    for (let i = 0; i < MAX_AR_RECURRING_PER_RUN + 5; i += 1) {
      const freeWs = await seedWorkspace(db, {
        email: `free-rec-${i}@test.local`,
        plan: 'free',
      });
      freeOrgIds.push(freeWs.organization.id);
      const [srcInv] = await db
        .insert(schema.invoices)
        .values({
          organizationId: freeWs.organization.id,
          createdByUserId: freeWs.user.id,
          invoiceNumber: `INV-FREE-REC-${i}`,
          publicToken: `tok_free_rec_${i}_123456`,
          status: 'Sent',
          issueDate: '2026-11-01',
          dueDate: '2026-11-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Free Client', email: 'c@free.test', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
        })
        .returning();
      await db.insert(schema.recurringSchedules).values({
        organizationId: freeWs.organization.id,
        sourceInvoiceId: srcInv.id,
        frequency: 'monthly',
        nextRunDate: '2026-11-01',
        anchorDay: 1,
        autoSend: false,
        active: true,
      });
    }

    const proWs = await seedWorkspace(db, { email: 'pro-rec-starve@test.local', plan: 'pro' });
    await db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, proWs.organization.id));

    const [proSrcInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: proWs.organization.id,
        createdByUserId: proWs.user.id,
        invoiceNumber: 'INV-PRO-REC-1',
        publicToken: 'tok_pro_rec_1_123456',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Pro Client', email: 'proclient@test.local', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      })
      .returning();

    const [proSched] = await db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: proWs.organization.id,
        sourceInvoiceId: proSrcInv.id,
        frequency: 'monthly',
        nextRunDate: todayIso,
        anchorDay: 15,
        autoSend: false,
        active: true,
      })
      .returning();

    const remSpy = vi
      .spyOn(remindersEmailMod, 'sendReminderEmail')
      .mockResolvedValue({ id: 'rem_ok_1', delivered: true });
    const recSpy = vi
      .spyOn(remindersEmailMod, 'sendRecurringInvoiceNoticeEmail')
      .mockResolvedValue({ id: 'rec_ok_1', delivered: true });

    // MEDIUM-1: Seed MAX_AR_REMINDERS_PER_RUN (100) overdue Free-plan invoices (older dueDate) + 1 Pro-plan +1d invoice
    const freeRemWs = await seedWorkspace(db, { email: 'free-rem-pool@test.local', plan: 'free' });
    await db.insert(schema.invoices).values(
      Array.from({ length: MAX_AR_REMINDERS_PER_RUN }, (_, i) => ({
        organizationId: freeRemWs.organization.id,
        createdByUserId: freeRemWs.user.id,
        invoiceNumber: `INV-FREE-REM-${i}`,
        publicToken: `tok_free_rem_${i}_123456`,
        status: 'Overdue' as const,
        issueDate: '2026-11-01',
        dueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Free Rem', email: `f${i}@test.local`, address: '' },
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
        reminderEnabled: true,
      }))
    );

    const [proDueInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: proWs.organization.id,
        createdByUserId: proWs.user.id,
        invoiceNumber: 'INV-PRO-REM-1',
        publicToken: 'tok_pro_rem_1_123456',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: '2026-12-14', // +1d on 2026-12-15
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Pro Rem Client', email: 'remclient@test.local', address: '' },
        grandTotalMu: 30_000,
        balanceDueMu: 30_000,
        reminderEnabled: true,
      })
      .returning();

    // HIGH-2: Seed a failed recurring notification pointing to an invoice already marked Paid (sentAt = null)
    const [alreadyPaidInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: proWs.organization.id,
        createdByUserId: proWs.user.id,
        invoiceNumber: 'INV-ALREADY-PAID',
        publicToken: 'tok_already_paid_123456',
        status: 'Paid',
        issueDate: '2026-12-01',
        dueDate: '2026-12-30',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Paid Client', email: 'paid@test.local', address: '' },
        grandTotalMu: 20_000,
        amountPaidMu: 20_000,
        balanceDueMu: 0,
        sentAt: null,
      })
      .returning();

    const [failedNotif] = await db
      .insert(schema.notifications)
      .values({
        organizationId: proWs.organization.id,
        invoiceId: alreadyPaidInv.id,
        channel: 'email',
        eventType: 'recurring.invoice_generated',
        recipient: 'paid@test.local',
        status: 'failed',
        dedupeKey: `rec:${proSched.id}:2026-11-15`,
        attempts: 1,
        lastError: 'daily_email_limit_reached',
        scheduledFor: now,
      })
      .returning();

    const run1 = await runArAutomation(now);

    // Pro recurring schedule generated despite 55 Free schedules
    expect(run1.recurring.generated).toBe(1);
    const [proSchedAfter] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, proSched.id));
    expect(proSchedAfter.runCount).toBe(1);

    // Pro reminder sent despite 100 older Free-plan overdue invoices
    expect(remSpy).toHaveBeenCalledTimes(1);
    expect(remSpy.mock.calls[0]?.[0]?.invoiceNumber).toBe(proDueInv.invoiceNumber);

    // HIGH-2: Paid invoice was NOT sent nor overwritten back to 'Sent'
    expect(recSpy).not.toHaveBeenCalled();
    const [paidInvAfter] = await db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, alreadyPaidInv.id));
    expect(paidInvAfter.status).toBe('Paid');
    expect(paidInvAfter.sentAt).toBeNull();
    const [notifAfter] = await db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.id, failedNotif.id));
    expect(notifAfter.status).toBe('suppressed');
    expect(notifAfter.lastError).toBe('already_sent_or_paid');

    // HIGH-1 re-upgrade: upgrade first Free org to Pro & verify its schedule runs without deadlock
    const upgradedOrgId = freeOrgIds[0];
    await db
      .update(schema.organization)
      .set({ plan: 'pro', subscriptionStatus: 'active' })
      .where(eq(schema.organization.id, upgradedOrgId));

    const run2 = await runArAutomation(new Date('2026-12-15T10:05:00.000Z'));
    expect(run2.recurring.generated).toBe(1);
    const [upgradedSchedAfter] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.organizationId, upgradedOrgId));
    expect(upgradedSchedAfter.runCount).toBe(1);
    expect(upgradedSchedAfter.lastRunStatus).toBe('ok');

    // UI checks: RecurringScheduleModal + ArDashboardPanel
    const recModalHtml = renderToStaticMarkup(
      React.createElement(RecurringScheduleModal, {
        open: true,
        invoice: sampleInvoice({
          id: '550e8400-e29b-41d4-a716-446655440099',
          invoiceNumber: 'INV-100',
          documentType: 'invoice',
        }),
        planInfo: PRO_PLAN_INFO,
        onClose: () => {},
        onCreated: () => {},
      })
    );
    expect(recModalHtml).toContain('max-h-[90vh]');
    expect(recModalHtml).toContain('overflow-y-auto');

    const recModalSrc = readRepoFile('components/RecurringScheduleModal.tsx');
    expect(recModalSrc).toContain('nextRunDateDirty');
    expect(recModalSrc).toMatch(/if\s*\(!nextRunDateDirty\)\s*\{\s*setNextRunDate\(computeDefaultNextRunDate\(nextFreq\)\);\s*\}/);

    const arPanelSrc = readRepoFile('components/ArDashboardPanel.tsx');
    expect(arPanelSrc).toContain('aria-label={`Last run failed: ${item.lastRunError ||');
    expect(arPanelSrc).toContain('{item.lastRunError}');
  });

  it('V09: autopilotJobs syncs inboundDrafts.reviewStatus from auto_queued to cancelled on skip/dead_letter and cancel/route distinguishes reasons', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const ws = await seedWorkspace(db, { email: 'v09-autopilot@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const makeDraftAndInv = async (suffix: string, status: 'Draft' | 'Sent' = 'Draft') => {
      const [inv] = await db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: `INV-V09-${suffix}`,
          publicToken: `tok_v09_${suffix}_123456`,
          status,
          issueDate: '2026-12-10',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'V09 Client', email: 'v09@client.test', address: '' },
          grandTotalMu: 10_000,
          balanceDueMu: 10_000,
        })
        .returning();

      const [draft] = await db
        .insert(schema.inboundDrafts)
        .values({
          organizationId: ws.organization.id,
          fromAddress: 'v09@client.test',
          subject: `Request ${suffix}`,
          rawSanitizedText: 'Please send invoice',
          reviewStatus: 'auto_queued',
          createdInvoiceId: inv.id,
        })
        .returning();

      return { inv, draft };
    };

    // 1. Skip because invoice is already Sent -> inboundDraft becomes 'cancelled'
    const sentCase = await makeDraftAndInv('SKIP', 'Sent');
    const { job: skipJob } = await enqueueAutopilotJob(db, {
      organizationId: ws.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'qa_v09_skip_job_1',
      payloadJson: { invoiceId: sentCase.inv.id, draftId: sentCase.draft.id },
      delaySeconds: 600,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const skipRes = await executeAutopilotJob(db, skipJob, new Date('2026-12-10T10:15:00.000Z'));
    expect(skipRes.status).toBe('skipped');
    const [skipDraftAfter] = await db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.id, sentCase.draft.id));
    expect(skipDraftAfter.reviewStatus).toBe('cancelled');

    // 2. Dead letter on final attempt -> inboundDraft becomes 'cancelled'
    const dlCase = await makeDraftAndInv('DL', 'Draft');
    const { job: dlJob } = await enqueueAutopilotJob(db, {
      organizationId: ws.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'qa_v09_dl_job_1',
      payloadJson: { invoiceId: dlCase.inv.id, draftId: dlCase.draft.id },
      delaySeconds: 600,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    // Force email sending paused so execution throws & attempts === maxAttempts triggers dead_letter
    await db
      .update(schema.organization)
      .set({ emailSendingPaused: true })
      .where(eq(schema.organization.id, ws.organization.id));
    const [claimedDl] = await db
      .update(schema.autopilotJobs)
      .set({ status: 'running', attempts: dlJob.maxAttempts })
      .where(eq(schema.autopilotJobs.id, dlJob.id))
      .returning();

    const dlRes = await executeAutopilotJob(db, claimedDl, new Date('2026-12-10T10:20:00.000Z'));
    expect(dlRes.status).toBe('dead_letter');
    const [dlDraftAfter] = await db
      .select()
      .from(schema.inboundDrafts)
      .where(eq(schema.inboundDrafts.id, dlCase.draft.id));
    expect(dlDraftAfter.reviewStatus).toBe('cancelled');

    // 3. cancel/route distinguishes completed ('already_sent'), running ('in_progress'), dead_letter, cancelled
    const statuses: Array<{
      dbStatus: 'completed' | 'running' | 'dead_letter' | 'cancelled';
      expectedHttp: number;
      expectedReason: string;
      expectedAlreadyExecuted: boolean;
    }> = [
      { dbStatus: 'completed', expectedHttp: 409, expectedReason: 'already_sent', expectedAlreadyExecuted: true },
      { dbStatus: 'running', expectedHttp: 409, expectedReason: 'in_progress', expectedAlreadyExecuted: false },
      { dbStatus: 'dead_letter', expectedHttp: 409, expectedReason: 'dead_letter', expectedAlreadyExecuted: false },
      { dbStatus: 'cancelled', expectedHttp: 200, expectedReason: 'cancelled', expectedAlreadyExecuted: false },
    ];

    for (const item of statuses) {
      const [job] = await db
        .insert(schema.autopilotJobs)
        .values({
          organizationId: ws.organization.id,
          jobType: 'delayed_invoice_send',
          status: item.dbStatus,
          idempotencyKey: `qa_v09_cancel_${item.dbStatus}`,
          payloadJson: { invoiceId: dlCase.inv.id },
          scheduledFor: new Date('2026-12-10T10:00:00.000Z'),
        })
        .returning();

      const res = await CANCEL_JOB_POST(
        jsonReq(`http://localhost:3000/api/v1/autopilot/jobs/${job.id}/cancel`, 'POST'),
        { params: Promise.resolve({ id: job.id }) }
      );
      expect(res.status).toBe(item.expectedHttp);
      const body = (await res.json()) as {
        reason: string;
        alreadyExecuted: boolean;
        status: string;
      };
      expect(body.reason).toBe(item.expectedReason);
      expect(body.alreadyExecuted).toBe(item.expectedAlreadyExecuted);
      expect(body.status).toBe(item.dbStatus);
    }
  });

  it('BUG-V10-01 & BUG-V10-02: voiding rebilled invoice releases expenses.rebilledInvoiceId for re-rebilling, GET /api/v1/expenses filters by currency, and ExpensesClient handles currency steps & modal scroll', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const ws = await seedWorkspace(db, {
      email: 'v10-expenses@test.local',
      plan: 'pro',
      defaultCurrency: 'USD',
    });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const [client] = await db
      .insert(schema.clients)
      .values({
        organizationId: ws.organization.id,
        name: 'Expense Client',
        email: 'exp@client.test',
      })
      .returning();

    const [billableExp] = await db
      .insert(schema.expenses)
      .values({
        organizationId: ws.organization.id,
        clientId: client.id,
        expenseDate: '2026-12-05',
        vendor: 'Cloud Host',
        category: 'Software & Subscriptions',
        description: 'Dedicated node',
        currencyCode: 'USD',
        amountMu: 25_000,
        taxMu: 0,
        isBillable: true,
      })
      .returning();

    // Seed additional currencies for GET ?currency= filtering
    await db.insert(schema.expenses).values([
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-12-06',
        vendor: 'Maple Cafe',
        category: 'Meals',
        description: 'Client coffee',
        currencyCode: 'CAD',
        amountMu: 1_500,
        taxMu: 0,
        isBillable: false,
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-12-07',
        vendor: 'Kuwait Courier',
        category: 'Shipping',
        description: 'Express parcel',
        currencyCode: 'KWD',
        amountMu: 1_250,
        taxMu: 0,
        isBillable: false,
      },
      {
        organizationId: ws.organization.id,
        expenseDate: '2026-12-08',
        vendor: 'Tokyo Rail',
        category: 'Travel',
        description: 'Shinkansen',
        currencyCode: 'JPY',
        amountMu: 14_000,
        taxMu: 0,
        isBillable: false,
      },
    ]);

    // 1. Rebill -> void -> re-rebill succeeds
    const rebill1Res = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
        expenseIds: [billableExp.id],
      })
    );
    expect(rebill1Res.status).toBe(201);
    const rebill1Json = (await rebill1Res.json()) as { invoiceId: string };

    const [linkedExp] = await db
      .select()
      .from(schema.expenses)
      .where(eq(schema.expenses.id, billableExp.id));
    expect(linkedExp.rebilledInvoiceId).toBe(rebill1Json.invoiceId);

    const voidRes = await VOID_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${rebill1Json.invoiceId}/void`, 'POST', {
        reason: 'Created in error',
      }),
      { params: Promise.resolve({ id: rebill1Json.invoiceId }) }
    );
    expect(voidRes.status).toBe(200);

    const [releasedExp] = await db
      .select()
      .from(schema.expenses)
      .where(eq(schema.expenses.id, billableExp.id));
    expect(releasedExp.rebilledInvoiceId).toBeNull();

    const rebill2Res = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
        expenseIds: [billableExp.id],
      })
    );
    expect(rebill2Res.status).toBe(201);

    // 2. GET /api/v1/expenses?currency=CAD
    const cadRes = await EXPENSES_GET(
      new Request('http://localhost:3000/api/v1/expenses?taxYear=2026&currency=CAD')
    );
    expect(cadRes.status).toBe(200);
    const cadJson = (await cadRes.json()) as {
      defaultCurrency: string;
      availableCurrencies: string[];
      expenses: Array<{ currencyCode: string; vendor: string }>;
    };
    expect(cadJson.defaultCurrency).toBe('USD');
    expect(cadJson.availableCurrencies).toEqual(['CAD', 'JPY', 'KWD', 'USD']);
    expect(cadJson.expenses).toHaveLength(1);
    expect(cadJson.expenses[0]?.currencyCode).toBe('CAD');

    // 3. ExpensesClient multi-currency breakdown, dynamic step, modal scroll
    const expClientSrc = readRepoFile('components/ExpensesClient.tsx');
    expect(expClientSrc).toContain('secondarySummaries');
    expect(expClientSrc).toContain("formMinorDigits === 0 ? '1' : formMinorDigits === 3 ? '0.001' : '0.01'");
    expect(expClientSrc).toContain('max-h-[90dvh]');
    expect(expClientSrc).toContain('overflow-y-auto');
  });

  it('V11: TimeTrackerClient uses currency-aware step for KWD/JPY and min-w-0 flex-wrap on Ready to Invoice', () => {
    const src = readRepoFile('components/TimeTrackerClient.tsx');
    expect(src).toContain('const rateMinorDigits = currencyMinorDigits(formCurrency);');
    expect(src).toContain("const rateStep = rateMinorDigits === 0 ? '1' : rateMinorDigits === 3 ? '0.001' : '0.01';");
    expect(src).toContain('step={rateStep}');
    expect(src).toContain('flex flex-wrap items-center justify-between gap-3');
    expect(src).toContain('className="min-w-0 flex-1"');
  });

  it('V14-01..03: BusinessSettings renders Verify Reply-To Email, schemas & verify-email reject multi-address/control-char emails with 400, and InvoiceBuilder validates clientEmail', async () => {
    // V14-01: BusinessSettings renders Verify Reply-To Email button when unverified & editable
    const settingsHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(BusinessSettings, {
          profile: {
            ...DEFAULT_BUSINESS_PROFILE,
            name: 'QA Studio',
            email: 'billing@qastudio.test',
            emailVerified: false,
          },
          mode: 'cloud',
          planInfo: PRO_PLAN_INFO,
          onSaveProfile: async () => {},
          onClearProfile: async () => {},
        })
      )
    );
    expect(settingsHtml).toContain('Verify Reply-To Email');

    // V14-02: Schema rejections
    const badEmails = [
      'a@b.com,c@d.com',
      'a@b.com;c@d.com',
      'Name <a@b.com>',
      'a@b.com\r\nBcc:evil@x.com',
    ];
    for (const bad of badEmails) {
      expect(ProfileUpdateSchema.safeParse({ name: 'Biz', email: bad }).success).toBe(false);
      expect(ClientWriteSchema.safeParse({ name: 'Cli', email: bad }).success).toBe(false);
      expect(
        EstimateApproveSchema.safeParse({ approverName: 'Signer', signerEmail: bad }).success
      ).toBe(false);
      expect(
        InvoiceWriteSchema.safeParse({
          invoiceNumber: 'INV-1',
          date: '2026-12-10',
          dueDate: '2026-12-25',
          paymentTerms: 'Net 15',
          status: 'Draft',
          clientName: 'Client',
          clientEmail: bad,
          lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 10, discount: 0, taxable: true }],
        }).success
      ).toBe(false);
    }

    // verify-email route returns 400 (never 500) on legacy multi-address / control-char profile.email
    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'v14-verify@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    await dbHandle.db
      .update(schema.businessProfiles)
      .set({ email: 'a@b.com, c@d.com', emailVerified: false })
      .where(
        and(
          eq(schema.businessProfiles.organizationId, ws.organization.id),
          eq(schema.businessProfiles.isDefault, true)
        )
      );

    const badVerifyRes = await VERIFY_EMAIL_POST(
      jsonReq('http://localhost:3000/api/v1/profile/verify-email', 'POST')
    );
    expect(badVerifyRes.status).toBe(400);
    const badVerifyJson = (await badVerifyRes.json()) as { error?: string };
    expect(badVerifyJson.error).toBe('validation_error');

    // V14-03: InvoiceBuilder validateInvoice checks clientEmail
    const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
    expect(builderSrc).toContain('Client email must be a single valid email address.');
    expect(builderSrc).toMatch(/validateInvoice[\s\S]*?invoice\.clientEmail/);
  });

  it('V15-01 & V19-1..4: covers MigrationWizard step reset, SavedInvoices returnFocusElRef, MarketingHeader Escape, UpgradeModal/PricingPageClient aria-pressed, and ConsentBanner focus/deps', () => {
    // V15-01: MigrationWizard resets step on close/dismiss
    const wizardSrc = readRepoFile('components/MigrationWizard.tsx');
    expect(wizardSrc).toMatch(/handleDismiss[\s\S]*?if\s*\(step\s*===\s*'error'\)\s*\{\s*setStep\('confirm'\);/);
    expect(wizardSrc).toMatch(/if\s*\(!dialogVisible\s*&&\s*step\s*===\s*'error'\)\s*\{\s*setStep\('confirm'\);/);

    // V19-1: SavedInvoices stores returnFocusElRef on row menu actions
    const savedSrc = readRepoFile('components/SavedInvoices.tsx');
    expect(savedSrc).toContain('returnFocusElRef.current =');
    expect(savedSrc).toContain('menuTriggerRefs.current.get(inv.id) ?? null');

    // V19-2: MarketingHeader closes mobile menu on Escape and restores focus
    const headerHtml = renderToStaticMarkup(
      React.createElement(MarketingHeader, { active: 'pricing' })
    );
    expect(headerHtml).toContain('Open menu');
    const headerSrc = readRepoFile('components/MarketingHeader.tsx');
    expect(headerSrc).toMatch(/if\s*\(e\.key\s*===\s*'Escape'\)\s*\{[\s\S]*?setMobileMenuOpen\(false\);[\s\S]*?mobileToggleRef\.current\?\.focus/);

    // V19-3: UpgradeModal SSR & PricingPageClient aria-pressed on billing interval buttons
    const upgradeHtml = renderToStaticMarkup(
      React.createElement(UpgradeModal, {
        open: true,
        mode: 'cloud',
        onClose: () => {},
      })
    );
    expect(upgradeHtml).toContain('aria-pressed="false"');
    expect(upgradeHtml).toContain('aria-pressed="true"');

    const pricingSrc = readRepoFile('components/PricingPageClient.tsx');
    expect(pricingSrc).toContain("aria-pressed={interval === 'month'}");
    expect(pricingSrc).toContain("aria-pressed={interval === 'year'}");

    // V19-4: ConsentBanner uses [open] dependency array and focus restoration refs
    const consentSrc = readRepoFile('components/ConsentBanner.tsx');
    expect(consentSrc).toContain('reopenOpenerRef');
    expect(consentSrc).toContain('declineBtnRef');
    expect(consentSrc).toMatch(/window\.addEventListener\('keydown',\s*onKeyDown\);[\s\S]*?\},\s*\[open\]\);/);
  });
});
