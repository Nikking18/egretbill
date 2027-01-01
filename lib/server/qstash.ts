import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from './http';
import { sanitizeSafeUrl } from './schemas';
import { sanitizeErrorForLog } from './webhooks';

export type QStashFetchImpl = typeof fetch;

let customQStashFetchForTests: QStashFetchImpl | null = null;

/** Test-only hook to intercept Upstash QStash REST calls without live network access. */
export function setQStashFetchForTests(fn: QStashFetchImpl | null): void {
  customQStashFetchForTests = fn;
}

function getQStashFetch(): QStashFetchImpl {
  return customQStashFetchForTests ?? fetch;
}

function getQStashBaseUrl(): string {
  const raw = (process.env.QSTASH_URL?.trim() || 'https://qstash.upstash.io').replace(/\/+$/, '');
  const strictProd =
    process.env.NODE_ENV === 'production' && process.env.VITEST !== 'true';
  const safe = sanitizeSafeUrl(raw, strictProd ? ['https:'] : ['https:', 'http:'], {
    rejectPrivateHosts: strictProd,
  });
  if (!safe) {
    throw new ApiError(503, 'service_unavailable', 'Invalid QSTASH_URL configuration.');
  }
  return safe.replace(/\/+$/, '');
}

export function hasQStashSigningKeys(): boolean {
  return Boolean(
    process.env.QSTASH_CURRENT_SIGNING_KEY?.trim() ||
      process.env.QSTASH_NEXT_SIGNING_KEY?.trim()
  );
}

export function isQStashConfigured(): boolean {
  return Boolean(process.env.QSTASH_TOKEN?.trim() && hasQStashSigningKeys());
}

export async function publishDelayedJob(input: {
  destinationUrl: string;
  body: Record<string, unknown>;
  delaySeconds: number;
  deduplicationId?: string;
}): Promise<{ messageId: string }> {
  const token = process.env.QSTASH_TOKEN?.trim();
  if (!token) {
    throw new ApiError(
      503,
      'service_unavailable',
      'Upstash QStash is not configured. Add QSTASH_TOKEN to enable delayed 10-minute cancel-before-send delivery.'
    );
  }
  const strictProd =
    process.env.NODE_ENV === 'production' && process.env.VITEST !== 'true';
  const safeDestinationUrl = sanitizeSafeUrl(
    input.destinationUrl,
    strictProd ? ['https:'] : ['https:', 'http:'],
    { rejectPrivateHosts: strictProd }
  );
  if (!safeDestinationUrl) {
    throw new ApiError(400, 'validation_error', 'Invalid QStash destination URL.');
  }
  const safeDelay = Math.max(0, Math.min(7 * 86_400, Math.round(input.delaySeconds)));
  const url = `${getQStashBaseUrl()}/v2/publish/${safeDestinationUrl}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(safeDelay > 0 ? { 'Upstash-Delay': `${safeDelay}s` } : {}),
    ...(input.deduplicationId ? { 'Upstash-Deduplication-Id': input.deduplicationId } : {}),
  };

  let res: Response;
  try {
    res = await getQStashFetch()(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(input.body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error('[qstash] publish network error:', sanitizeErrorForLog(err));
    throw new ApiError(503, 'service_unavailable', 'Unable to reach Upstash QStash right now.');
  }

  if (!res.ok) {
    throw new ApiError(503, 'service_unavailable', `QStash publish failed (${res.status}).`);
  }
  const json = (await res.json().catch(() => ({}))) as { messageId?: string };
  if (!json.messageId) {
    throw new ApiError(503, 'service_unavailable', 'QStash publish response missing messageId.');
  }
  return { messageId: json.messageId };
}

export async function cancelQStashMessage(messageId: string): Promise<{ cancelled: boolean }> {
  const token = process.env.QSTASH_TOKEN?.trim();
  if (!token || !messageId.trim()) {
    return { cancelled: false };
  }
  const url = `${getQStashBaseUrl()}/v2/messages/${encodeURIComponent(messageId.trim())}`;
  try {
    const res = await getQStashFetch()(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200 || res.status === 202 || res.status === 204 || res.status === 404) {
      return { cancelled: true };
    }
    return { cancelled: false };
  } catch (err) {
    console.error('[qstash] cancel error:', sanitizeErrorForLog(err));
    return { cancelled: false };
  }
}

function base64UrlDecodeToBuffer(segment: string): Buffer {
  const normalized = segment.replaceAll('-', '+').replaceAll('_', '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Pure Node HS256 JWT verifier for Upstash QStash `Upstash-Signature` header.
 * Supports seamless key rotation via `currentSigningKey` and `nextSigningKey`.
 */
export function verifyQStashSignature(params: {
  rawBody: string;
  signatureHeader: string | null | undefined;
  expectedUrl: string;
  currentSigningKey?: string;
  nextSigningKey?: string;
  nowSeconds?: number;
}): boolean {
  const token = params.signatureHeader?.trim();
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;

  const keys = [
    params.currentSigningKey ?? process.env.QSTASH_CURRENT_SIGNING_KEY,
    params.nextSigningKey ?? process.env.QSTASH_NEXT_SIGNING_KEY,
  ]
    .map((k) => k?.trim())
    .filter((k): k is string => Boolean(k));

  if (keys.length === 0) return false;

  const signingInput = `${headerB64}.${payloadB64}`;
  const actualSig = base64UrlDecodeToBuffer(sigB64);

  let sigValid = false;
  for (const secret of keys) {
    const expectedSig = createHmac('sha256', secret).update(signingInput, 'utf8').digest();
    if (expectedSig.length === actualSig.length && timingSafeEqual(expectedSig, actualSig)) {
      sigValid = true;
      break;
    }
  }
  if (!sigValid) return false;

  let header: { alg?: unknown };
  let payload: { iss?: unknown; sub?: unknown; exp?: unknown; nbf?: unknown; body?: unknown };
  try {
    header = JSON.parse(base64UrlDecodeToBuffer(headerB64).toString('utf8'));
    payload = JSON.parse(base64UrlDecodeToBuffer(payloadB64).toString('utf8'));
  } catch {
    return false;
  }

  if (!header || typeof header !== 'object' || Array.isArray(header)) return false;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (header.alg !== 'HS256') return false;
  if (payload.iss !== 'Upstash') return false;
  if (payload.sub !== params.expectedUrl) return false;

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > nowSec + 10)
  ) {
    return false;
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    return false;
  }

  if (typeof payload.body === 'string') {
    const rawHashB64Url = base64UrlEncode(
      createHash('sha256').update(params.rawBody, 'utf8').digest()
    );
    const a = Buffer.from(rawHashB64Url, 'utf8');
    const b = Buffer.from(payload.body, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  } else {
    return false;
  }

  return true;
}
