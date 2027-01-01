import { cancelQueuedAutopilotJob } from '../../../../../../../lib/server/autopilotJobs';
import { getDb } from '../../../../../../../lib/server/db';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
} from '../../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:send');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Autopilot features require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `autopilot-job-cancel:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });
    const { id } = await context.params;
    const jobId = parseUuidParam(id);

    const db = getDb();
    const res = await cancelQueuedAutopilotJob(db, {
      organizationId: ctx.organization.id,
      jobId,
      actorUserId: ctx.user.id,
      actorRole: ctx.role,
    });

    if (!res.job) {
      throw new ApiError(404, 'not_found', 'Scheduled autopilot job not found.');
    }
    if (!res.cancelled) {
      const messageByReason = {
        already_sent:
          'This email was already sent after the 10-minute cancel window closed.',
        in_progress:
          'This scheduled email is currently being sent and can no longer be cancelled.',
        dead_letter:
          'This scheduled email failed to send and was not delivered.',
        cancelled: 'Scheduled send cancelled before delivery.',
        not_found: 'Scheduled autopilot job not found.',
      } as const;
      return jsonNoStore(
        {
          cancelled: false,
          alreadyExecuted: res.alreadyExecuted,
          status: res.job.status,
          reason: res.reason,
          job: res.job,
          message: messageByReason[res.reason],
        },
        409
      );
    }

    return jsonNoStore({
      cancelled: true,
      alreadyExecuted: false,
      status: res.job.status,
      reason: res.reason,
      job: res.job,
      message: 'Scheduled send cancelled before delivery.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
