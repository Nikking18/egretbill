import { toNextJsHandler } from 'better-auth/next-js';
import { getAuth } from '../../../../lib/auth';
import { ensureDbReady } from '../../../../lib/server/db';
import {
  handleApiError,
  jsonNoStore,
  readRequestTextWithLimit,
} from '../../../../lib/server/http';
import { isClerkServerConfigured } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_AUTH_BODY_BYTES = 64_000;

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
