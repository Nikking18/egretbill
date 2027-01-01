import { Redis } from '@upstash/redis';
import { getEntitlements } from '../entitlements';
import { sanitizeErrorForLog } from './http';
import { nextUtcMidnightIso, secondsUntilUtcMidnight, utcDay } from './ip';

export interface QuotaResult {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
  /** True when this was a re-download of the same invoice within the grace window (not counted). */
  retry: boolean;
}

export interface QuotaStore {
  /** Atomically check + increment. Returns [allowed (0|1), currentCount, wasRetry (0|1)]. */
  consume(countKey: string, idemKey: string, limit: number, ttlSeconds: number, idemTtlSeconds: number): Promise<[number, number, number]>;
  refund(countKey: string, idemKey: string): Promise<void>;
  peek(countKey: string): Promise<number>;
  touchIfExists?(idemKey: string, ttlSeconds: number): Promise<boolean>;
  markGrace?(idemKey: string, ttlSeconds: number): Promise<void>;
  refundGraceIfUnshared?(idemKey: string): Promise<boolean>;
}

/** Re-downloading the exact same invoice within this window doesn't use up another credit. */
export const RETRY_GRACE_SECONDS = 15 * 60;

/**
 * Single atomic Lua script, so two tabs clicking at the same millisecond can't both slip past the limit.
 * Marks retry-grace keys as 'shared' when reused so a failing concurrent render cannot delete the key
 * or refund a credit that another render already served.
 * KEYS[1] = daily counter, KEYS[2] = retry-grace key
 * ARGV[1] = limit, ARGV[2] = counter TTL, ARGV[3] = grace TTL
 */
const CONSUME_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  local ttl = redis.call('TTL', KEYS[2])
  if ttl > 0 then
    redis.call('SET', KEYS[2], 'shared', 'EX', ttl)
  else
    redis.call('SET', KEYS[2], 'shared', 'EX', tonumber(ARGV[3]))
  end
  local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
  return {1, cur, 1}
end
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current >= tonumber(ARGV[1]) then
  return {0, current, 0}
end
local nextCount = redis.call('INCR', KEYS[1])
if nextCount == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
elseif redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
redis.call('SET', KEYS[2], '1', 'EX', tonumber(ARGV[3]))
return {1, nextCount, 0}
`;

const REFUND_LUA = `
if redis.call('GET', KEYS[2]) == 'shared' then
  return 0
end
redis.call('DEL', KEYS[2])
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur > 0 then
  redis.call('DECR', KEYS[1])
end
return 1
`;

const TOUCH_IF_EXISTS_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  local ttl = redis.call('TTL', KEYS[1])
  if ttl > 0 then
    redis.call('SET', KEYS[1], 'shared', 'EX', ttl)
  else
    redis.call('SET', KEYS[1], 'shared', 'EX', tonumber(ARGV[1]))
  end
  return 1
end
return 0
`;

const MARK_GRACE_LUA = `
redis.call('SET', KEYS[1], '1', 'EX', tonumber(ARGV[1]), 'NX')
return 1
`;

const REFUND_GRACE_IF_UNSHARED_LUA = `
if redis.call('GET', KEYS[1]) == 'shared' then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

class UpstashQuotaStore implements QuotaStore {
  constructor(private redis: Redis) {}

  async consume(countKey: string, idemKey: string, limit: number, ttl: number, idemTtl: number): Promise<[number, number, number]> {
    const res = (await this.redis.eval(CONSUME_LUA, [countKey, idemKey], [String(limit), String(ttl), String(idemTtl)])) as number[];
    return [Number(res[0]), Number(res[1]), Number(res[2])];
  }

  async refund(countKey: string, idemKey: string): Promise<void> {
    await this.redis.eval(REFUND_LUA, [countKey, idemKey], []);
  }

  async peek(countKey: string): Promise<number> {
    const v = await this.redis.get<number | string>(countKey);
    return Number(v ?? 0);
  }

  async touchIfExists(idemKey: string, ttlSeconds: number): Promise<boolean> {
    const res = await this.redis.eval(TOUCH_IF_EXISTS_LUA, [idemKey], [String(ttlSeconds)]);
    return Number(res) === 1;
  }

  async markGrace(idemKey: string, ttlSeconds: number): Promise<void> {
    await this.redis.eval(MARK_GRACE_LUA, [idemKey], [String(ttlSeconds)]);
  }

  async refundGraceIfUnshared(idemKey: string): Promise<boolean> {
    const res = await this.redis.eval(REFUND_GRACE_IF_UNSHARED_LUA, [idemKey], []);
    return Number(res) === 1;
  }
}

const MAX_MEMORY_QUOTA_ENTRIES = 10_000;

/** In-memory fallback for local development (and best-effort if Upstash isn't configured yet). */
export class MemoryQuotaStore implements QuotaStore {
  private counts = new Map<string, { value: number; expiresAt: number }>();
  private idem = new Map<string, { expiresAt: number; shared: boolean }>();

  constructor(private now: () => number = () => Date.now()) {}

  private pruneIfLarge(nowMs: number): void {
    if (this.counts.size >= MAX_MEMORY_QUOTA_ENTRIES) {
      for (const [k, v] of this.counts) {
        if (v.expiresAt <= nowMs) this.counts.delete(k);
      }
    }
    if (this.idem.size >= MAX_MEMORY_QUOTA_ENTRIES) {
      for (const [k, v] of this.idem) {
        if (v.expiresAt <= nowMs) this.idem.delete(k);
      }
    }
  }

  private getAliveIdem(key: string, nowMs: number): { expiresAt: number; shared: boolean } | null {
    const entry = this.idem.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.idem.delete(key);
      return null;
    }
    return entry;
  }

  private count(key: string): number {
    const entry = this.counts.get(key);
    if (!entry) return 0;
    if (entry.expiresAt <= this.now()) {
      this.counts.delete(key);
      return 0;
    }
    return entry.value;
  }

  async consume(countKey: string, idemKey: string, limit: number, ttl: number, idemTtl: number): Promise<[number, number, number]> {
    const nowMs = this.now();
    this.pruneIfLarge(nowMs);
    const current = this.count(countKey);
    const aliveIdem = this.getAliveIdem(idemKey, nowMs);
    if (aliveIdem) {
      aliveIdem.shared = true;
      return [1, current, 1];
    }
    if (current >= limit) return [0, current, 0];

    const existing = this.counts.get(countKey);
    if (!existing) {
      if (this.counts.size >= MAX_MEMORY_QUOTA_ENTRIES) {
        for (const [k, v] of this.counts) {
          if (v.expiresAt <= nowMs) this.counts.delete(k);
        }
      }
      // Never evict active 24h quota entries: fail closed when saturated.
      if (this.counts.size >= MAX_MEMORY_QUOTA_ENTRIES) {
        return [0, limit, 0];
      }
    }
    // Prune expired idem entries and verify the new idemKey fits BEFORE incrementing counts
    // so refundable usage is never silently un-refundable.
    if (this.idem.size >= MAX_MEMORY_QUOTA_ENTRIES) {
      for (const [k, v] of this.idem) {
        if (v.expiresAt <= nowMs) this.idem.delete(k);
      }
    }
    if (this.idem.size >= MAX_MEMORY_QUOTA_ENTRIES) {
      return [0, limit, 0];
    }

    const expiresAt = existing && existing.expiresAt > nowMs ? existing.expiresAt : nowMs + ttl * 1000;
    this.counts.set(countKey, { value: current + 1, expiresAt });
    this.idem.set(idemKey, { expiresAt: nowMs + idemTtl * 1000, shared: false });
    return [1, current + 1, 0];
  }

  async refund(countKey: string, idemKey: string): Promise<void> {
    const nowMs = this.now();
    const aliveIdem = this.getAliveIdem(idemKey, nowMs);
    // Guard against untracked, expired, duplicate, or shared-concurrent refunds.
    if (!aliveIdem || aliveIdem.shared) {
      return;
    }
    this.idem.delete(idemKey);
    const entry = this.counts.get(countKey);
    if (!entry) return;
    if (entry.expiresAt <= nowMs) {
      this.counts.delete(countKey);
      return;
    }
    entry.value = Math.max(0, entry.value - 1);
  }

  async peek(countKey: string): Promise<number> {
    return this.count(countKey);
  }

  async touchIfExists(idemKey: string): Promise<boolean> {
    const aliveIdem = this.getAliveIdem(idemKey, this.now());
    if (!aliveIdem) return false;
    aliveIdem.shared = true;
    return true;
  }

  async markGrace(idemKey: string, ttlSeconds: number): Promise<void> {
    const nowMs = this.now();
    this.pruneIfLarge(nowMs);
    if (this.getAliveIdem(idemKey, nowMs)) return;
    // Grace is best-effort: never evict active entries if idem map is full.
    if (this.idem.size >= MAX_MEMORY_QUOTA_ENTRIES) {
      return;
    }
    this.idem.set(idemKey, { expiresAt: nowMs + ttlSeconds * 1000, shared: false });
  }

  async refundGraceIfUnshared(idemKey: string): Promise<boolean> {
    const aliveIdem = this.getAliveIdem(idemKey, this.now());
    if (aliveIdem?.shared) {
      return false;
    }
    this.idem.delete(idemKey);
    return true;
  }

  clear(): void {
    this.counts.clear();
    this.idem.clear();
  }
}

let store: QuotaStore | null = null;
const fallbackMemoryQuotaStore = new MemoryQuotaStore();
let warnedNoRedis = false;
let quotaFallbackCount = 0;
let lastQuotaFallbackLogMs = 0;
const QUOTA_FALLBACK_LOG_THROTTLE_MS = 60_000;

function recordQuotaFallback(op: 'consume' | 'refund' | 'peek', err: unknown): void {
  quotaFallbackCount += 1;
  const nowMs = Date.now();
  if (nowMs - lastQuotaFallbackLogMs >= QUOTA_FALLBACK_LOG_THROTTLE_MS) {
    lastQuotaFallbackLogMs = nowMs;
    console.error('[quota] redis_fallback:', {
      event: 'quota_redis_fallback',
      op,
      fallbackCount: quotaFallbackCount,
      error: sanitizeErrorForLog(err),
    });
  }
}

export function getQuotaFallbackStats(): { count: number } {
  return { count: quotaFallbackCount };
}

export function getQuotaStore(): QuotaStore {
  if (store) return store;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    store = new UpstashQuotaStore(new Redis({ url, token }));
  } else {
    if (process.env.NODE_ENV === 'production' && !warnedNoRedis) {
      warnedNoRedis = true;
      console.error('[quota] Upstash Redis is not configured; guest limits are per-server-instance only.');
    }
    store = new MemoryQuotaStore();
  }
  return store;
}

/** For tests. */
export function setQuotaStore(s: QuotaStore | null): void {
  store = s;
  fallbackMemoryQuotaStore.clear();
  if (s === null) {
    quotaFallbackCount = 0;
    lastQuotaFallbackLogMs = 0;
  }
}

const guestKeys = (ipHash: string, contentHash: string, day: string) => ({
  countKey: `quota:guest:pdf:${day}:${ipHash}`,
  idemKey: `quota:guest:idem:${day}:${ipHash}:${contentHash}`,
});

/** Consume one guest PDF credit for this network (2 per UTC day). */
export async function consumeGuestQuota(ipHash: string, contentHash: string, now: Date = new Date()): Promise<QuotaResult> {
  const limit = getEntitlements('guest').pdfLimit!.count;
  const resetsAt = nextUtcMidnightIso(now);
  const { countKey, idemKey } = guestKeys(ipHash, contentHash, utcDay(now));
  const ttl = secondsUntilUtcMidnight(now);

  try {
    const [allowed, used, retry] = await getQuotaStore().consume(
      countKey,
      idemKey,
      limit,
      ttl,
      RETRY_GRACE_SECONDS
    );
    return { allowed: allowed === 1, used, limit, remaining: Math.max(0, limit - used), resetsAt, retry: retry === 1 };
  } catch (err) {
    // Bounded per-instance fallback: enforce guest limits in memory when Redis is unavailable.
    recordQuotaFallback('consume', err);
    const [allowed, used, retry] = await fallbackMemoryQuotaStore.consume(
      countKey,
      idemKey,
      limit,
      ttl,
      RETRY_GRACE_SECONDS
    );
    return { allowed: allowed === 1, used, limit, remaining: Math.max(0, limit - used), resetsAt, retry: retry === 1 };
  }
}

/** Give a credit back (e.g. PDF rendering failed). */
export async function refundGuestQuota(ipHash: string, contentHash: string, now: Date = new Date()): Promise<void> {
  const { countKey, idemKey } = guestKeys(ipHash, contentHash, utcDay(now));
  try {
    await getQuotaStore().refund(countKey, idemKey);
  } catch (err) {
    recordQuotaFallback('refund', err);
    await fallbackMemoryQuotaStore.refund(countKey, idemKey);
  }
}

/** Read remaining guest credits without using one (for the UI badge). */
export async function peekGuestQuota(ipHash: string, now: Date = new Date()): Promise<Omit<QuotaResult, 'allowed' | 'retry'>> {
  const limit = getEntitlements('guest').pdfLimit!.count;
  const { countKey } = guestKeys(ipHash, '', utcDay(now));
  let used = 0;
  try {
    used = await getQuotaStore().peek(countKey);
  } catch (err) {
    recordQuotaFallback('peek', err);
    used = await fallbackMemoryQuotaStore.peek(countKey);
  }
  return { used, limit, remaining: Math.max(0, limit - used), resetsAt: nextUtcMidnightIso(now) };
}
