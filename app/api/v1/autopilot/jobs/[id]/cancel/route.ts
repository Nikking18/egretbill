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
    if (res.alreadyExecuted) {
      return jsonNoStore(
        {
          cancelled: false,
          alreadyExecuted: true,
          job: res.job,
          message: 'This email was already sent after the 10-minute cancel window closed.',
        },
        409
      );
    }

    return jsonNoStore({
      cancelled: true,
      alreadyExecuted: false,
      job: res.job,
      message: 'Scheduled send cancelled before delivery.',
    });
  } catch (err) {
    return handleApiError(err);
  }
}
