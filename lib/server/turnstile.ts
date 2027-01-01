import { sanitizeErrorForLog } from './http';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const EXPECTED_ACTION = 'guest_pdf';
const MAX_TOKEN_LENGTH = 2048;

let warnedMissingSecret = false;

export function isTurnstileConfigured(): boolean {
  return Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());
}

const DUMMY_TEST_SECRET_RE = /^[123]x000/i;

function extractHostname(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const host = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname
      .trim()
      .toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/**
 * Returns true when missing TURNSTILE_SECRET_KEY must fail closed
 * (Vercel production or preview deployments unless TURNSTILE_ALLOW_UNCONFIGURED=true,
 * or explicit strict production flag).
 * Keeps NODE_ENV === 'test' (without strict prod flags) and local dev working cleanly.
 */
export function isTurnstileStrictProduction(): boolean {
  const vercelEnv = process.env.VERCEL_ENV?.trim().toLowerCase();
  if (vercelEnv === 'production') {
    return true;
  }
  const strictFlag = (
    process.env.TURNSTILE_STRICT ??
    process.env.TURNSTILE_REQUIRED ??
    ''
  )
    .trim()
    .toLowerCase();
  if (strictFlag === 'true' || strictFlag === '1') {
    return true;
  }
  if (vercelEnv === 'preview') {
    return process.env.TURNSTILE_ALLOW_UNCONFIGURED?.trim().toLowerCase() !== 'true';
  }
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.VITEST !== 'true' &&
    vercelEnv !== 'development'
  ) {
    return true;
  }
  return false;
}

function getAllowedHostnames(): Set<string> {
  const raw = process.env.TURNSTILE_HOSTNAMES ?? '';
  const explicit = new Set(
    raw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
  if (explicit.size > 0) {
    return explicit;
  }

  if (isTurnstileStrictProduction()) {
    const canonical = new Set<string>(['www.egretbill.com', 'egretbill.com']);
    const appHost = extractHostname(process.env.NEXT_PUBLIC_APP_URL);
    if (appHost) canonical.add(appHost);
    const prodHost = extractHostname(process.env.VERCEL_PROJECT_PRODUCTION_URL);
    if (prodHost) canonical.add(prodHost);

    if (process.env.VERCEL_ENV?.trim().toLowerCase() === 'preview') {
      const vercelHost = extractHostname(process.env.VERCEL_URL);
      if (vercelHost) canonical.add(vercelHost);
      const branchHost = extractHostname(process.env.VERCEL_BRANCH_URL);
      if (branchHost) canonical.add(branchHost);
    }
    return canonical;
  }

  return explicit;
}

interface TurnstileVerifyResponse {
  success?: boolean;
  hostname?: string;
  action?: string;
  'error-codes'?: string[];
}

/**
 * Verify a Cloudflare Turnstile token server-side via canonical Siteverify.
 * - Fails closed when TURNSTILE_SECRET_KEY is missing in strict production
 *   (VERCEL_ENV === 'production' or TURNSTILE_STRICT=true / TURNSTILE_REQUIRED=true).
 * - In local dev and unit tests (without strict prod flags), skips verification when unconfigured.
 * - When TURNSTILE_HOSTNAMES is configured (Production), verifies the hostname matches our allowlist
 *   so localhost tokens can never be replayed against production.
 * - Fails closed on missing/oversized tokens, non-2xx responses, invalid action, or verification errors.
 */
export async function verifyTurnstile(
  token: string | undefined,
  remoteIp?: string
): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    if (isTurnstileStrictProduction()) {
      console.error(
        '[turnstile] TURNSTILE_SECRET_KEY is not set in production; failing closed.'
      );
      return false;
    }
    if (process.env.NODE_ENV === 'production' && !warnedMissingSecret) {
      warnedMissingSecret = true;
      console.error('[turnstile] TURNSTILE_SECRET_KEY is not set; bot protection is disabled.');
    }
    return true;
  }

  if (isTurnstileStrictProduction() && DUMMY_TEST_SECRET_RE.test(secret)) {
    console.error(
      '[turnstile] Dummy Cloudflare test secret key rejected in strict mode; failing closed.'
    );
    return false;
  }

  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return false;
  }

  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp && remoteIp !== '0.0.0.0' && !remoteIp.includes('/')) {
      body.set('remoteip', remoteIp);
    }

    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) {
      console.error(`[turnstile] siteverify returned HTTP ${res.status}`);
      return false;
    }

    const data = (await res.json()) as TurnstileVerifyResponse;
    if (data.success !== true) {
      return false;
    }

    if (data.action !== EXPECTED_ACTION) {
      console.warn(`[turnstile] unexpected action "${data.action ?? ''}"`);
      return false;
    }

    const allowedHostnames = getAllowedHostnames();
    if (allowedHostnames.size > 0) {
      const actualHost = (data.hostname || '').trim().toLowerCase();
      if (!actualHost || !allowedHostnames.has(actualHost)) {
        console.warn(`[turnstile] rejected token for unapproved hostname "${actualHost}"`);
        return false;
      }
    }

    return true;
  } catch (err) {
    console.error('[turnstile] verification request failed:', sanitizeErrorForLog(err));
    return false;
  }
}
