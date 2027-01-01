import { and, eq, lte, or, sql } from 'drizzle-orm';
import {
  AUTOPILOT_JOB_LEASE_MS,
  executeAutopilotJob,
} from '../../../../../lib/server/autopilotJobs';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  handleApiError,
  isUuid,
  jsonNoStore,
  readRequestTextWithLimit,
  resolveAppOrigin,
} from '../../../../../lib/server/http';
import {
  hasQStashSigningKeys,
  verifyQStashSignature,
} from '../../../../../lib/server/qstash';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_QSTASH_WEBHOOK_BYTES = 16_384;

export async function POST(req: Request) {
  try {
    await enforceRateLimit({
      key: `wh:qstash:${ipRateLimitIdentifier(req)}`,
      limit: 300,
      windowSeconds: 60,
      req,
    });
  } catch (err) {
    return handleApiError(err);
  }

  let rawBody: string;
  try {
    rawBody = await readRequestTextWithLimit(
      req,
      MAX_QSTASH_WEBHOOK_BYTES,
      'Webhook payload is too large.'
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return handleApiError(err);
    }
    return jsonNoStore({ error: 'invalid_body' }, 400);
  }

  const allowUnsignedTest =
    process.env.NODE_ENV === 'test' &&
    process.env.ALLOW_UNSIGNED_TEST_WEBHOOKS === 'true' &&
    !process.env.VERCEL_ENV;

  if (!hasQStashSigningKeys()) {
    if (!allowUnsignedTest) {
      return jsonNoStore({ error: 'qstash_not_configured' }, 503);
    }
  } else {
    const signatureHeader = req.headers.get('upstash-signature');
    const origin = resolveAppOrigin(req);
    const expectedUrl = `${origin}/api/webhooks/qstash/autopilot-worker`;
    const valid = verifyQStashSignature({
      rawBody,
      signatureHeader,
      expectedUrl,
    });
    if (!valid) {
      return jsonNoStore({ error: 'invalid_signature' }, 401);
    }
  }

  if (process.env.AUTOPILOT_GLOBAL_KILL === 'true') {
    return jsonNoStore({ skipped: true, reason: 'kill_switch' }, 200);
  }

  let parsed: { jobId?: unknown; organizationId?: unknown };
  try {
    const rawParsed = JSON.parse(rawBody) as unknown;
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      return jsonNoStore({ error: 'invalid_json' }, 400);
    }
    parsed = rawParsed as { jobId?: unknown; organizationId?: unknown };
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

  const organizationId =
    typeof parsed.organizationId === 'string' ? parsed.organizationId.trim() : '';
  if (!organizationId || organizationId.length > 128) {
    return jsonNoStore({ error: 'missing_organization_id' }, 400);
  }

  try {
    const db = await ensureDbReady();
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + AUTOPILOT_JOB_LEASE_MS);
    const eligibleAt = new Date(now.getTime() + 5_000);

    // Atomically claim the specific job only if due/queued or lease expired and org matches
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
          eq(schema.autopilotJobs.organizationId, organizationId),
          or(
            and(
              eq(schema.autopilotJobs.status, 'queued'),
              lte(schema.autopilotJobs.scheduledFor, eligibleAt)
            ),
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
  } catch (err) {
    return handleApiError(err);
  }
}
