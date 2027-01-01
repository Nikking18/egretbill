import { and, eq, isNull, sql } from 'drizzle-orm';
import { formatCurrency, formatDate, getInvoiceCurrency } from '../calculations';
import { getEffectivePlan, getEntitlements } from '../entitlements';
import { policyFor, renderInvoicePdf } from '../pdf/render';
import { getLatestInvoiceApprovals } from './approvals';
import { writeAuditLog } from './audit';
import type { AppDb } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import { countEmailsSentToday, getDailyEmailLimit } from './delivery';
import {
  checkDualApprovalForSend,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from './dualApproval';
import { sendInvoiceEmail } from './email';
import { sanitizeErrorForLog } from './http';
import { loadOrgLogoDataUri } from './logo';
import { utcMonth } from './monthlyQuota';
import { cancelQStashMessage, isQStashConfigured, publishDelayedJob } from './qstash';
import { safeFileName } from './renderRequest';
import { sanitizeSafeUrl } from './schemas';
import { applyIssuerSnapshot, serializeInvoice, serializeProfile } from './serializers';

export const AUTOPILOT_JOB_LEASE_MS = 120_000;

function scrubErrorForLog(err: unknown): string {
  return sanitizeErrorForLog(err);
}

export async function publishQueuedAutopilotJobToQStash(
  db: AppDb,
  params: {
    job: typeof schema.autopilotJobs.$inferSelect;
    workerUrl?: string;
    delaySeconds: number;
    now?: Date;
  }
): Promise<typeof schema.autopilotJobs.$inferSelect> {
  const { job, workerUrl } = params;
  const delaySec = Math.max(0, Math.round(params.delaySeconds));
  const now = params.now ?? new Date();
  if (delaySec <= 0 || !workerUrl || !isQStashConfigured()) {
    return job;
  }
  try {
    const published = await publishDelayedJob({
      destinationUrl: workerUrl,
      body: { jobId: job.id, organizationId: job.organizationId },
      delaySeconds: delaySec,
      deduplicationId: job.idempotencyKey,
    });
    const [updated] = await db
      .update(schema.autopilotJobs)
      .set({ qstashMessageId: published.messageId, updatedAt: now })
      .where(
        and(
          eq(schema.autopilotJobs.organizationId, job.organizationId),
          eq(schema.autopilotJobs.id, job.id),
          eq(schema.autopilotJobs.status, 'queued')
        )
      )
      .returning();
    if (!updated) {
      // Job was cancelled or claimed while QStash publish was in flight
      await cancelQStashMessage(published.messageId);
      return job;
    }
    return updated;
  } catch (err) {
    // Postgres queue row remains durable so the cron sweeper executes it safely
    console.error('[autopilot-jobs] QStash schedule fallback to DB queue:', scrubErrorForLog(err));
    return job;
  }
}

export async function enqueueAutopilotJob(
  db: AppDb,
  input: {
    organizationId: string;
    jobType: string;
    idempotencyKey: string;
    payloadJson: Record<string, unknown>;
    delaySeconds?: number;
    workerUrl?: string;
    now?: Date;
  }
): Promise<{ job: typeof schema.autopilotJobs.$inferSelect; created: boolean }> {
  const now = input.now ?? new Date();
  const delaySec = Math.max(0, Math.round(input.delaySeconds ?? 0));
  const scheduledFor = new Date(now.getTime() + delaySec * 1000);

  const [inserted] = await db
    .insert(schema.autopilotJobs)
    .values({
      organizationId: input.organizationId,
      jobType: input.jobType,
      status: 'queued',
      idempotencyKey: input.idempotencyKey,
      payloadJson: input.payloadJson,
      scheduledFor,
      attempts: 0,
      maxAttempts: 5,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: schema.autopilotJobs.idempotencyKey })
    .returning();

  if (!inserted) {
    const [existing] = await db
      .select()
      .from(schema.autopilotJobs)
      .where(
        and(
          eq(schema.autopilotJobs.organizationId, input.organizationId),
          eq(schema.autopilotJobs.idempotencyKey, input.idempotencyKey)
        )
      )
      .limit(1);
    return { job: existing, created: false };
  }

  const activeJob = await publishQueuedAutopilotJobToQStash(db, {
    job: inserted,
    workerUrl: input.workerUrl,
    delaySeconds: delaySec,
    now,
  });

  return { job: activeJob, created: true };
}

/**
 * Claims due jobs atomically via Postgres `FOR UPDATE SKIP LOCKED`.
 * Safe for concurrent serverless workers and Vercel cron retries.
 */
export async function claimNextAutopilotJobs(
  db: AppDb,
  limit = 10,
  now: Date = new Date()
): Promise<Array<typeof schema.autopilotJobs.$inferSelect>> {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  const leaseUntil = new Date(now.getTime() + AUTOPILOT_JOB_LEASE_MS);
  const nowIso = now.toISOString();
  const leaseIso = leaseUntil.toISOString();

  const res = await db.execute(sql`
    WITH claimed AS (
      SELECT id
      FROM autopilot_jobs
      WHERE (
        status = 'queued' AND scheduled_for <= ${nowIso}::timestamptz
      ) OR (
        status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso}::timestamptz
      )
      ORDER BY scheduled_for ASC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${safeLimit}
    )
    UPDATE autopilot_jobs j
    SET
      status = 'running',
      lease_expires_at = ${leaseIso}::timestamptz,
      attempts = j.attempts + 1,
      updated_at = ${nowIso}::timestamptz
    FROM claimed
    WHERE j.id = claimed.id
    RETURNING j.*
  `);

  const rows = res.rows as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    organizationId: String(r.organization_id),
    jobType: String(r.job_type),
    status: r.status as typeof schema.autopilotJobs.$inferSelect.status,
    idempotencyKey: String(r.idempotency_key),
    payloadJson: (r.payload_json ?? {}) as Record<string, unknown>,
    scheduledFor: new Date(String(r.scheduled_for)),
    leaseExpiresAt: r.lease_expires_at ? new Date(String(r.lease_expires_at)) : null,
    attempts: Number(r.attempts ?? 1),
    maxAttempts: Number(r.max_attempts ?? 5),
    lastError: r.last_error ? String(r.last_error) : null,
    qstashMessageId: r.qstash_message_id ? String(r.qstash_message_id) : null,
    createdAt: new Date(String(r.created_at)),
    updatedAt: new Date(String(r.updated_at)),
    completedAt: r.completed_at ? new Date(String(r.completed_at)) : null,
  }));
}

async function cancelQueuedInboundDraft(
  executor: Pick<AppDb, 'update'>,
  params: {
    organizationId: string;
    job: typeof schema.autopilotJobs.$inferSelect;
    now: Date;
  }
): Promise<void> {
  if (params.job.jobType !== 'delayed_invoice_send') return;
  const draftId =
    typeof params.job.payloadJson.draftId === 'string'
      ? params.job.payloadJson.draftId
      : null;
  if (!draftId) return;
  await executor
    .update(schema.inboundDrafts)
    .set({ reviewStatus: 'cancelled', updatedAt: params.now })
    .where(
      and(
        eq(schema.inboundDrafts.organizationId, params.organizationId),
        eq(schema.inboundDrafts.id, draftId),
        eq(schema.inboundDrafts.reviewStatus, 'auto_queued')
      )
    );
}

export type CancelAutopilotJobReason =
  | 'cancelled'
  | 'already_sent'
  | 'in_progress'
  | 'dead_letter'
  | 'not_found';

function mapNonQueuedStatusOutcome(
  job: typeof schema.autopilotJobs.$inferSelect
): {
  cancelled: boolean;
  alreadyExecuted: boolean;
  reason: CancelAutopilotJobReason;
  job: typeof schema.autopilotJobs.$inferSelect;
} {
  if (job.status === 'completed') {
    return { cancelled: false, alreadyExecuted: true, reason: 'already_sent', job };
  }
  if (job.status === 'cancelled') {
    return { cancelled: true, alreadyExecuted: false, reason: 'cancelled', job };
  }
  if (job.status === 'dead_letter') {
    return { cancelled: false, alreadyExecuted: false, reason: 'dead_letter', job };
  }
  return { cancelled: false, alreadyExecuted: false, reason: 'in_progress', job };
}

export async function cancelQueuedAutopilotJob(
  db: AppDb,
  params: {
    organizationId: string;
    jobId: string;
    actorUserId?: string | null;
    actorRole?: string;
    now?: Date;
  }
): Promise<{
  cancelled: boolean;
  alreadyExecuted: boolean;
  reason: CancelAutopilotJobReason;
  job: typeof schema.autopilotJobs.$inferSelect | null;
}> {
  const now = params.now ?? new Date();

  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.autopilotJobs)
      .where(
        and(
          eq(schema.autopilotJobs.organizationId, params.organizationId),
          eq(schema.autopilotJobs.id, params.jobId)
        )
      )
      .for('update')
      .limit(1);

    if (!existing) {
      return {
        outcome: {
          cancelled: false,
          alreadyExecuted: false,
          reason: 'not_found' as CancelAutopilotJobReason,
          job: null,
        },
        qstashMessageIdToCancel: null as string | null,
      };
    }

    if (existing.status !== 'queued') {
      return {
        outcome: mapNonQueuedStatusOutcome(existing),
        qstashMessageIdToCancel: null as string | null,
      };
    }

    const [updated] = await tx
      .update(schema.autopilotJobs)
      .set({
        status: 'cancelled',
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.autopilotJobs.organizationId, params.organizationId),
          eq(schema.autopilotJobs.id, params.jobId),
          eq(schema.autopilotJobs.status, 'queued')
        )
      )
      .returning();

    if (!updated) {
      return {
        outcome: mapNonQueuedStatusOutcome(existing),
        qstashMessageIdToCancel: null as string | null,
      };
    }

    await cancelQueuedInboundDraft(tx, {
      organizationId: params.organizationId,
      job: updated,
      now,
    });

    await tx
      .update(schema.agentActions)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(schema.agentActions.organizationId, params.organizationId),
          eq(schema.agentActions.entityId, updated.id),
          eq(schema.agentActions.status, 'queued')
        )
      );

    await writeAuditLog(
      {
        organizationId: params.organizationId,
        actorUserId: params.actorUserId ?? null,
        actorType: params.actorUserId ? 'user' : 'system',
        actorRole: params.actorRole ?? '',
        action: 'autopilot.job_cancelled_before_send',
        entityType: 'autopilot_job',
        entityId: updated.id,
        diff: { jobType: updated.jobType, qstashCancelled: Boolean(updated.qstashMessageId) },
      },
      tx
    );

    return {
      outcome: {
        cancelled: true,
        alreadyExecuted: false,
        reason: 'cancelled' as CancelAutopilotJobReason,
        job: updated,
      },
      qstashMessageIdToCancel: updated.qstashMessageId ?? null,
    };
  });

  if (txResult.qstashMessageIdToCancel) {
    await cancelQStashMessage(txResult.qstashMessageIdToCancel).catch((err) => {
      console.error(
        '[autopilot-jobs] QStash cancel failed after DB commit:',
        scrubErrorForLog(err)
      );
    });
  }

  return txResult.outcome;
}

export async function executeAutopilotJob(
  db: AppDb,
  job: typeof schema.autopilotJobs.$inferSelect,
  now: Date = new Date()
): Promise<{ status: 'completed' | 'skipped' | 'requeued' | 'dead_letter' }> {
  const jobClaimFence = and(
    eq(schema.autopilotJobs.organizationId, job.organizationId),
    eq(schema.autopilotJobs.id, job.id),
    eq(schema.autopilotJobs.status, job.status),
    eq(schema.autopilotJobs.attempts, job.attempts)
  );

  const cancelFencedJob = async (
    orgId: string,
    lastError: string | null,
    auditAction?: string,
    auditEntityId?: string,
    auditDiff?: Record<string, unknown>
  ): Promise<boolean> => {
    return db.transaction(async (tx) => {
      const [cancelled] = await tx
        .update(schema.autopilotJobs)
        .set({
          status: 'cancelled',
          leaseExpiresAt: null,
          ...(lastError !== null ? { lastError } : {}),
          completedAt: now,
          updatedAt: now,
        })
        .where(jobClaimFence)
        .returning({ id: schema.autopilotJobs.id });
      if (!cancelled) {
        return false;
      }
      await tx
        .update(schema.agentActions)
        .set({ status: 'cancelled' })
        .where(
          and(
            eq(schema.agentActions.organizationId, orgId),
            eq(schema.agentActions.entityId, job.id),
            eq(schema.agentActions.status, 'queued')
          )
        );
      await cancelQueuedInboundDraft(tx, {
        organizationId: orgId,
        job,
        now,
      });
      if (auditAction && auditEntityId) {
        await writeAuditLog(
          {
            organizationId: orgId,
            actorType: 'system',
            actorRole: 'system',
            action: auditAction,
            entityType: 'invoice',
            entityId: auditEntityId,
            diff: auditDiff ?? { jobId: job.id },
          },
          tx
        );
      }
      return true;
    });
  };

  try {
    if (job.jobType === 'delayed_invoice_send') {
      const invoiceId = String(job.payloadJson.invoiceId || '');
      const recipient = String(job.payloadJson.to || '').trim().toLowerCase();
      const draftId =
        typeof job.payloadJson.draftId === 'string' ? job.payloadJson.draftId : null;
      const appOrigin = String(
        job.payloadJson.appOrigin ||
          process.env.NEXT_PUBLIC_APP_URL ||
          'https://www.egretbill.com'
      ).replace(/\/+$/, '');

      const scoped = withOrgScope(job.organizationId, db);
      const [org] = await db
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, job.organizationId))
        .limit(1);
      if (!org || org.emailSendingPaused) {
        throw new Error('Organization email sending is paused.');
      }

      const [record, profileRow] = await Promise.all([
        scoped.getInvoiceWithItems(invoiceId),
        scoped.getDefaultProfile(),
      ]);
      if (!record || record.invoice.voidedAt || record.invoice.status !== 'Draft') {
        await cancelFencedJob(org.id, null);
        return { status: 'skipped' };
      }

      const effectivePlan = getEffectivePlan(org, now);
      const entitlements = getEntitlements(effectivePlan);
      if (!entitlements.email) {
        await cancelFencedJob(
          org.id,
          'Plan no longer includes direct invoice emailing.',
          'autopilot.delayed_send_blocked_plan_required',
          record.invoice.id,
          { jobId: job.id, effectivePlan }
        );
        return { status: 'skipped' };
      }

      const profileEmail = (profileRow?.email || '').trim().toLowerCase();
      const snapshotEmail = (record.invoice.issuerSnapshot?.email || '').trim().toLowerCase();
      const businessEmail = snapshotEmail || profileEmail;
      let replyToVerified =
        !businessEmail ||
        (Boolean(profileRow?.emailVerified) && businessEmail === profileEmail);
      if (!replyToVerified && businessEmail) {
        if (record.invoice.createdByUserId) {
          const [creator] = await db
            .select({ email: schema.user.email, emailVerified: schema.user.emailVerified })
            .from(schema.user)
            .where(eq(schema.user.id, record.invoice.createdByUserId))
            .limit(1);
          if (creator?.emailVerified && creator.email.trim().toLowerCase() === businessEmail) {
            replyToVerified = true;
          }
        }
        if (!replyToVerified) {
          const [ownerRow] = await db
            .select({ email: schema.user.email, emailVerified: schema.user.emailVerified })
            .from(schema.member)
            .innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
            .where(and(eq(schema.member.organizationId, org.id), eq(schema.member.role, 'owner')))
            .limit(1);
          if (ownerRow?.emailVerified && ownerRow.email.trim().toLowerCase() === businessEmail) {
            replyToVerified = true;
          }
        }
      }
      if (!replyToVerified) {
        await cancelFencedJob(
          org.id,
          'Business Reply-To email is not verified.',
          'autopilot.delayed_send_blocked_unverified_reply_to',
          record.invoice.id,
          { jobId: job.id, hasBusinessEmail: Boolean(businessEmail) }
        );
        return { status: 'skipped' };
      }

      const dualPolicy = parseDualApprovalPolicy(org.metadata);
      const defaultCurrencyCode = (profileRow?.defaultCurrency || 'USD').trim().toUpperCase();
      const sourceQuoteGrandTotalMu =
        effectivePlan === 'business'
          ? await resolveSourceQuoteGrandTotalMu(db, org.id, record.invoice)
          : null;
      if (
        effectivePlan === 'business' &&
        requiresDualApproval(
          dualPolicy,
          record.invoice.grandTotalMu,
          record.invoice.issuerSnapshot?.documentType,
          record.invoice.currencyCode,
          defaultCurrencyCode,
          sourceQuoteGrandTotalMu
        )
      ) {
        const latestApprovals = await getLatestInvoiceApprovals(db, org.id, [
          record.invoice.id,
        ]);
        const check = checkDualApprovalForSend({
          policy: dualPolicy,
          invoice: record.invoice,
          defaultCurrencyCode,
          lineItems: record.lineItems,
          latestApproval: latestApprovals.get(record.invoice.id),
          sourceQuoteGrandTotalMu,
        });
        if (!check.ok) {
          await cancelFencedJob(
            org.id,
            check.reason.slice(0, 400),
            'autopilot.delayed_send_blocked_dual_approval',
            record.invoice.id,
            { jobId: job.id, reason: check.reason }
          );
          return { status: 'skipped' };
        }
      }

      const reservation = await db.transaction(async (tx) => {
        const txScoped = withOrgScope(org.id, tx);
        const lockedOrg = await txScoped.lockOrgForUpdate();
        if (!lockedOrg || lockedOrg.emailSendingPaused) {
          return {
            kind: 'blocked' as const,
            blockedReason: 'Organization email sending is paused.',
            auditAction: 'autopilot.delayed_send_blocked_daily_limit',
          };
        }

        // Verify this worker still holds the fenced job claim before reserving delivery
        const [stillClaimed] = await tx
          .select({ id: schema.autopilotJobs.id })
          .from(schema.autopilotJobs)
          .where(jobClaimFence)
          .limit(1);
        if (!stillClaimed) {
          return { kind: 'lease_lost' as const };
        }

        // Lock invoice row FOR UPDATE and re-verify state against TOCTOU edits/voids
        const lockedRecord = await txScoped.getInvoiceWithItems(invoiceId, { forUpdate: true });
        if (!lockedRecord || lockedRecord.invoice.voidedAt || lockedRecord.invoice.status !== 'Draft') {
          return { kind: 'invoice_changed' as const };
        }

        const lockedPlan = getEffectivePlan(lockedOrg, now);
        const lockedEntitlements = getEntitlements(lockedPlan);
        if (!lockedEntitlements.email) {
          return {
            kind: 'blocked' as const,
            blockedReason: 'Plan no longer includes direct invoice emailing.',
            auditAction: 'autopilot.delayed_send_blocked_plan_required',
          };
        }

        const lockedProfile = await txScoped.getDefaultProfile();
        const lockedDefaultCurrency = (lockedProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        const lockedDualPolicy = parseDualApprovalPolicy(lockedOrg.metadata);
        const lockedSourceQuoteGrandTotalMu =
          lockedPlan === 'business'
            ? await resolveSourceQuoteGrandTotalMu(tx, org.id, lockedRecord.invoice)
            : null;
        if (
          lockedPlan === 'business' &&
          requiresDualApproval(
            lockedDualPolicy,
            lockedRecord.invoice.grandTotalMu,
            lockedRecord.invoice.issuerSnapshot?.documentType,
            lockedRecord.invoice.currencyCode,
            lockedDefaultCurrency,
            lockedSourceQuoteGrandTotalMu
          )
        ) {
          const latestApprovals = await getLatestInvoiceApprovals(tx, org.id, [
            lockedRecord.invoice.id,
          ]);
          const check = checkDualApprovalForSend({
            policy: lockedDualPolicy,
            invoice: lockedRecord.invoice,
            defaultCurrencyCode: lockedDefaultCurrency,
            lineItems: lockedRecord.lineItems,
            latestApproval: latestApprovals.get(lockedRecord.invoice.id),
            sourceQuoteGrandTotalMu: lockedSourceQuoteGrandTotalMu,
          });
          if (!check.ok) {
            return {
              kind: 'blocked' as const,
              blockedReason: check.reason.slice(0, 400),
              auditAction: 'autopilot.delayed_send_blocked_dual_approval',
            };
          }
        }

        // Prevent duplicate Autopilot send on stale lease reclaim
        const [existingAutoDelivery] = await tx
          .select({ id: schema.invoiceDeliveries.id })
          .from(schema.invoiceDeliveries)
          .where(
            and(
              eq(schema.invoiceDeliveries.organizationId, org.id),
              eq(schema.invoiceDeliveries.invoiceId, lockedRecord.invoice.id),
              eq(schema.invoiceDeliveries.channel, 'email'),
              eq(
                schema.invoiceDeliveries.note,
                'Autopilot delayed send (after 10-minute cancel window)'
              )
            )
          )
          .limit(1);
        if (existingAutoDelivery) {
          return { kind: 'invoice_changed' as const };
        }

        const dailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
        const sentToday = await countEmailsSentToday(org.id, now, tx);
        if (sentToday >= dailyLimit) {
          return {
            kind: 'blocked' as const,
            blockedReason: `Daily email sending limit reached (${dailyLimit}/day).`,
            auditAction: 'autopilot.delayed_send_blocked_daily_limit',
          };
        }

        const [insertedDelivery] = await tx
          .insert(schema.invoiceDeliveries)
          .values({
            organizationId: org.id,
            invoiceId: lockedRecord.invoice.id,
            channel: 'email',
            recipient,
            providerMessageId: null,
            status: 'sent',
            note: 'Autopilot delayed send (after 10-minute cancel window)',
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        return {
          kind: 'reserved' as const,
          delivery: insertedDelivery,
          lockedRecord,
          lockedProfile,
          lockedPlan,
          lockedEntitlements,
          lockedOrgName: lockedOrg.name,
          reservedUpdatedAt: lockedRecord.invoice.updatedAt,
        };
      });

      if (reservation.kind === 'lease_lost') {
        return { status: 'skipped' };
      }
      if (reservation.kind === 'invoice_changed') {
        await cancelFencedJob(org.id, null);
        return { status: 'skipped' };
      }
      if (reservation.kind === 'blocked') {
        await cancelFencedJob(
          org.id,
          reservation.blockedReason,
          reservation.auditAction,
          record.invoice.id,
          { jobId: job.id, reason: reservation.blockedReason }
        );
        return { status: 'skipped' };
      }

      const lockedInvoiceRow = reservation.lockedRecord.invoice;
      const invoice = serializeInvoice(
        lockedInvoiceRow,
        reservation.lockedRecord.lineItems
      );
      const pdfInvoice =
        invoice.status === 'Draft' ? { ...invoice, status: 'Sent' as const } : invoice;
      const profile = applyIssuerSnapshot(
        serializeProfile(reservation.lockedProfile),
        lockedInvoiceRow.issuerSnapshot
      );
      const { code, symbol } = getInvoiceCurrency(invoice, profile);
      const hostedUrl = `${appOrigin}/i/${lockedInvoiceRow.publicToken}`;

      let sent: { id: string | null };
      const safePaymentLink =
        sanitizeSafeUrl(invoice.paymentLink, ['https:', 'http:', 'upi:'], {
          rejectPrivateHosts: true,
        }) || undefined;
      try {
        profile.logoBase64 = reservation.lockedEntitlements.logoOnExport
          ? await loadOrgLogoDataUri(reservation.lockedProfile?.logoStorageKey)
          : '';
        const pdfBuffer = await renderInvoicePdf(
          pdfInvoice,
          profile,
          policyFor(reservation.lockedPlan)
        );
        sent = await sendInvoiceEmail({
          to: recipient,
          replyTo: replyToVerified && businessEmail ? businessEmail : 'support@egretbill.com',
          businessName: profile.name || reservation.lockedOrgName || 'EgretBill User',
          invoiceNumber: invoice.invoiceNumber,
          documentType: invoice.documentType,
          amountFormatted: formatCurrency(Math.max(0, invoice.balanceDue), code, symbol),
          dueDateFormatted: invoice.dueDate ? formatDate(invoice.dueDate) : '',
          hostedUrl,
          publicToken: lockedInvoiceRow.publicToken,
          paymentLink: safePaymentLink,
          pdfFilename: safeFileName(invoice.invoiceNumber),
          pdfBuffer,
        });
      } catch (sendErr) {
        await db
          .delete(schema.invoiceDeliveries)
          .where(
            and(
              eq(schema.invoiceDeliveries.organizationId, org.id),
              eq(schema.invoiceDeliveries.id, reservation.delivery.id)
            )
          )
          .catch((cleanupErr) => {
            console.error(
              '[autopilot-jobs] failed to refund reserved delivery row:',
              scrubErrorForLog(cleanupErr)
            );
          });
        throw sendErr;
      }

      // Separate post-send DB finalization errors from pre-send/Resend errors so a delivered email is NEVER re-queued or re-sent.
      try {
        await db.transaction(async (tx) => {
          const txScoped = withOrgScope(org.id, tx);
          await tx
            .update(schema.invoiceDeliveries)
            .set({
              providerMessageId: sent.id,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.invoiceDeliveries.organizationId, org.id),
                eq(schema.invoiceDeliveries.id, reservation.delivery.id)
              )
            );

          const lockedOrg = await txScoped.lockOrgForUpdate();
          const freshRecord = await txScoped.getInvoiceWithItems(lockedInvoiceRow.id, {
            forUpdate: true,
          });

          let promotionAbortedReason: string | null = null;
          if (
            !freshRecord ||
            freshRecord.invoice.voidedAt ||
            freshRecord.invoice.status !== 'Draft'
          ) {
            promotionAbortedReason =
              'Invoice was voided or changed status while delayed send was in flight.';
          } else {
            const modifiedMidFlight =
              freshRecord.invoice.updatedAt.getTime() !==
              reservation.reservedUpdatedAt.getTime();
            let dualApprovalOk = true;
            if (modifiedMidFlight) {
              const finalizePlan = getEffectivePlan(lockedOrg ?? org, now);
              if (finalizePlan === 'business') {
                const finalizePolicy = parseDualApprovalPolicy(
                  (lockedOrg ?? org).metadata
                );
                const finalizeProfile = await txScoped.getDefaultProfile();
                const finalizeDefaultCurrency = (
                  finalizeProfile?.defaultCurrency || 'USD'
                )
                  .trim()
                  .toUpperCase();
                const finalizeSourceQuoteTotalMu =
                  await resolveSourceQuoteGrandTotalMu(
                    tx,
                    org.id,
                    freshRecord.invoice
                  );
                if (
                  requiresDualApproval(
                    finalizePolicy,
                    freshRecord.invoice.grandTotalMu,
                    freshRecord.invoice.issuerSnapshot?.documentType,
                    freshRecord.invoice.currencyCode,
                    finalizeDefaultCurrency,
                    finalizeSourceQuoteTotalMu
                  )
                ) {
                  const latestApprovals = await getLatestInvoiceApprovals(
                    tx,
                    org.id,
                    [freshRecord.invoice.id]
                  );
                  const check = checkDualApprovalForSend({
                    policy: finalizePolicy,
                    invoice: freshRecord.invoice,
                    defaultCurrencyCode: finalizeDefaultCurrency,
                    lineItems: freshRecord.lineItems,
                    latestApproval: latestApprovals.get(freshRecord.invoice.id),
                    sourceQuoteGrandTotalMu: finalizeSourceQuoteTotalMu,
                  });
                  if (!check.ok) {
                    dualApprovalOk = false;
                    promotionAbortedReason = check.reason.slice(0, 400);
                  }
                }
              }
            }

            if (dualApprovalOk) {
              await tx
                .update(schema.invoices)
                .set({ status: 'Sent', sentAt: now, updatedAt: now })
                .where(
                  and(
                    eq(schema.invoices.id, freshRecord.invoice.id),
                    eq(schema.invoices.organizationId, org.id),
                    eq(schema.invoices.status, 'Draft'),
                    isNull(schema.invoices.voidedAt)
                  )
                );
            }
          }

          if (promotionAbortedReason) {
            await writeAuditLog(
              {
                organizationId: org.id,
                actorUserId: null,
                actorType: 'system',
                actorRole: 'autopilot',
                action: 'autopilot.delayed_send_promotion_aborted',
                entityType: 'invoice',
                entityId: lockedInvoiceRow.id,
                diff: {
                  jobId: job.id,
                  reason: promotionAbortedReason,
                },
              },
              tx
            );
          }

          if (draftId) {
            await tx
              .update(schema.inboundDrafts)
              .set({ reviewStatus: 'auto_sent', updatedAt: now })
              .where(
                and(
                  eq(schema.inboundDrafts.organizationId, org.id),
                  eq(schema.inboundDrafts.id, draftId)
                )
              );
          }
          await tx
            .update(schema.agentActions)
            .set({ status: 'executed' })
            .where(
              and(
                eq(schema.agentActions.organizationId, org.id),
                eq(schema.agentActions.entityId, job.id)
              )
            );
          await tx
            .insert(schema.usageMonthly)
            .values({
              organizationId: org.id,
              month: utcMonth(now),
              pdfExportsCount: 0,
              emailsSentCount: 1,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [schema.usageMonthly.organizationId, schema.usageMonthly.month],
              set: {
                emailsSentCount: sql`${schema.usageMonthly.emailsSentCount} + 1`,
                updatedAt: now,
              },
            });
          await tx
            .update(schema.autopilotJobs)
            .set({
              status: 'completed',
              leaseExpiresAt: null,
              ...(promotionAbortedReason ? { lastError: promotionAbortedReason } : {}),
              completedAt: now,
              updatedAt: now,
            })
            .where(jobClaimFence);
        });
      } catch (postSendErr) {
        console.error(
          '[autopilot-jobs] post-send DB finalization failed after delivery:',
          scrubErrorForLog(postSendErr)
        );
        await db
          .update(schema.autopilotJobs)
          .set({
            status: 'completed',
            leaseExpiresAt: null,
            lastError: scrubErrorForLog(postSendErr),
            completedAt: now,
            updatedAt: now,
          })
          .where(jobClaimFence)
          .catch(() => {});
      }
      return { status: 'completed' };
    }

    await db
      .update(schema.autopilotJobs)
      .set({
        status: 'completed',
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(jobClaimFence);
    return { status: 'completed' };
  } catch (err) {
    const msg = scrubErrorForLog(err);
    const dead = job.attempts >= job.maxAttempts;
    if (dead) {
      await db.transaction(async (tx) => {
        const [deadRow] = await tx
          .update(schema.autopilotJobs)
          .set({
            status: 'dead_letter',
            leaseExpiresAt: null,
            lastError: msg,
            updatedAt: now,
          })
          .where(jobClaimFence)
          .returning({ id: schema.autopilotJobs.id });
        if (!deadRow) return;
        await tx
          .update(schema.agentActions)
          .set({ status: 'failed' })
          .where(
            and(
              eq(schema.agentActions.organizationId, job.organizationId),
              eq(schema.agentActions.entityId, job.id),
              eq(schema.agentActions.status, 'queued')
            )
          );
        await cancelQueuedInboundDraft(tx, {
          organizationId: job.organizationId,
          job,
          now,
        });
      });
    } else {
      await db
        .update(schema.autopilotJobs)
        .set({
          status: 'queued',
          leaseExpiresAt: null,
          lastError: msg,
          updatedAt: now,
        })
        .where(jobClaimFence);
    }
    return { status: dead ? 'dead_letter' : 'requeued' };
  }
}
