import { and, eq, or, sql } from 'drizzle-orm';
import {
  AUTOPILOT_JOB_LEASE_MS,
  executeAutopilotJob,
} from '../../../../../lib/server/autopilotJobs';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import { isUuid, jsonNoStore, resolveAppOrigin } from '../../../../../lib/server/http';
import {
  isQStashConfigured,
  verifyQStashSignature,
} from '../../../../../lib/server/qstash';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (process.env.AUTOPILOT_GLOBAL_KILL === 'true') {
    return jsonNoStore({ skipped: true, reason: 'kill_switch' }, 200);
  }

  if (process.env.NODE_ENV === 'production' && !isQStashConfigured()) {
    return jsonNoStore({ error: 'qstash_not_configured' }, 503);
  }

  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch {
    return jsonNoStore({ error: 'invalid_body' }, 400);
  }

  const signatureHeader = req.headers.get('upstash-signature');
  const origin = resolveAppOrigin(req);
  const expectedUrl = `${origin}/api/webhooks/qstash/autopilot-worker`;

  if (isQStashConfigured()) {
    const valid = verifyQStashSignature({
      rawBody,
      signatureHeader,
      expectedUrl,
    });
    if (!valid) {
      return jsonNoStore({ error: 'invalid_signature' }, 401);
    }
  } else if (!signatureHeader && process.env.NODE_ENV === 'production') {
    return jsonNoStore({ error: 'missing_signature' }, 401);
  }

  let parsed: { jobId?: string; organizationId?: string };
  try {
    parsed = JSON.parse(rawBody) as { jobId?: string; organizationId?: string };
  } catch {
    return jsonNoStore({ error: 'invalid_json' }, 400);
  }

  const jobId = typeof parsed.jobId === 'string' ? parsed.jobId.trim() : '';
  if (!jobId) {
    return jsonNoStore({ error: 'missing_job_id' }, 400);
  }
  if (!isUuid(jobId)) {
    return jsonNoStore({ error: 'invalid_job_id' }, 400);
  }

  const db = await ensureDbReady();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + AUTOPILOT_JOB_LEASE_MS);

  // Atomically claim the specific job only if queued or lease expired
  const [claimed] = await db
    .update(schema.autopilotJobs)
    .set({
      status: 'running',
      leaseExpiresAt: leaseUntil,
      attempts: sql`${schema.autopilotJobs.attempts} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.autopilotJobs.id, jobId),
        or(
          eq(schema.autopilotJobs.status, 'queued'),
          and(
            eq(schema.autopilotJobs.status, 'running'),
            sql`${schema.autopilotJobs.leaseExpiresAt} IS NOT NULL AND ${schema.autopilotJobs.leaseExpiresAt} <= ${now.toISOString()}::timestamptz`
          )
        )
      )
    )
    .returning();

  if (!claimed) {
    return jsonNoStore({ received: true, skipped: true, reason: 'not_claimable' });
  }

  const outcome = await executeAutopilotJob(db, claimed, now);
  return jsonNoStore({ received: true, jobId: claimed.id, outcome: outcome.status });
}
