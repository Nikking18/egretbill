import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sanitizeSafeUrl } from './schemas';

export type ClientEmailActionKind = 'pay' | 'snooze' | 'w9' | 'dispute';
export type StatementActionKind = 'payment_sent';

export interface ClientActionLinks {
  payUrl: string;
  snoozeUrl: string;
  w9Url: string;
  disputeUrl: string;
}

declare global {
  var __figEphemeralDevActionSecret: string | undefined;
}

const DEFAULT_ACTION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DEFAULT_STATEMENT_ACTION_TTL_SECONDS = 24 * 60 * 60; // 24 hours

function getActionSigningSecret(): string {
  const secret =
    process.env.CLIENT_ACTION_SIGNING_SECRET?.trim() ||
    process.env.RESEND_WEBHOOK_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.IP_HASH_PEPPER?.trim();

  if (secret && secret.length >= 16) {
    return secret;
  }

  if (
    process.env.NODE_ENV === 'test' &&
    process.env.VITEST === 'true' &&
    !process.env.VERCEL_ENV
  ) {
    return secret || 'egretbill-test-client-action-secret';
  }

  if (process.env.NODE_ENV === 'development' && !process.env.VERCEL_ENV) {
    if (!globalThis.__figEphemeralDevActionSecret) {
      globalThis.__figEphemeralDevActionSecret = randomBytes(32).toString('hex');
    }
    return globalThis.__figEphemeralDevActionSecret;
  }

  throw new Error(
    'Client action signing secret (CLIENT_ACTION_SIGNING_SECRET, RESEND_WEBHOOK_SECRET, BETTER_AUTH_SECRET, or IP_HASH_PEPPER) must be configured with at least 16 characters.'
  );
}

export function extractPublicTokenFromHostedUrl(hostedUrl: string): string | null {
  try {
    const u = new URL(hostedUrl);
    const match = /^\/i\/([^/]+)\/?$/.exec(u.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function computeActionMacHex(
  publicToken: string,
  action: ClientEmailActionKind,
  expSec: number
): string {
  return createHmac('sha256', getActionSigningSecret())
    .update(`client_action:${publicToken}:${action}:${expSec}`, 'utf8')
    .digest('hex')
    .slice(0, 32); // 128-bit HMAC
}

export function signClientAction(
  publicToken: string,
  action: ClientEmailActionKind,
  nowMs: number = Date.now(),
  ttlSeconds: number = DEFAULT_ACTION_TTL_SECONDS
): string {
  const expSec = Math.floor(nowMs / 1000) + Math.max(60, Math.trunc(ttlSeconds));
  const mac = computeActionMacHex(publicToken, action, expSec);
  return `${expSec}.${mac}`;
}

export function verifyClientActionSig(
  publicToken: string,
  action: ClientEmailActionKind,
  sig: string | null | undefined,
  explicitExp?: string | number | null,
  nowMs: number = Date.now()
): boolean {
  if (!sig) return false;
  const trimmed = sig.trim();

  let expSec: number;
  let macHex: string;

  const combined = /^(\d{10,13})\.([0-9a-f]{32})$/i.exec(trimmed);
  if (combined) {
    expSec = Number(combined[1]);
    macHex = combined[2].toLowerCase();
  } else if (explicitExp !== undefined && explicitExp !== null && /^[0-9a-f]{32}$/i.test(trimmed)) {
    expSec = Number(explicitExp);
    macHex = trimmed.toLowerCase();
  } else {
    return false;
  }

  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(nowMs / 1000)) {
    return false;
  }

  const expected = computeActionMacHex(publicToken, action, expSec);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(macHex, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function computeStatementActionMacHex(
  statementToken: string,
  action: StatementActionKind,
  expSec: number
): string {
  return createHmac('sha256', getActionSigningSecret())
    .update(`statement_action:${statementToken}:${action}:${expSec}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

export function signStatementAction(
  statementToken: string,
  action: StatementActionKind,
  nowMs: number = Date.now(),
  ttlSeconds: number = DEFAULT_STATEMENT_ACTION_TTL_SECONDS
): string {
  const expSec = Math.floor(nowMs / 1000) + Math.max(60, Math.trunc(ttlSeconds));
  const mac = computeStatementActionMacHex(statementToken, action, expSec);
  return `${expSec}.${mac}`;
}

export function verifyStatementActionSig(
  statementToken: string,
  action: StatementActionKind,
  sig: string | null | undefined,
  explicitExp?: string | number | null,
  nowMs: number = Date.now()
): boolean {
  if (!statementToken || !sig) return false;
  const trimmed = sig.trim();

  let expSec: number;
  let macHex: string;

  const combined = /^(\d{10,13})\.([0-9a-f]{32})$/i.exec(trimmed);
  if (combined) {
    expSec = Number(combined[1]);
    macHex = combined[2].toLowerCase();
    if (
      explicitExp !== undefined &&
      explicitExp !== null &&
      String(explicitExp).trim() !== '' &&
      Number(explicitExp) !== expSec
    ) {
      return false;
    }
  } else if (
    explicitExp !== undefined &&
    explicitExp !== null &&
    /^[0-9a-f]{32}$/i.test(trimmed)
  ) {
    expSec = Number(explicitExp);
    macHex = trimmed.toLowerCase();
  } else {
    return false;
  }

  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(nowMs / 1000)) {
    return false;
  }

  const expected = computeStatementActionMacHex(statementToken, action, expSec);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(macHex, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildClientActionLinks(
  hostedUrl: string,
  publicToken: string
): ClientActionLinks {
  const safeBase = sanitizeSafeUrl(hostedUrl, ['https:', 'http:']);
  if (!safeBase) {
    throw new Error('Invalid hosted invoice URL for client action links.');
  }
  const makeUrl = (action: ClientEmailActionKind): string => {
    const u = new URL(safeBase);
    const sig = signClientAction(publicToken, action);
    const dotIdx = sig.indexOf('.');
    u.searchParams.set('action', action);
    if (dotIdx > 0) {
      u.searchParams.set('exp', sig.slice(0, dotIdx));
    }
    u.searchParams.set('sig', sig);
    return u.toString();
  };
  return {
    payUrl: makeUrl('pay'),
    snoozeUrl: makeUrl('snooze'),
    w9Url: makeUrl('w9'),
    disputeUrl: makeUrl('dispute'),
  };
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildInteractiveEmailActionBlockHtml(links: ClientActionLinks): string {
  return `<div style="margin: 14px 0 18px; padding: 12px 14px; background: #f5f8f5; border: 1px solid #d4dfd7; border-radius: 6px;">
  <p style="margin: 0 0 8px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #4a5d52;">Quick Actions (1-Click)</p>
  <p style="margin: 0; font-size: 12px; line-height: 2;">
    <a href="${escapeAttr(links.snoozeUrl)}" style="display:inline-block;margin:0 8px 4px 0;padding:6px 12px;background:#ffffff;border:1px solid #cbd5e1;border-radius:4px;color:#0d1912;text-decoration:none;font-weight:600;">Pick a Pay Date</a>
    <a href="${escapeAttr(links.w9Url)}" style="display:inline-block;margin:0 8px 4px 0;padding:6px 12px;background:#ffffff;border:1px solid #cbd5e1;border-radius:4px;color:#0d1912;text-decoration:none;font-weight:600;">Request W-9 / Statement</a>
    <a href="${escapeAttr(links.disputeUrl)}" style="display:inline-block;margin:0 0 4px 0;padding:6px 12px;background:#ffffff;border:1px solid #fca5a5;border-radius:4px;color:#991b1b;text-decoration:none;font-weight:600;">Question / Dispute</a>
  </p>
</div>`;
}

export function buildInteractiveEmailActionBlockText(links: ClientActionLinks): string {
  return [
    'Quick actions (1-click):',
    `- Pick a pay date (auto-snoozes reminders): ${links.snoozeUrl}`,
    `- Request W-9 or account statement: ${links.w9Url}`,
    `- Question or dispute (pauses reminders): ${links.disputeUrl}`,
  ].join('\n');
}
