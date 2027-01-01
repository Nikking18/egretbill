import { Redis } from '@upstash/redis';
import { ApiError, sanitizeErrorForLog } from './http';
import { clientIp, dailyIpHash } from './ip';

export interface RateLimitStore {
  increment(
    key: string,
    windowSeconds: number
  ): Promise<{ count: number; retryAfterSeconds: number }>;
}

const FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  return {current, tonumber(ARGV[1])}
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

class UpstashRateLimitStore implements RateLimitStore {
  constructor(private redis: Redis) {}

  async increment(
    key: string,
    windowSeconds: number
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const res = (await this.redis.eval(
      FIXED_WINDOW_LUA,
      [key],
      [String(windowSeconds)]
    )) as number[];
    return {
      count: Number(res[0] ?? 1),
      retryAfterSeconds: Math.max(1, Number(res[1] ?? windowSeconds)),
    };
  }
}

const MAX_MEMORY_RATE_LIMIT_ENTRIES = 10_000;

export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, { count: number; expiresAt: number }>();
  private onceBuckets = new Map<string, { count: number; expiresAt: number }>();

  constructor(private now: () => number = () => Date.now()) {}

  private pruneExpired(
    map: Map<string, { count: number; expiresAt: number }>,
    nowMs: number
  ) {
    for (const [k, v] of map) {
      if (v.expiresAt <= nowMs) {
        map.delete(k);
      }
    }
  }

  async increment(
    key: string,
    windowSeconds: number
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = this.now();
    const map = key.startsWith('once:') ? this.onceBuckets : this.buckets;
    const existing = map.get(key);
    if (existing && existing.expiresAt > nowMs) {
      existing.count += 1;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.expiresAt - nowMs) / 1000)
      );
      return { count: existing.count, retryAfterSeconds };
    }
    if (existing) {
      map.delete(key);
    }

    if (map.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
      this.pruneExpired(map, nowMs);
    }
    // Never evict active (expiresAt > nowMs) buckets or single-use keys: fail closed at cap.
    if (map.size >= MAX_MEMORY_RATE_LIMIT_ENTRIES) {
      return {
        count: Number.MAX_SAFE_INTEGER,
        retryAfterSeconds: Math.max(1, windowSeconds),
      };
    }

    const expiresAt = nowMs + windowSeconds * 1000;
    map.set(key, { count: 1, expiresAt });
    return { count: 1, retryAfterSeconds: Math.max(1, windowSeconds) };
  }

  clear() {
    this.buckets.clear();
    this.onceBuckets.clear();
  }
}

let store: RateLimitStore | null = null;
let warnedNoRedis = false;
const fallbackMemoryStore = new MemoryRateLimitStore();
let rateLimitFallbackCount = 0;
let lastRateLimitFallbackLogMs = 0;
const FALLBACK_LOG_THROTTLE_MS = 60_000;

function recordRateLimitFallback(op: 'enforceRateLimit' | 'claimOnce', err: unknown): void {
  rateLimitFallbackCount += 1;
  const nowMs = Date.now();
  if (nowMs - lastRateLimitFallbackLogMs >= FALLBACK_LOG_THROTTLE_MS) {
    lastRateLimitFallbackLogMs = nowMs;
    console.error('[rateLimit] store error, falling back to memory store:', {
      event: 'rate_limit_redis_fallback',
      op,
      fallbackCount: rateLimitFallbackCount,
      error: sanitizeErrorForLog(err),
    });
  }
}

export function getRateLimitFallbackStats(): { count: number } {
  return { count: rateLimitFallbackCount };
}

export function getRateLimitStore(): RateLimitStore {
  if (store) return store;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    store = new UpstashRateLimitStore(new Redis({ url, token }));
  } else {
    if (process.env.NODE_ENV === 'production' && !warnedNoRedis) {
      warnedNoRedis = true;
      console.error('[rateLimit] Upstash Redis is not configured; using per-instance memory store.');
    }
    store = new MemoryRateLimitStore();
  }
  return store;
}

export function setRateLimitStoreForTests(s: RateLimitStore | null): void {
  store = s;
}

export function resetRateLimitStoreForTests(): void {
  fallbackMemoryStore.clear();
  rateLimitFallbackCount = 0;
  lastRateLimitFallbackLogMs = 0;
  if (store instanceof MemoryRateLimitStore) {
    store.clear();
  } else {
    store = new MemoryRateLimitStore();
  }
}

export function ipRateLimitIdentifier(req: Request): string {
  return dailyIpHash(clientIp(req.headers));
}

export interface RateLimitCheckResult {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export async function enforceRateLimit(opts: {
  key: string;
  limit: number;
  windowSeconds: number;
  req?: Request;
}): Promise<RateLimitCheckResult> {
  const { key, limit, windowSeconds } = opts;
  const namespacedKey = `rl:${key}`;

  let count = 0;
  let retryAfterSeconds = windowSeconds;
  try {
    const res = await getRateLimitStore().increment(namespacedKey, windowSeconds);
    count = res.count;
    retryAfterSeconds = res.retryAfterSeconds;
  } catch (err) {
    recordRateLimitFallback('enforceRateLimit', err);
    const res = await fallbackMemoryStore.increment(namespacedKey, windowSeconds);
    count = res.count;
    retryAfterSeconds = res.retryAfterSeconds;
  }

  if (count > limit) {
    throw new ApiError(
      429,
      'quota',
      'Too many requests. Please wait a moment and try again.',
      {
        retryAfter: retryAfterSeconds,
        limit,
        windowSeconds,
      }
    );
  }

  return {
    allowed: true,
    count,
    limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds,
  };
}

/**
 * Atomically claims a single-use key within `windowSeconds` (returns true only on the first call).
 * Used for webhook replay deduplication (e.g. Svix svix-id) and view-tracking write cooldowns.
 * Falls back to an in-memory single-instance store if the backing store errors so legitimate
 * traffic is never dropped while still deduplicating within the instance.
 */
export async function claimOnce(key: string, windowSeconds: number): Promise<boolean> {
  try {
    const res = await getRateLimitStore().increment(`once:${key}`, windowSeconds);
    return res.count === 1;
  } catch (err) {
    recordRateLimitFallback('claimOnce', err);
    const res = await fallbackMemoryStore.increment(`once:${key}`, windowSeconds);
    return res.count === 1;
  }
}
