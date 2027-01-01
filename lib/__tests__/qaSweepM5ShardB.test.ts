import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as CLIENT_ACTION_POST } from '../../app/api/i/[token]/client-action/route';
import { POST as APPROVE_DRAFT_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { POST as REBILL_POST } from '../../app/api/v1/expenses/rebill/route';
import { PATCH as RECURRING_PATCH } from '../../app/api/v1/recurring/[id]/route';
import { PATCH as APPROVAL_POLICY_PATCH } from '../../app/api/v1/team/approval-policy/route';
import { ClientHubQuestionDrawer } from '../../components/ClientHubQuestionDrawer';
import { InboxForwardingWizard } from '../../components/InboxForwardingWizard';
import { RecurringScheduleModal } from '../../components/RecurringScheduleModal';
import { isReminderSnoozed, runArAutomation } from '../server/arAutomation';
import { enqueueAutopilotJob, executeAutopilotJob } from '../server/autopilotJobs';
import * as schema from '../server/db/schema';
import { loadPublicInvoiceByToken } from '../server/delivery';
import { mergeDualApprovalMetadata, requiresDualApproval } from '../server/dualApproval';
import { setResendClientForTests } from '../server/email';
import * as expensesMod from '../server/expenses';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as remindersEmailMod from '../server/remindersEmail';
import * as sessionMod from '../server/session';
import * as webhooksMod from '../server/webhooks';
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

describe('QA Sweep M5 Shard B Regressions (V06-V10, D-V18, D-V19)', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_API_KEY = 're_test_shard_b_key';
    delete process.env.DISABLE_AR_CRON;
    delete process.env.AUTOPILOT_GLOBAL_KILL;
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

  it('B-V06-1: PATCH /api/v1/recurring/[id] updates anchorDay on nextRunDate change and preserves failure fields on pause/resume', async () => {
    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'rec-patch@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const [srcInv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-REC-PATCH-1',
        publicToken: 'tok_rec_patch_123456',
        status: 'Sent',
        issueDate: '2026-01-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Acme', email: 'acme@test.local', address: '' },
        grandTotalMu: 50_000,
        balanceDueMu: 50_000,
      })
      .returning();

    const [sched] = await dbHandle.db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: ws.organization.id,
        sourceInvoiceId: srcInv.id,
        frequency: 'monthly',
        nextRunDate: '2026-01-15',
        anchorDay: 15,
        autoSend: false,
        active: true,
        lastRunStatus: 'failed',
        lastRunError: 'Resend timeout',
      })
      .returning();

    // Pause first: must return anchorDay, lastRunStatus, lastRunError
    const pauseRes = await RECURRING_PATCH(
      jsonReq(`http://localhost:3000/api/v1/recurring/${sched.id}`, 'PATCH', { active: false }),
      { params: Promise.resolve({ id: sched.id }) }
    );
    expect(pauseRes.status).toBe(200);
    const pauseJson = (await pauseRes.json()) as {
      schedule: {
        active: boolean;
        anchorDay: number;
        lastRunStatus: string | null;
        lastRunError: string | null;
      };
    };
    expect(pauseJson.schedule.active).toBe(false);
    expect(pauseJson.schedule.anchorDay).toBe(15);
    expect(pauseJson.schedule.lastRunStatus).toBe('failed');
    expect(pauseJson.schedule.lastRunError).toBe('Resend timeout');

    // Change nextRunDate to month-end (2026-01-31) and resume -> anchorDay updates to 31
    const moveRes = await RECURRING_PATCH(
      jsonReq(`http://localhost:3000/api/v1/recurring/${sched.id}`, 'PATCH', {
        nextRunDate: '2026-01-31',
        active: true,
      }),
      { params: Promise.resolve({ id: sched.id }) }
    );
    expect(moveRes.status).toBe(200);
    const moveJson = (await moveRes.json()) as {
      schedule: { nextRunDate: string; anchorDay: number; lastRunStatus: string | null };
    };
    expect(moveJson.schedule.nextRunDate).toBe('2026-01-31');
    expect(moveJson.schedule.anchorDay).toBe(31);
    expect(moveJson.schedule.lastRunStatus).toBe('failed');

    // Run AR automation on 2026-01-31 -> advances to 2026-02-28 (not 2026-02-15!)
    await runArAutomation(new Date('2026-01-31T12:00:00.000Z'));
    const [afterJan] = await dbHandle.db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, sched.id));
    expect(afterJan.nextRunDate).toBe('2026-02-28');
    expect(afterJan.anchorDay).toBe(31);

    // Run AR automation on 2026-02-28 -> restores anchorDay 31 on 2026-03-31
    await runArAutomation(new Date('2026-02-28T12:00:00.000Z'));
    const [afterFeb] = await dbHandle.db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, sched.id));
    expect(afterFeb.nextRunDate).toBe('2026-03-31');
  });

  it('B-V06-2: runArAutomation finally lease cleanup matches receivedAt so an expired Run 1 cannot delete Run 2 reclaimed lease', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const t1 = new Date('2026-12-10T10:00:00.000Z');
    const t2 = new Date('2026-12-10T10:02:00.000Z'); // +120s (>90s stale lease)

    // Spy on claimWebhookEvent for Run 1 to claim at t1, then simulate Run 2 reclaiming at t2 before Run 1 finishes
    const origClaim = webhooksMod.claimWebhookEvent;
    let leaseRowId = '';
    vi.spyOn(webhooksMod, 'claimWebhookEvent').mockImplementation(async (input, executor) => {
      const claimed = await origClaim(input, executor);
      if (claimed.claimed && input.providerEventId === 'ar_automation_lease') {
        leaseRowId = claimed.event.id;
        // Simulate Run 2 reclaiming the expired lease on the same row with bumped receivedAt = t2
        await db
          .update(schema.webhookEvents)
          .set({ receivedAt: t2, attempts: 2 })
          .where(eq(schema.webhookEvents.id, leaseRowId));
      }
      return claimed;
    });

    await runArAutomation(t1);

    // Run 2's reclaimed lease row (receivedAt = t2) MUST still exist because Run 1's finally checked receivedAt = t1!
    const [survivingLease] = await db
      .select()
      .from(schema.webhookEvents)
      .where(
        and(
          eq(schema.webhookEvents.id, leaseRowId),
          eq(schema.webhookEvents.status, 'received')
        )
      );
    expect(survivingLease).toBeDefined();
    expect(survivingLease.receivedAt.toISOString()).toBe(t2.toISOString());
  });

  it('B-V06-3: records failed status on recurring autoSend missing email / daily cap, retries cap next day, and blocks reminders on unapproved Dual Approval invoices', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const ws = await seedWorkspace(db, { email: 'rec-fail@test.local', plan: 'business' });
    await db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    // 1. Missing client email with autoSend: true -> lastRunStatus = 'failed'
    const [noEmailSrc] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-NO-EMAIL',
        publicToken: 'tok_no_email_123456',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'No Email Co', email: '', address: '' },
        grandTotalMu: 15_000,
        balanceDueMu: 15_000,
      })
      .returning();

    const [noEmailSched] = await db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: ws.organization.id,
        sourceInvoiceId: noEmailSrc.id,
        frequency: 'monthly',
        nextRunDate: '2026-12-10',
        anchorDay: 10,
        autoSend: true,
        active: true,
      })
      .returning();

    const resMissing = await runArAutomation(new Date('2026-12-10T10:00:00.000Z'));
    expect(resMissing.recurring.generated).toBe(1);
    expect(resMissing.recurring.sent).toBe(0);
    expect(resMissing.recurring.failed).toBe(1);

    const [noEmailAfter] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, noEmailSched.id));
    expect(noEmailAfter.lastRunStatus).toBe('failed');
    expect(noEmailAfter.lastRunError).toContain('email');
    await db
      .update(schema.recurringSchedules)
      .set({ active: false })
      .where(eq(schema.recurringSchedules.id, noEmailSched.id));

    // 2. Daily email limit reached on autoSend: true -> lastRunStatus = 'failed', retries next day and flips ok + Sent
    const day1 = new Date('2026-12-11T10:00:00.000Z');
    await db.insert(schema.invoiceDeliveries).values(
      Array.from({ length: 20 }, (_, i) => ({
        organizationId: ws.organization.id,
        invoiceId: noEmailSrc.id,
        channel: 'email' as const,
        recipient: `d${i}@test.local`,
        status: 'sent' as const,
        createdAt: day1,
        updatedAt: day1,
      }))
    );

    const [capSrc] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-CAP-REC',
        publicToken: 'tok_cap_rec_123456',
        status: 'Sent',
        issueDate: '2026-12-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Cap Co', email: 'cap@test.local', address: '' },
        grandTotalMu: 25_000,
        balanceDueMu: 25_000,
      })
      .returning();

    const [capSched] = await db
      .insert(schema.recurringSchedules)
      .values({
        organizationId: ws.organization.id,
        sourceInvoiceId: capSrc.id,
        frequency: 'monthly',
        nextRunDate: '2026-12-11',
        anchorDay: 11,
        autoSend: true,
        active: true,
      })
      .returning();

    const capRun1 = await runArAutomation(day1);
    expect(capRun1.recurring.generated).toBe(1);
    expect(capRun1.recurring.sent).toBe(0);
    expect(capRun1.recurring.failed).toBe(1);

    const [capSchedAfter1] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, capSched.id));
    expect(capSchedAfter1.lastRunStatus).toBe('failed');
    expect(capSchedAfter1.lastRunError).toContain('Daily email sending limit');

    // Day 2: cap resets -> retry sends invoice and resets schedule status to 'ok'
    const recSpy = vi
      .spyOn(remindersEmailMod, 'sendRecurringInvoiceNoticeEmail')
      .mockResolvedValue({ id: 'rec_retry_ok_1', delivered: true });
    const day2 = new Date('2026-12-12T10:00:00.000Z');
    const capRun2 = await runArAutomation(day2);
    expect(capRun2.recurring.sent).toBe(1);
    expect(recSpy).toHaveBeenCalledTimes(1);

    const [capSchedAfter2] = await db
      .select()
      .from(schema.recurringSchedules)
      .where(eq(schema.recurringSchedules.id, capSched.id));
    expect(capSchedAfter2.lastRunStatus).toBe('ok');
    expect(capSchedAfter2.lastRunError).toBeNull();
    await db
      .update(schema.recurringSchedules)
      .set({ active: false })
      .where(eq(schema.recurringSchedules.id, capSched.id));

    // 3. Part A Dual Approval safety check: unapproved high-value Sent invoice must NOT get reminder emails
    const daMeta = mergeDualApprovalMetadata(ws.organization.metadata, {
      enabled: true,
      thresholdMu: 100_000, // $1,000
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    await db
      .update(schema.organization)
      .set({ metadata: daMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [approverUser] = await db
      .insert(schema.user)
      .values({ id: 'usr_da_rem_approver', name: 'Approver', email: 'approver@rec-fail.test' })
      .returning();

    const [unapprovedInv, approvedInv] = await db
      .insert(schema.invoices)
      .values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-DA-REM-UNAPPROVED',
          publicToken: 'tok_da_rem_unapp_12',
          status: 'Sent',
          sentAt: new Date('2026-12-01T10:00:00.000Z'),
          issueDate: '2026-12-01',
          dueDate: '2026-12-13',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Unapp Client', email: 'unapp@test.local', address: '' },
          subtotalMu: 200_000,
          taxableSubtotalMu: 0,
          grandTotalMu: 200_000,
          balanceDueMu: 200_000,
          reminderEnabled: true,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'INV-DA-REM-APPROVED',
          publicToken: 'tok_da_rem_app_1234',
          status: 'Sent',
          sentAt: new Date('2026-12-01T10:00:00.000Z'),
          issueDate: '2026-12-01',
          dueDate: '2026-12-13',
          currencyCode: 'USD',
          clientSnapshot: { name: 'App Client', email: 'app@test.local', address: '' },
          subtotalMu: 200_000,
          taxableSubtotalMu: 0,
          grandTotalMu: 200_000,
          balanceDueMu: 200_000,
          reminderEnabled: true,
        },
      ])
      .returning();

    await db.insert(schema.invoiceLineItems).values([
      {
        organizationId: ws.organization.id,
        invoiceId: unapprovedInv.id,
        position: 0,
        description: 'Big work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 200_000,
        discountMu: 0,
        taxable: false,
      },
      {
        organizationId: ws.organization.id,
        invoiceId: approvedInv.id,
        position: 0,
        description: 'Big work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 200_000,
        discountMu: 0,
        taxable: false,
      },
    ]);

    const { computeInvoiceApprovalFingerprint } = await import('../server/approvals');
    const fp = computeInvoiceApprovalFingerprint(approvedInv, [
      {
        position: 0,
        description: 'Big work',
        quantityMilli: 1000,
        unitType: 'flat',
        unitPriceMu: 200_000,
        discountMu: 0,
        taxable: false,
      },
    ]);
    await db.insert(schema.auditLogs).values({
      organizationId: ws.organization.id,
      actorUserId: approverUser.id,
      actorType: 'user',
      actorRole: 'approver',
      action: 'invoice.approved',
      entityType: 'invoice',
      entityId: approvedInv.id,
      diffJson: {
        approvalFingerprint: fp,
        grandTotalMu: approvedInv.grandTotalMu,
        approvedByName: 'Approver',
      },
    });

    const remSpy = vi
      .spyOn(remindersEmailMod, 'sendReminderEmail')
      .mockResolvedValue({ id: 'rem_ok_1', delivered: true });

    // 2026-12-14 is +1d after dueDate 2026-12-13
    const remRun = await runArAutomation(new Date('2026-12-14T12:00:00.000Z'));
    expect(remRun.reminders.sent).toBe(1);
    expect(remSpy).toHaveBeenCalledTimes(1);
    expect(remSpy.mock.calls[0][0].to).toBe('app@test.local');
  });

  it('B-V07-1 & B-V07-2: disables legacy Stripe Connect onlinePayEnabled on /i/[token] and suppresses same-day snooze (payDate = todayIso)', async () => {
    expect(isReminderSnoozed('2026-12-31', '2026-12-31')).toBe(true);
    expect(isReminderSnoozed('2026-12-30', '2026-12-31')).toBe(false);

    dbHandle = await createTestDb();
    const ws = await seedWorkspace(dbHandle.db, { email: 'portal-v07@test.local', plan: 'business' });
    await dbHandle.db
      .update(schema.organization)
      .set({
        stripeConnectAccountId: 'acct_legacy_123',
        stripeConnectChargesEnabled: true,
      })
      .where(eq(schema.organization.id, ws.organization.id));

    const todayIso = new Date().toISOString().slice(0, 10);
    const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const [inv] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-PORTAL-V07',
        publicToken: 'tok_portal_v07_123456',
        status: 'Sent',
        sentAt: new Date(),
        issueDate: yesterdayIso,
        dueDate: yesterdayIso, // +1d reminder would fire today unless snoozed
        currencyCode: 'USD',
        clientSnapshot: { name: 'Portal Client', email: 'portal@client.test', address: '' },
        grandTotalMu: 30_000,
        balanceDueMu: 30_000,
        reminderEnabled: true,
      })
      .returning();

    const bundle = await loadPublicInvoiceByToken(inv.publicToken);
    expect(bundle).not.toBeNull();
    expect(bundle?.onlinePayEnabled).toBe(false);

    // Client snoozes with payDate = todayIso
    const snoozeRes = await CLIENT_ACTION_POST(
      new Request(`http://localhost:3000/api/i/${inv.publicToken}/client-action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ action: 'snooze', payDate: todayIso }),
      }),
      { params: Promise.resolve({ token: inv.publicToken }) }
    );
    expect(snoozeRes.status).toBe(200);

    const remSpy = vi.spyOn(remindersEmailMod, 'sendReminderEmail');
    const arRes = await runArAutomation(new Date(`${todayIso}T20:00:00.000Z`));
    expect(arRes.reminders.sent).toBe(0);
    expect(remSpy).not.toHaveBeenCalled();
  });

  it('B-V08-2: enforces Business plan on PATCH /api/v1/team/approval-policy and evaluates JPY/KWD dual approval cleanly', async () => {
    dbHandle = await createTestDb();
    const freeWs = await seedWorkspace(dbHandle.db, { email: 'free-da@test.local', plan: 'free' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(freeWs);
    const freeRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: true,
        thresholdDollars: 100,
      })
    );
    expect(freeRes.status).toBe(403);
    expect(((await freeRes.json()) as { error: string }).error).toBe('plan_required');

    const proWs = await seedWorkspace(dbHandle.db, { email: 'pro-da@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(proWs);
    const proRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: true,
        thresholdDollars: 100,
      })
    );
    expect(proRes.status).toBe(403);
    expect(((await proRes.json()) as { error: string }).error).toBe('plan_required');

    const bizJpyWs = await seedWorkspace(dbHandle.db, {
      email: 'biz-jpy@test.local',
      plan: 'business',
      defaultCurrency: 'JPY',
      defaultCurrencySymbol: '¥',
    });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bizJpyWs);
    const jpyPolicyRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: true,
        thresholdDollars: 50_000, // ¥50,000
        currencyCode: 'JPY',
      })
    );
    expect(jpyPolicyRes.status).toBe(200);
    const jpyJson = (await jpyPolicyRes.json()) as {
      dualApproval: { thresholdMu: number; currencyCode: string };
    };
    expect(jpyJson.dualApproval.thresholdMu).toBe(50_000);
    expect(jpyJson.dualApproval.currencyCode).toBe('JPY');

    const kwdPolicyRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: true,
        thresholdDollars: 1_000, // 1,000.000 KWD
        currencyCode: 'KWD',
      })
    );
    expect(kwdPolicyRes.status).toBe(200);
    const kwdJson = (await kwdPolicyRes.json()) as {
      dualApproval: { thresholdMu: number; currencyCode: string };
    };
    expect(kwdJson.dualApproval.thresholdMu).toBe(1_000_000);
    expect(kwdJson.dualApproval.currencyCode).toBe('KWD');

    // requiresDualApproval handles 0-decimal (JPY) and 3-decimal (KWD) without cross-currency leakage
    expect(
      requiresDualApproval(
        { enabled: true, thresholdMu: 50_000, requireDifferentApprover: true, currencyCode: 'JPY' },
        50_000,
        'invoice',
        'JPY',
        'JPY'
      )
    ).toBe(true);
    expect(
      requiresDualApproval(
        { enabled: true, thresholdMu: 50_000, requireDifferentApprover: true, currencyCode: 'JPY' },
        49_999,
        'invoice',
        'JPY',
        'JPY'
      )
    ).toBe(false);
    expect(
      requiresDualApproval(
        { enabled: true, thresholdMu: 50_000, requireDifferentApprover: true, currencyCode: 'JPY' },
        50_000,
        'invoice',
        'USD',
        'JPY'
      )
    ).toBe(true);
    expect(
      requiresDualApproval(
        { enabled: true, thresholdMu: 1_000_000, requireDifferentApprover: true, currencyCode: 'KWD' },
        1_000_000,
        'invoice',
        'KWD',
        'KWD'
      )
    ).toBe(true);
    expect(
      requiresDualApproval(
        { enabled: true, thresholdMu: 1_000_000, requireDifferentApprover: true, currencyCode: 'KWD' },
        999_999,
        'invoice',
        'KWD',
        'KWD'
      )
    ).toBe(false);
  });

  it('B-V09-1 & D-V18: blocks unverified issuerSnapshot.email Reply-To in executeAutopilotJob and includes Retry-After on 429 daily_send_limit', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const ws = await seedWorkspace(db, { email: 'owner@autopilot-b.test', plan: 'pro' });
    ws.user.emailVerified = true;
    await db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, ws.user.id));

    // Empty businessProfiles.email + unverified profile, but attacker email in issuerSnapshot
    await db
      .update(schema.businessProfiles)
      .set({ email: '', emailVerified: false })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    const sendSpy = vi.fn(async () => ({ data: { id: 'msg_should_not_send' }, error: null, headers: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);

    const [spoofedInv1] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-SPOOF-1',
        publicToken: 'tok_spoof_1_abcdef',
        status: 'Draft',
        issueDate: '2026-12-20',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Client', email: 'client@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: 'unverified-attacker@evil.com',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
        subtotalMu: 10_000,
        taxableSubtotalMu: 0,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    const job1 = await enqueueAutopilotJob(db, {
      organizationId: ws.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'spoof_replyto_empty_profile',
      payloadJson: { invoiceId: spoofedInv1.id, to: 'client@test.local' },
      delaySeconds: 0,
    });
    const res1 = await executeAutopilotJob(db, job1.job);
    expect(res1.status).toBe('skipped');
    expect(sendSpy).not.toHaveBeenCalled();

    // Even when profileRow.email is verified, a different unverified issuerSnapshot.email must still be blocked
    await db
      .update(schema.businessProfiles)
      .set({ email: 'owner@autopilot-b.test', emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));

    const job2 = await enqueueAutopilotJob(db, {
      organizationId: ws.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'spoof_replyto_verified_profile',
      payloadJson: { invoiceId: spoofedInv1.id, to: 'client@test.local' },
      delaySeconds: 0,
    });
    const res2 = await executeAutopilotJob(db, job2.job);
    expect(res2.status).toBe('skipped');
    expect(sendSpy).not.toHaveBeenCalled();

    // Verified issuerSnapshot.email matching owner succeeds with verified replyTo
    const [validInv] = await db
      .insert(schema.invoices)
      .values({
        organizationId: ws.organization.id,
        createdByUserId: ws.user.id,
        invoiceNumber: 'INV-VERIFIED-SNAP',
        publicToken: 'tok_verified_snap_12',
        status: 'Draft',
        issueDate: '2026-12-20',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Client', email: 'client@test.local', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: 'owner@autopilot-b.test',
          phone: '',
          website: '',
          address: '',
          documentType: 'invoice',
        },
        subtotalMu: 10_000,
        taxableSubtotalMu: 0,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      })
      .returning();

    const job3 = await enqueueAutopilotJob(db, {
      organizationId: ws.organization.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'verified_snapshot_replyto',
      payloadJson: { invoiceId: validInv.id, to: 'client@test.local' },
      delaySeconds: 0,
    });
    const res3 = await executeAutopilotJob(db, job3.job);
    expect(res3.status).toBe('completed');
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const sentCallArgs = sendSpy.mock.calls[0] as unknown as Array<{ replyTo?: string }>;
    expect(sentCallArgs[0]?.replyTo).toBe('owner@autopilot-b.test');

    // D-V18: 429 daily_send_limit on POST /api/v1/autopilot/drafts/[id]/approve includes retryAfter & Retry-After header
    const now = new Date();
    await db.insert(schema.invoiceDeliveries).values(
      Array.from({ length: 20 }, (_, i) => ({
        organizationId: ws.organization.id,
        invoiceId: validInv.id,
        channel: 'email' as const,
        recipient: `lim${i}@test.local`,
        status: 'sent' as const,
        createdAt: now,
        updatedAt: now,
      }))
    );

    const [draft] = await db
      .insert(schema.inboundDrafts)
      .values({
        organizationId: ws.organization.id,
        sourceChannel: 'paste',
        subject: 'Daily Cap Draft',
        rawSanitizedText: 'Consulting: $100',
        extractedJson: { clientName: 'Client', clientEmail: 'client@test.local' },
        computedPreviewJson: {
          currencyCode: 'USD',
          taxRatePercent: 0,
          lineItems: [],
          subtotalMu: 10_000,
          taxTotalMu: 0,
          grandTotalMu: 10_000,
        },
      })
      .returning();

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);
    const approveRes = await APPROVE_DRAFT_POST(
      jsonReq(`http://localhost:3000/api/v1/autopilot/drafts/${draft.id}/approve`, 'POST', {
        queueSendWithCancelWindow: true,
        recipientEmail: 'client@test.local',
      }),
      { params: Promise.resolve({ id: draft.id }) }
    );
    expect(approveRes.status).toBe(429);
    const retryHeader = Number(approveRes.headers.get('Retry-After'));
    expect(Number.isInteger(retryHeader)).toBe(true);
    expect(retryHeader).toBeGreaterThanOrEqual(1);
    const approveBody = (await approveRes.json()) as { error: string; retryAfter?: number };
    expect(approveBody.error).toBe('daily_send_limit');
    expect(typeof approveBody.retryAfter).toBe('number');
    expect(approveBody.retryAfter!).toBeGreaterThanOrEqual(1);
  });

  it('B-V10-1: rebillExpensesToInvoice locks org and POST /api/v1/expenses/rebill maps 23505 to 409 conflict', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const ws = await seedWorkspace(db, { email: 'rebill-b@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const [client] = await db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Expense Client', email: 'exp@client.test' })
      .returning();

    const [exp1, exp2] = await db
      .insert(schema.expenses)
      .values([
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          expenseDate: '2026-12-10',
          vendor: 'Flight Co',
          category: 'Travel & Meals',
          currencyCode: 'USD',
          amountMu: 25_000,
          taxMu: 0,
          isBillable: true,
          clientId: client.id,
        },
        {
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          expenseDate: '2026-12-11',
          vendor: 'Hotel Co',
          category: 'Travel & Meals',
          currencyCode: 'USD',
          amountMu: 30_000,
          taxMu: 0,
          isBillable: true,
          clientId: client.id,
        },
      ])
      .returning();

    const [r1, r2] = await Promise.all([
      REBILL_POST(
        jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
          expenseIds: [exp1.id],
        })
      ),
      REBILL_POST(
        jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
          expenseIds: [exp2.id],
        })
      ),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const j1 = (await r1.json()) as { invoiceNumber: string };
    const j2 = (await r2.json()) as { invoiceNumber: string };
    expect(j1.invoiceNumber).not.toBe(j2.invoiceNumber);

    // Explicit Postgres 23505 unique constraint mapping check -> 409 conflict
    const pgDupErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    });
    vi.spyOn(expensesMod, 'rebillExpensesToInvoice').mockRejectedValueOnce(pgDupErr);
    const conflictRes = await REBILL_POST(
      jsonReq('http://localhost:3000/api/v1/expenses/rebill', 'POST', {
        expenseIds: [exp1.id],
      })
    );
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as { error: string }).error).toBe('conflict');
  });

  it('D-V19 / BUG-04: wires useDialogA11y onto RecurringScheduleModal, ClientHubQuestionDrawer, and InboxForwardingWizard', () => {
    for (const file of [
      'components/RecurringScheduleModal.tsx',
      'components/ClientHubQuestionDrawer.tsx',
      'components/InboxForwardingWizard.tsx',
    ]) {
      const src = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(src, file).toContain('useDialogA11y');
      expect(src, file).toContain('ref={dialogRef}');
      expect(src, file).toContain('role="dialog"');
      expect(src, file).toContain('aria-modal="true"');
    }

    const recurringHtml = renderToStaticMarkup(
      React.createElement(RecurringScheduleModal, {
        open: true,
        onClose: () => {},
        invoice: {
          id: 'inv-1',
          invoiceNumber: 'INV-001',
          status: 'Draft',
          date: '2026-12-01',
          dueDate: '2026-12-15',
          paymentTerms: 'Net 15 Days',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientName: 'Acme',
          clientEmail: 'acme@test.local',
          clientAddress: '',
          lineItems: [],
          invoiceDiscountType: 'flat',
          invoiceDiscountValue: 0,
          taxRate: 0,
          shippingFee: 0,
          amountPaid: 0,
          notes: '',
          paymentInstructions: '',
          terms: '',
          paymentLink: '',
          templateStyle: 'classic',
          invoiceLanguage: 'en',
          subtotal: 0,
          discountTotal: 0,
          taxableSubtotal: 0,
          taxTotal: 0,
          grandTotal: 0,
          balanceDue: 0,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        planInfo: {
          mode: 'cloud',
          effectivePlan: 'pro',
          subscriptionStatus: 'active',
          isTrial: false,
          trialExpired: false,
          trialEndsAt: null,
          trialDaysLeft: 0,
          hasUsedTrial: false,
          orgId: 'org-1',
          orgName: 'Studio',
          role: 'owner',
          isAdmin: false,
          seatsPurchased: 1,
          hasActiveSubscription: true,
          hasBillingCustomer: true,
          cancelAtPeriodEnd: false,
          currentPeriodEnd: null,
          workspaces: [],
          cloudLimits: null,
          user: null,
        },
      })
    );
    expect(recurringHtml).toContain('role="dialog"');
    expect(recurringHtml).toContain('aria-modal="true"');

    const drawerHtml = renderToStaticMarkup(
      React.createElement(ClientHubQuestionDrawer, {
        token: 'tok_hub_test_123456',
        businessName: 'Studio',
        openInvoices: [{ id: 'inv-1', invoiceNumber: 'INV-001' }],
      })
    );
    expect(drawerHtml).toContain('Ask a Question / Request W-9');

    const wizardHtml = renderToStaticMarkup(
      React.createElement(InboxForwardingWizard, {
        onClose: () => {},
        billAddress: 'bill+org.1234567890ab@egretbill.com',
        arAddress: 'ar+org.1234567890ab@egretbill.com',
        forwardingStatus: {
          forwardedDraftsCount: 0,
          arRepliesCount: 0,
          recentVerifications: [],
        },
        onCheckStatus: () => {},
      })
    );
    expect(wizardHtml).toContain('role="dialog"');
    expect(wizardHtml).toContain('aria-modal="true"');
  });

  it('Gate 2 Defect #2: allows disabling Dual Approval after downgrade to Free/Pro and skips Dual Approval enforcement on downgraded orgs', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const leftoverMeta = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 10_000, // $100
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });

    // 1. Free org with leftover Dual Approval metadata: cannot enable (403), CAN disable (200)
    const freeWs = await seedWorkspace(db, { email: 'downgraded-free@test.local', plan: 'free' });
    await db
      .update(schema.organization)
      .set({ metadata: leftoverMeta })
      .where(eq(schema.organization.id, freeWs.organization.id));
    const [freeOrgWithMeta] = await db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, freeWs.organization.id));
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...freeWs,
      organization: freeOrgWithMeta,
    });

    const freeEnableRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: true,
        thresholdDollars: 100,
      })
    );
    expect(freeEnableRes.status).toBe(403);

    const freeDisableRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: false,
      })
    );
    expect(freeDisableRes.status).toBe(200);
    expect(((await freeDisableRes.json()) as { dualApproval: { enabled: boolean } }).dualApproval.enabled).toBe(false);

    // 2. Downgraded Pro org with leftover Dual Approval metadata:
    //    - CAN disable via PATCH { enabled: false }
    //    - NOT blocked in AR reminders, recurring autoSend, or delayed Autopilot sends when leftover enabled=true remains
    const proWs = await seedWorkspace(db, { email: 'downgraded-pro@test.local', plan: 'pro' });
    await db
      .update(schema.organization)
      .set({ metadata: leftoverMeta })
      .where(eq(schema.organization.id, proWs.organization.id));
    await db
      .update(schema.businessProfiles)
      .set({ emailVerified: true })
      .where(eq(schema.businessProfiles.organizationId, proWs.organization.id));
    await db
      .update(schema.user)
      .set({ emailVerified: true })
      .where(eq(schema.user.id, proWs.user.id));

    const [proOrgWithMeta] = await db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, proWs.organization.id));

    const sendSpy = vi.fn(async () => ({ data: { id: 'msg_downgraded_ok' }, error: null, headers: null }));
    setResendClientForTests({ emails: { send: sendSpy } } as never);
    const remSpy = vi
      .spyOn(remindersEmailMod, 'sendReminderEmail')
      .mockResolvedValue({ id: 'rem_downgraded_ok', delivered: true });
    const recSpy = vi
      .spyOn(remindersEmailMod, 'sendRecurringInvoiceNoticeEmail')
      .mockResolvedValue({ id: 'rec_downgraded_ok', delivered: true });

    const [, recSrcInv, delayedDraftInv] = await db
      .insert(schema.invoices)
      .values([
        {
          organizationId: proOrgWithMeta.id,
          createdByUserId: proWs.user.id,
          invoiceNumber: 'INV-PRO-REM',
          publicToken: 'tok_pro_rem_123456',
          status: 'Sent',
          sentAt: new Date('2026-12-01T10:00:00.000Z'),
          issueDate: '2026-12-01',
          dueDate: '2026-12-13',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Client', email: 'rem@test.local', address: '' },
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
          reminderEnabled: true,
        },
        {
          organizationId: proOrgWithMeta.id,
          createdByUserId: proWs.user.id,
          invoiceNumber: 'INV-PRO-REC-SRC',
          publicToken: 'tok_pro_rec_123456',
          status: 'Sent',
          issueDate: '2026-12-01',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Client', email: 'rec@test.local', address: '' },
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
        },
        {
          organizationId: proOrgWithMeta.id,
          createdByUserId: proWs.user.id,
          invoiceNumber: 'INV-PRO-DELAYED',
          publicToken: 'tok_pro_del_123456',
          status: 'Draft',
          issueDate: '2026-12-14',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Client', email: 'del@test.local', address: '' },
          issuerSnapshot: {
            name: 'Studio',
            ownerName: '',
            email: 'downgraded-pro@test.local',
            phone: '',
            website: '',
            address: '',
            documentType: 'invoice',
          },
          grandTotalMu: 50_000,
          balanceDueMu: 50_000,
        },
      ])
      .returning();

    await db.insert(schema.recurringSchedules).values({
      organizationId: proOrgWithMeta.id,
      sourceInvoiceId: recSrcInv.id,
      frequency: 'monthly',
      nextRunDate: '2026-12-14',
      anchorDay: 14,
      autoSend: true,
      active: true,
    });

    const arRes = await runArAutomation(new Date('2026-12-14T12:00:00.000Z'));
    expect(arRes.reminders.sent).toBe(1);
    expect(remSpy).toHaveBeenCalledTimes(1);
    expect(arRes.recurring.sent).toBe(1);
    expect(recSpy).toHaveBeenCalledTimes(1);

    const job = await enqueueAutopilotJob(db, {
      organizationId: proOrgWithMeta.id,
      jobType: 'delayed_invoice_send',
      idempotencyKey: 'pro_downgraded_delayed_send',
      payloadJson: { invoiceId: delayedDraftInv.id, to: 'del@test.local' },
      delaySeconds: 0,
    });
    const jobRes = await executeAutopilotJob(db, job.job);
    expect(jobRes.status).toBe('completed');
    expect(sendSpy).toHaveBeenCalledTimes(1);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...proWs,
      organization: proOrgWithMeta,
    });
    const proDisableRes = await APPROVAL_POLICY_PATCH(
      jsonReq('http://localhost:3000/api/v1/team/approval-policy', 'PATCH', {
        enabled: false,
      })
    );
    expect(proDisableRes.status).toBe(200);
    expect(((await proDisableRes.json()) as { dualApproval: { enabled: boolean } }).dualApproval.enabled).toBe(false);
  });
});
