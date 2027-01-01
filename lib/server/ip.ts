import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

function nonEmptyHeader(headers: Headers, name: string): string {
  const raw = headers.get(name);
  return raw ? raw.trim() : '';
}

/**
 * Read the visitor's IP from headers set by the hosting edge.
 * On Vercel (`VERCEL === '1'`), `x-vercel-forwarded-for` and `x-real-ip` are set by Vercel's edge
 * and cannot be spoofed by the client, while `x-forwarded-for` is ignored.
 */
export function clientIp(headers: Headers): string {
  const isVercelEdge = process.env.VERCEL === '1';
  const allowTestVercelHeader =
    process.env.NODE_ENV !== 'production' && process.env.VERCEL !== '0';

  const vercelHeader =
    isVercelEdge || allowTestVercelHeader
      ? nonEmptyHeader(headers, 'x-vercel-forwarded-for')
      : '';
  const realIpHeader = nonEmptyHeader(headers, 'x-real-ip');
  const forwardedHeader = isVercelEdge ? '' : nonEmptyHeader(headers, 'x-forwarded-for');

  let candidate = '';
  if (vercelHeader) {
    candidate = vercelHeader.split(',')[0]?.trim() ?? '';
  } else if (
    realIpHeader &&
    (isVercelEdge ||
      process.env.TRUST_X_REAL_IP === 'true' ||
      process.env.NODE_ENV !== 'production')
  ) {
    candidate = realIpHeader.split(',')[0]?.trim() ?? '';
  } else if (forwardedHeader) {
    const hops = forwardedHeader
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const trustedHops = Number(process.env.TRUSTED_PROXY_HOPS ?? 0);
    if (Number.isInteger(trustedHops) && trustedHops > 0 && hops.length >= trustedHops) {
      candidate = hops[hops.length - trustedHops] ?? '';
    } else if (process.env.NODE_ENV !== 'production') {
      candidate = hops[0] ?? '';
    }
  }

  return normalizeIp(candidate || '0.0.0.0');
}

/** Expand a (possibly compressed) IPv6 address into 8 hextets. Returns null if invalid. */
function expandIPv6(ip: string): string[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) addr = addr.slice(0, zone);

  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4 or 64:ff9b::1.2.3.4)
  const v4Tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (v4Tail) {
    const parts = v4Tail[1].split('.').map(Number);
    if (parts.some((p) => p > 255)) return null;
    const hex1 = ((parts[0] << 8) | parts[1]).toString(16);
    const hex2 = ((parts[2] << 8) | parts[3]).toString(16);
    addr = addr.slice(0, -v4Tail[1].length) + `${hex1}:${hex2}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

/**
 * Normalize an IP for rate limiting:
 * - IPv4 kept as-is (/32)
 * - IPv4-mapped IPv6 (::ffff:a.b.c.d) converted to plain IPv4
 * - IPv6 collapsed to its /64 network, because devices rotate the last 64 bits for privacy
 */
export function normalizeIp(ip: string): string {
  let trimmed = ip.trim();
  if (!trimmed) return '0.0.0.0';

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return '0.0.0.0';
    const suffix = trimmed.slice(closeIdx + 1);
    if (suffix && !/^:\d{1,5}$/.test(suffix)) return '0.0.0.0';
    trimmed = trimmed.slice(1, closeIdx);
  } else {
    const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(trimmed);
    if (v4WithPort) {
      if (Number(v4WithPort[2]) > 65535) return '0.0.0.0';
      trimmed = v4WithPort[1];
    }
  }

  if (isIP(trimmed) === 4) return trimmed;

  const groups = expandIPv6(trimmed);
  if (!groups) return '0.0.0.0';

  // IPv4-mapped
  if (groups.slice(0, 5).every((g) => g === '0000') && groups[5] === 'ffff') {
    const a = parseInt(groups[6], 16);
    const b = parseInt(groups[7], 16);
    const mapped = `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    return isIP(mapped) === 4 ? mapped : '0.0.0.0';
  }

  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** Current UTC day as YYYY-MM-DD. */
export function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Seconds until the next UTC midnight (when guest limits reset). */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export function nextUtcMidnightIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

const TEST_PEPPER = 'test-only-ip-pepper-do-not-use-in-production';
let ephemeralDevPepper: string | null = null;

function pepper(): string {
  const p = process.env.IP_HASH_PEPPER?.trim();
  if (p && p.length >= 16) return p;

  const forceStrict = process.env.IP_HASH_STRICT === 'true';
  if (
    !forceStrict &&
    process.env.NODE_ENV === 'test' &&
    process.env.VITEST === 'true' &&
    !process.env.VERCEL_ENV
  ) {
    return TEST_PEPPER;
  }
  if (!forceStrict && process.env.NODE_ENV === 'development' && !process.env.VERCEL_ENV) {
    if (!ephemeralDevPepper) {
      ephemeralDevPepper = randomBytes(32).toString('hex');
    }
    return ephemeralDevPepper;
  }

  throw new Error(
    'IP_HASH_PEPPER must be set to a random secret of at least 16 characters.'
  );
}

/**
 * Privacy-preserving, daily-rotating fingerprint of a network address.
 * Raw IPs are never stored; because the date is part of the key, hashes from different days can't be linked.
 */
export function dailyIpHash(normalizedIp: string, day: string = utcDay()): string {
  return createHmac('sha256', `${pepper()}:${day}`).update(normalizedIp).digest('hex').slice(0, 32);
}

/**
 * Privacy-preserving persistent fingerprint used strictly to enforce
 * one 7-day free trial per network IP without storing raw IP addresses.
 */
export function trialIpHash(normalizedIp: string): string {
  return createHmac('sha256', `${pepper()}:trial-v1`).update(normalizedIp).digest('hex').slice(0, 32);
}
