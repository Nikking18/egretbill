import { getEntitlements } from '../../../../../lib/entitlements';
import { ensureDbReady } from '../../../../../lib/server/db';
import {
  ConvertTimeEntriesSchema,
  convertTimeEntriesToInvoice,
} from '../../../../../lib/server/timeTracking';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).timeTracking) {
      throw new ApiError(403, 'plan_required', 'Time Tracker requires a Pro or Business plan.');
    }

    await enforceRateLimit({
      key: `time-convert:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const input = await parseJsonBody(req, ConvertTimeEntriesSchema, 16_000);
    const db = await ensureDbReady();
    const created = await convertTimeEntriesToInvoice(db, ctx, input.entryIds, input.groupBy);

    return jsonNoStore(
      {
        ok: true,
        invoiceId: created.invoiceId,
        invoiceNumber: created.invoiceNumber,
      },
      201
    );
  } catch (err) {
    return handleApiError(err);
  }
}
