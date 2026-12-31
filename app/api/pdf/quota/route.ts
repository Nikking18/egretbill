import { getEntitlements } from '../../../../lib/entitlements';
import { handleApiError, jsonNoStore } from '../../../../lib/server/http';
import { clientIp, dailyIpHash } from '../../../../lib/server/ip';
import {
  nextUtcMonthIso,
  peekFreeMonthlyUsed,
} from '../../../../lib/server/monthlyQuota';
import { peekGuestQuota } from '../../../../lib/server/quota';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../lib/server/rateLimit';
import { getOptionalOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Reports remaining PDF exports for the visitor or signed-in workspace without consuming one. */
export async function GET(req: Request) {
  try {
    await enforceRateLimit({
      key: `pdf:quota:${ipRateLimitIdentifier(req)}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const ctx = await getOptionalOrgContext(req);

    if (!ctx) {
      const ipHash = dailyIpHash(clientIp(req.headers));
      const quota = await peekGuestQuota(ipHash);
      return jsonNoStore({
        authenticated: false,
        plan: 'guest',
        trial: null,
        quota: {
          limit: quota.limit,
          used: quota.used,
          remaining: quota.remaining,
          period: 'day' as const,
          resetsAt: quota.resetsAt,
        },
      });
    }

    if (ctx.effectivePlan === 'free') {
      const limit = getEntitlements('free').pdfLimit!.count;
      const used = await peekFreeMonthlyUsed(ctx.organization.id);
      return jsonNoStore({
        authenticated: true,
        plan: 'free',
        trial: ctx.trial,
        quota: {
          limit,
          used,
          remaining: Math.max(0, limit - used),
          period: 'month' as const,
          resetsAt: nextUtcMonthIso(),
        },
      });
    }

    return jsonNoStore({
      authenticated: true,
      plan: ctx.effectivePlan,
      trial: ctx.trial,
      quota: null,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
