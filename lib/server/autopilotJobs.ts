import { and, eq, sql } from 'drizzle-orm';
import { formatCurrency, formatDate, getInvoiceCurrency } from '../calculations';
import { getEffectivePlan } from '../entitlements';
import { policyFor, renderInvoicePdf } from '../pdf/render';
import { getLatestInvoiceApprovals } from './approvals';
import { writeAuditLog } from './audit';
import type { AppDb } from './db';
import { withOrgScope } from './db/orgScope';
import * as schema from './db/schema';
import {
  checkDualApprovalForSend,
  parseDualApprovalPolicy,
  requiresDualApproval,
} from './dualApproval';
import { sendInvoiceEmail } from './email';
import { loadOrgLogoDataUri } from './logo';
import { utcMonth } from './monthlyQuota';
import { cancelQStashMessage, isQStashConfigured, publishDelayedJob } from './qstash';
import { safeFileName } from './renderRequest';
import { applyIssuerSnapshot, serializeInvoice, serializeProfile } from './serializers';

export const AUTOPILOT_JOB_LEASE_MS = 120_000;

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
      .where(eq(schema.autopilotJobs.idempotencyKey, input.idempotencyKey))
      .limit(1);
    return { job: existing, created: false };
  }

  let activeJob = inserted;
  if (delaySec > 0 && input.workerUrl && isQStashConfigured()) {
    try {
      const published = await publishDelayedJob({
        destinationUrl: input.workerUrl,
        body: { jobId: inserted.id, organizationId: input.organizationId },
        delaySeconds: delaySec,
        deduplicationId: input.idempotencyKey,
      });
      [activeJob] = await db
        .update(schema.autopilotJobs)
        .set({ qstashMessageId: published.messageId, updatedAt: now })
        .where(eq(schema.autopilotJobs.id, inserted.id))
        .returning();
    } catch (err) {
      // Postgres queue row remains durable so the cron sweeper executes it safely
      console.error('[autopilot-jobs] QStash schedule fallback to DB queue:', err);
    }
  }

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
  job: typeof schema.autopilotJobs.$inferSelect | null;
}> {
  const now = params.now ?? new Date();
  const [existing] = await db
    .select()
    .from(schema.autopilotJobs)
    .where(
      and(
        eq(schema.autopilotJobs.organizationId, params.organizationId),
        eq(schema.autopilotJobs.id, params.jobId)
      )
    )
    .limit(1);

  if (!existing) {
    return { cancelled: false, alreadyExecuted: false, job: null };
  }
  if (existing.status === 'completed') {
    return { cancelled: false, alreadyExecuted: true, job: existing };
  }
  if (existing.status === 'cancelled') {
    return { cancelled: true, alreadyExecuted: false, job: existing };
  }

  const [updated] = await db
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
    return { cancelled: false, alreadyExecuted: true, job: existing };
  }

  if (updated.qstashMessageId) {
    await cancelQStashMessage(updated.qstashMessageId);
  }

  await db.transaction(async (tx) => {
    const draftId =
      typeof updated.payloadJson.draftId === 'string'
        ? updated.payloadJson.draftId
        : null;
    if (draftId) {
      await tx
        .update(schema.inboundDrafts)
        .set({ reviewStatus: 'cancelled', updatedAt: now })
        .where(
          and(
            eq(schema.inboundDrafts.organizationId, params.organizationId),
            eq(schema.inboundDrafts.id, draftId)
          )
        );
    }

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
  });

  return { cancelled: true, alreadyExecuted: false, job: updated };
}

export async function executeAutopilotJob(
  db: AppDb,
  job: typeof schema.autopilotJobs.$inferSelect,
  now: Date = new Date()
): Promise<{ status: 'completed' | 'skipped' | 'requeued' | 'dead_letter' }> {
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
        await db
          .update(schema.autopilotJobs)
          .set({ status: 'cancelled', completedAt: now, updatedAt: now })
          .where(eq(schema.autopilotJobs.id, job.id));
        return { status: 'skipped' };
      }

      const dualPolicy = parseDualApprovalPolicy(org.metadata);
      const defaultCurrencyCode = (profileRow?.defaultCurrency || 'USD').trim().toUpperCase();
      if (
        requiresDualApproval(
          dualPolicy,
          record.invoice.grandTotalMu,
          record.invoice.issuerSnapshot?.documentType,
          record.invoice.currencyCode,
          defaultCurrencyCode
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
        });
        if (!check.ok) {
          await db.transaction(async (tx) => {
            await tx
              .update(schema.autopilotJobs)
              .set({
                status: 'cancelled',
                leaseExpiresAt: null,
                lastError: check.reason.slice(0, 400),
                completedAt: now,
                updatedAt: now,
              })
              .where(eq(schema.autopilotJobs.id, job.id));
            await tx
              .update(schema.agentActions)
              .set({ status: 'cancelled' })
              .where(
                and(
                  eq(schema.agentActions.organizationId, org.id),
                  eq(schema.agentActions.entityId, job.id)
                )
              );
            await writeAuditLog(
              {
                organizationId: org.id,
                actorType: 'system',
                actorRole: 'system',
                action: 'autopilot.delayed_send_blocked_dual_approval',
                entityType: 'invoice',
                entityId: record.invoice.id,
                diff: { jobId: job.id, reason: check.reason },
              },
              tx
            );
          });
          return { status: 'skipped' };
        }
      }

      const invoice = serializeInvoice(record.invoice, record.lineItems);
      const profile = applyIssuerSnapshot(
        serializeProfile(profileRow),
        record.invoice.issuerSnapshot
      );
      profile.logoBase64 = await loadOrgLogoDataUri(profileRow?.logoStorageKey);
      const pdfBuffer = await renderInvoicePdf(
        invoice,
        profile,
        policyFor(getEffectivePlan(org, now))
      );
      const { code, symbol } = getInvoiceCurrency(invoice, profile);
      const hostedUrl = `${appOrigin}/i/${record.invoice.publicToken}`;

      const sent = await sendInvoiceEmail({
        to: recipient,
        replyTo: profile.email || 'support@egretbill.com',
        businessName: profile.name || org.name || 'EgretBill User',
        invoiceNumber: invoice.invoiceNumber,
        amountFormatted: formatCurrency(Math.max(0, invoice.balanceDue), code, symbol),
        dueDateFormatted: invoice.dueDate ? formatDate(invoice.dueDate) : '',
        hostedUrl,
        publicToken: record.invoice.publicToken,
        paymentLink: invoice.paymentLink || undefined,
        pdfFilename: safeFileName(invoice.invoiceNumber),
        pdfBuffer,
      });

      await db.transaction(async (tx) => {
        await tx.insert(schema.invoiceDeliveries).values({
          organizationId: org.id,
          invoiceId: record.invoice.id,
          channel: 'email',
          recipient,
          providerMessageId: sent.id,
          status: 'sent',
          note: 'Autopilot delayed send (after 10-minute cancel window)',
          createdAt: now,
          updatedAt: now,
        });
        await tx
          .update(schema.invoices)
          .set({ status: 'Sent', sentAt: now, updatedAt: now })
          .where(eq(schema.invoices.id, record.invoice.id));
        if (draftId) {
          await tx
            .update(schema.inboundDrafts)
            .set({ reviewStatus: 'auto_sent', updatedAt: now })
            .where(eq(schema.inboundDrafts.id, draftId));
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
            completedAt: now,
            updatedAt: now,
          })
          .where(eq(schema.autopilotJobs.id, job.id));
      });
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
      .where(eq(schema.autopilotJobs.id, job.id));
    return { status: 'completed' };
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400);
    const dead = job.attempts >= job.maxAttempts;
    await db
      .update(schema.autopilotJobs)
      .set({
        status: dead ? 'dead_letter' : 'queued',
        leaseExpiresAt: null,
        lastError: msg,
        updatedAt: now,
      })
      .where(eq(schema.autopilotJobs.id, job.id));
    return { status: dead ? 'dead_letter' : 'requeued' };
  }
}
