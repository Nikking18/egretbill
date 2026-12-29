import { createHmac, timingSafeEqual } from 'node:crypto';
import { sanitizeSafeUrl } from './schemas';

export type ClientEmailActionKind = 'pay' | 'snooze' | 'w9' | 'dispute';

export interface ClientActionLinks {
  payUrl: string;
  snoozeUrl: string;
  w9Url: string;
  disputeUrl: string;
}

function getActionSigningSecret(): string {
  return (
    process.env.RESEND_WEBHOOK_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.IP_HASH_PEPPER?.trim() ||
    'egretbill-dev-client-action'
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

export function signClientAction(
  publicToken: string,
  action: ClientEmailActionKind
): string {
  return createHmac('sha256', getActionSigningSecret())
    .update(`client_action:${publicToken}:${action}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function verifyClientActionSig(
  publicToken: string,
  action: ClientEmailActionKind,
  sig: string | null | undefined
): boolean {
  if (!sig || !/^[0-9a-f]{16}$/i.test(sig.trim())) return false;
  const expected = signClientAction(publicToken, action);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.trim().toLowerCase(), 'utf8');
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
    u.searchParams.set('action', action);
    u.searchParams.set('sig', signClientAction(publicToken, action));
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
