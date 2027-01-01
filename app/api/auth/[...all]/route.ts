import { toNextJsHandler } from 'better-auth/next-js';
import { getAuth } from '../../../../lib/auth';
import { ensureDbReady } from '../../../../lib/server/db';
import {
  handleApiError,
  jsonNoStore,
  readRequestTextWithLimit,
} from '../../../../lib/server/http';
import {
  clientIp,
  dailyIpHash,
  normalizeIp,
} from '../../../../lib/server/ip';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { isClerkServerConfigured } from '../../../../lib/server/session';
import { isTurnstileStrictProduction } from '../../../../lib/server/turnstile';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_AUTH_BODY_BYTES = 64_000;
const DUMMY_TURNSTILE_SECRET_RE = /^[123]x000/i;

function getTrustedIp(req: Request): string {
  if (process.env.VERCEL === '1' || process.env.TRUST_X_REAL_IP === 'true') {
    return clientIp(req.headers);
  }
  const customHeader = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (customHeader) {
    try {
      const raw = req.headers.get(customHeader)?.trim() ?? '';
      const candidate = raw.split(',')[0]?.trim() ?? '';
      return normalizeIp(candidate || '0.0.0.0');
    } catch {
      return '0.0.0.0';
    }
  }
  return clientIp(req.headers);
}

function isBlockedOrganizationAuthRoute(req: Request): boolean {
  try {
    const pathname = new URL(req.url).pathname;
    return (
      pathname === '/api/auth/organization' ||
      pathname.startsWith('/api/auth/organization/')
    );
  } catch {
    return true;
  }
}

export async function GET(req: Request) {
  try {
    if (isClerkServerConfigured() || isBlockedOrganizationAuthRoute(req)) {
      return jsonNoStore({ error: 'not_found', message: 'Not found.' }, 404);
    }
    const pathname = new URL(req.url).pathname;
    const isGetSession = pathname === '/api/auth/get-session';
    await enforceRateLimit({
      key: `${isGetSession ? 'auth-session' : 'auth-get'}:${dailyIpHash(getTrustedIp(req))}`,
      limit: isGetSession ? 240 : 60,
      windowSeconds: 60,
      req,
    });
    await ensureDbReady();
    return await toNextJsHandler(getAuth()).GET(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request) {
  try {
    if (isClerkServerConfigured() || isBlockedOrganizationAuthRoute(req)) {
      return jsonNoStore({ error: 'not_found', message: 'Not found.' }, 404);
    }
    const pathname = new URL(req.url).pathname;
    const isMagicLink = pathname === '/api/auth/sign-in/magic-link';
    await enforceRateLimit({
      key: `${isMagicLink ? 'auth-magic' : 'auth-post'}:${dailyIpHash(getTrustedIp(req))}`,
      limit: isMagicLink ? 15 : 30,
      windowSeconds: 60,
      req,
    });
    if (isMagicLink && isTurnstileStrictProduction()) {
      const secret = process.env.TURNSTILE_SECRET_KEY?.trim() ?? '';
      if (!secret || DUMMY_TURNSTILE_SECRET_RE.test(secret)) {
        return jsonNoStore(
          { error: 'service_unavailable', message: 'Bot verification is not configured.' },
          503
        );
      }
    }
    const rawBody = await readRequestTextWithLimit(req, MAX_AUTH_BODY_BYTES);
    await ensureDbReady();
    const forwardHeaders = new Headers(req.headers);
    forwardHeaders.delete('content-length');
    const boundedReq = new Request(req.url, {
      method: 'POST',
      headers: forwardHeaders,
      body: rawBody,
    });
    return await toNextJsHandler(getAuth()).POST(boundedReq);
  } catch (err) {
    return handleApiError(err);
  }
}
