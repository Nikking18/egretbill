import { getDb, type DbOrTx } from './db';
import * as schema from './db/schema';
import { clientIp, dailyIpHash } from './ip';

export type AuditActorType = 'user' | 'system' | 'webhook' | 'admin';

export interface WriteAuditLogInput {
  organizationId: string | null;
  actorUserId?: string | null;
  actorType?: AuditActorType;
  actorRole?: string;
  action: string;
  entityType: string;
  entityId: string;
  diff?: Record<string, unknown> | null;
  req?: Request;
}

const SENSITIVE_KEY_RE =
  /(secret|token|password|authorization|cookie|api[-_]?key|magic[-_]?link|webhook[-_]?key|signature|cvv|routing|account[-_]?number|plaid[-_]?access|ciphertext|blind[-_]?index|w9[-_]?|iban|bank[-_]?account|tax[-_]?id|stripe|(?:raw|email|html|text)[-_]?body|raw[-_]?email|(?:pre)?signed[-_]?url|download[-_]?url|confirmation[-_]?url|verify[-_]?url|statement[-_]?url|(?:^|[^a-zA-Z0-9])(?:pan|tin|ssn|ein|w9|dek|body)(?:$|[^a-zA-Z0-9]))/i;
// Case-sensitive camelCase detection: catches panNumber/cardPan/w9Form/vendorTin/encryptedDek without matching company/continue/panel/japan/expanded.
const CAMEL_PAN_KEY_RE =
  /(?:^|[^a-zA-Z0-9])(?:pan|tin|ssn|ein|w9|dek)[A-Z0-9]|[a-z0-9](?:Pan|PAN|Tin|TIN|Ssn|SSN|Ein|EIN|W9|Dek|DEK)(?:$|[^a-zA-Z0-9]|[A-Z])/;

export function isSensitiveAuditKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || CAMEL_PAN_KEY_RE.test(key);
}

function scrubSensitiveString(raw: string): string {
  const scrubbed = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(
      /([?&](?:token|sig|signature|code|api_key|apikey|access_token|secret|password|X-Amz-Signature)=)[^&\s#]+/gi,
      '$1[REDACTED]'
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED]');
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 500)}…` : scrubbed;
}

const EMAIL_KEY_RE = /^(?:.*[-_])?email$|^email$|^(?:client|actor|sender|replyTo|from|to)(?:Email|Address)$/i;
const MAX_AUDIT_OBJECT_KEYS = 100;

/**
 * Deeply redacts sensitive keys before persisting JSON diffs to audit_logs.
 */
export function redactAuditDiff(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[Truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return scrubSensitiveString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactAuditDiff(item, depth + 1));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    const limit = Math.min(entries.length, MAX_AUDIT_OBJECT_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const [key, entry] = entries[i];
      if (isSensitiveAuditKey(key) || (EMAIL_KEY_RE.test(key) && typeof entry === 'string')) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactAuditDiff(entry, depth + 1);
      }
    }
    if (entries.length > MAX_AUDIT_OBJECT_KEYS) {
      out._truncatedKeys = entries.length - MAX_AUDIT_OBJECT_KEYS;
    }
    return out;
  }
  return String(value);
}

function resolveRequestId(req?: Request): string | null {
  if (!req) return null;
  const raw = req.headers.get('x-vercel-id') || req.headers.get('x-request-id');
  if (!raw) return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 128);
  return cleaned || null;
}

function resolveIpHash(req?: Request): string | null {
  if (!req) return null;
  const ip = clientIp(req.headers);
  if (!ip || ip === '0.0.0.0') return null;
  return dailyIpHash(ip);
}

/**
 * Appends an immutable audit_logs row. Pass the enclosing Drizzle transaction `tx`
 * so audit logging commits or rolls back atomically with the underlying mutation.
 */
export async function writeAuditLog(
  input: WriteAuditLogInput,
  executor: DbOrTx = getDb()
): Promise<typeof schema.auditLogs.$inferSelect> {
  const safeDiff =
    input.diff && Object.keys(input.diff).length > 0
      ? (redactAuditDiff(input.diff) as Record<string, unknown>)
      : null;

  const [row] = await executor
    .insert(schema.auditLogs)
    .values({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId ?? null,
      actorType: input.actorType ?? 'user',
      actorRole: input.actorRole ?? '',
      action: input.action.slice(0, 120),
      entityType: input.entityType.slice(0, 80),
      entityId: input.entityId.slice(0, 160),
      diffJson: safeDiff,
      ipHash: resolveIpHash(input.req),
      requestId: resolveRequestId(input.req),
    })
    .returning();

  return row;
}
