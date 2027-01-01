import { Resend } from 'resend';
import {
  buildClientActionLinks,
  buildInteractiveEmailActionBlockHtml,
  buildInteractiveEmailActionBlockText,
  extractPublicTokenFromHostedUrl,
} from './clientActions';
import { sanitizeSafeUrl } from './schemas';
import { sanitizeErrorForLog } from './webhooks';

export interface DevMagicLinkEntry {
  email: string;
  url: string;
  createdAt: number;
  expiresAt: number;
}

declare global {
  var __figDevMagicLinks: Map<string, DevMagicLinkEntry> | undefined;
  var __figResendClient: { key: string; client: Resend } | undefined;
}

const DEV_LINK_TTL_MS = 10 * 60 * 1000;
export const RESEND_TIMEOUT_MS = 15_000;

let customResendClientForTests: Resend | null = null;

/** Test-only hook to intercept Resend API calls without live network access. */
export function setResendClientForTests(client: Resend | null): void {
  customResendClientForTests = client;
}

export function getResendClient(apiKey: string): Resend {
  if (customResendClientForTests) return customResendClientForTests;
  const trimmed = apiKey.trim();
  if (!globalThis.__figResendClient || globalThis.__figResendClient.key !== trimmed) {
    globalThis.__figResendClient = {
      key: trimmed,
      client: new Resend(trimmed),
    };
  }
  return globalThis.__figResendClient.client;
}

export async function withResendTimeout<T>(
  promise: Promise<T>,
  operation: string,
  timeoutMs = RESEND_TIMEOUT_MS
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Resend ${operation} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function isResendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

export function isDevMagicLinkEnabled(): boolean {
  const clerkConfigured = Boolean(
    process.env.CLERK_SECRET_KEY && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
  );
  const allowedRuntime =
    !process.env.VERCEL_ENV &&
    ((process.env.NODE_ENV === 'test' && process.env.VITEST === 'true') ||
      process.env.ALLOW_DEV_MAGIC_LINK === 'true');
  return (
    allowedRuntime &&
    process.env.NODE_ENV !== 'production' &&
    !isResendConfigured() &&
    !clerkConfigured
  );
}

function shouldLogDevAuthUrl(): boolean {
  return (
    !process.env.VERCEL_ENV &&
    process.env.NODE_ENV !== 'production' &&
    (process.env.ALLOW_DEV_MAGIC_LINK === 'true' ||
      process.env.NODE_ENV === 'development')
  );
}

/** Dev-only: retrieve the latest magic link for an email when Resend is not configured. */
export function getDevMagicLink(email: string): DevMagicLinkEntry | null {
  if (!isDevMagicLinkEnabled()) return null;
  const entry = globalThis.__figDevMagicLinks?.get(email.toLowerCase().trim());
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function sanitizeEmailHeaderValue(
  value: string | undefined | null,
  maxLen = 250
): string {
  if (!value) return '';
  return value
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const STRICT_SINGLE_EMAIL_RE = /^[^\s@,;<>"'\\()]+@(?:[^\s@,;<>"'\\().]+\.)+[^\s@,;<>"'\\().]+$/;
const HEADER_CONTROL_CHARS_RE = /[\r\n\t\u0000-\u001F\u007F]/;

/**
 * Validates that a recipient string is strictly a single bare email address
 * with zero commas, angle brackets, whitespace, or CRLF/control characters.
 */
export function normalizeSingleRecipientEmail(
  raw: string | undefined | null
): string | null {
  if (typeof raw !== 'string') return null;
  if (!raw || raw.length > 254) return null;
  if (HEADER_CONTROL_CHARS_RE.test(raw) || /\s/.test(raw)) return null;
  if (!STRICT_SINGLE_EMAIL_RE.test(raw)) return null;
  return raw;
}

export function assertSingleRecipientEmail(
  raw: string | undefined | null,
  context = 'email'
): string {
  const valid = normalizeSingleRecipientEmail(raw);
  if (!valid) {
    throw new Error(`Invalid recipient email address for ${context}.`);
  }
  return valid;
}

export interface ForwardInboundResult {
  forwarded: boolean;
  reason?: string;
  id?: string;
}

function getAllowedInboundDomains(): string[] {
  const domains = new Set<string>(['egretbill.com', 'mail.egretbill.com']);
  const explicitInbound = process.env.RESEND_INBOUND_DOMAIN?.trim().toLowerCase();
  if (explicitInbound) {
    domains.add(explicitInbound);
  }
  const envDomain = process.env.RESEND_EMAIL_DOMAIN?.trim().toLowerCase();
  if (envDomain) {
    domains.add(envDomain);
    if (envDomain.startsWith('mail.') && envDomain.length > 5) {
      domains.add(envDomain.slice(5));
    }
  }
  return Array.from(domains);
}

export function extractBareEmail(address: string): string {
  if (typeof address !== 'string' || !address) return '';
  const bounded = address.length > 1024 ? address.slice(0, 1024) : address;
  const stripped = bounded.replace(/"(?:\\.|[^"\\])*"/g, ' ').trim();
  const trailingMatch = /<([^<>]+)>\s*$/.exec(stripped);
  if (trailingMatch) {
    const prefix = stripped.slice(0, trailingMatch.index).trim();
    if (/[@,<>;"\\]/.test(prefix)) {
      return '';
    }
    return normalizeSingleRecipientEmail(trailingMatch[1].trim().toLowerCase()) ?? '';
  }
  return normalizeSingleRecipientEmail(stripped.toLowerCase()) ?? '';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isAllowedInboundRecipient(address: string): boolean {
  const bare = extractBareEmail(address);
  const atIdx = bare.lastIndexOf('@');
  if (atIdx <= 0) return false;
  const domain = bare.slice(atIdx + 1);
  return getAllowedInboundDomains().includes(domain);
}

export function hasInboundRoutingPrefixRecipient(recipients: readonly string[]): boolean {
  for (const raw of recipients) {
    if (!isAllowedInboundRecipient(raw)) continue;
    const bare = extractBareEmail(raw);
    const atIdx = bare.lastIndexOf('@');
    if (atIdx <= 0) continue;
    const localPart = bare.slice(0, atIdx);
    if (/^(?:bill|ar)\+/i.test(localPart)) {
      return true;
    }
  }
  return false;
}

const MAX_INBOUND_HTML_BYTES = 250 * 1024;
const BLOCK_DANGEROUS_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'svg',
  'math',
]);
const VOID_DANGEROUS_TAGS = new Set(['meta', 'link', 'base']);

function stripHtmlCommentsLinear(html: string): string {
  let out = '';
  let pos = 0;
  while (pos < html.length) {
    const start = html.indexOf('<!--', pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, start);
    const end = html.indexOf('-->', start + 4);
    if (end === -1) {
      break;
    }
    pos = end + 3;
  }
  return out;
}

function stripDangerousHtmlBlocksLinear(html: string): string {
  const lower = html.toLowerCase();
  const len = html.length;
  let out = '';
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf('<', pos);
    if (lt === -1) {
      out += html.slice(pos);
      break;
    }

    let cursor = lt + 1;
    const isClosing = cursor < len && lower[cursor] === '/';
    if (isClosing) cursor += 1;

    const nameStart = cursor;
    while (cursor < len && /[a-z0-9]/.test(lower[cursor])) {
      cursor += 1;
    }
    const tagName = lower.slice(nameStart, cursor);
    const nextChar = cursor < len ? lower[cursor] : '';
    const isBoundary =
      cursor === len || nextChar === '>' || nextChar === '/' || /\s/.test(nextChar);

    if (
      !isBoundary ||
      (!BLOCK_DANGEROUS_TAGS.has(tagName) && !VOID_DANGEROUS_TAGS.has(tagName))
    ) {
      out += html.slice(pos, lt + 1);
      pos = lt + 1;
      continue;
    }

    out += html.slice(pos, lt);
    const openEnd = lower.indexOf('>', cursor);
    if (openEnd === -1) {
      break;
    }

    if (isClosing || VOID_DANGEROUS_TAGS.has(tagName) || lower[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }

    const closeNeedle = `</${tagName}`;
    let searchFrom = openEnd + 1;
    let matchedCloseEnd = -1;
    while (searchFrom < len) {
      const closeStart = lower.indexOf(closeNeedle, searchFrom);
      if (closeStart === -1) break;
      const afterNameIdx = closeStart + closeNeedle.length;
      const afterNameChar = afterNameIdx < len ? lower[afterNameIdx] : '';
      if (afterNameChar === '>' || /\s/.test(afterNameChar)) {
        const gt = lower.indexOf('>', afterNameIdx);
        if (gt !== -1) {
          matchedCloseEnd = gt + 1;
        }
        break;
      }
      searchFrom = afterNameIdx;
    }

    if (matchedCloseEnd === -1) {
      break;
    }
    pos = matchedCloseEnd;
  }

  return out;
}

function decodeHtmlEntitiesForUriCheck(value: string): string {
  const namedMap: Record<string, string> = {
    colon: ':',
    tab: '\t',
    newline: '\n',
    nbsp: ' ',
    amp: '&',
    quot: '"',
    apos: "'",
    lt: '<',
    gt: '>',
  };

  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&([a-z]+);?/gi, (m, name: string) => {
      const replacement = namedMap[name.toLowerCase()];
      return replacement !== undefined ? replacement : m;
    });
}

function compactLowerForSecurityCheck(rawValue: string): string {
  const decoded = decodeHtmlEntitiesForUriCheck(rawValue);
  let compact = '';
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code > 32 && code !== 127) {
      compact += decoded[i].toLowerCase();
    }
  }
  return compact;
}

function decodeCssForSecurityCheck(rawValue: string): string {
  const htmlDecoded = decodeHtmlEntitiesForUriCheck(rawValue);
  const cssDecoded = htmlDecoded
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/\\([\s\S])/g, '$1')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  let compact = '';
  for (let i = 0; i < cssDecoded.length; i += 1) {
    const code = cssDecoded.charCodeAt(i);
    if (code > 32 && code !== 127) {
      compact += cssDecoded[i].toLowerCase();
    }
  }
  return compact;
}

function hasDangerousUri(rawValue: string): boolean {
  const compact = compactLowerForSecurityCheck(rawValue);
  if (/^(?:javascript|vbscript):/.test(compact)) {
    return true;
  }
  if (compact.startsWith('data:')) {
    return !/^data:image\/(?:png|jpeg|jpg|gif|webp);/.test(compact);
  }
  return false;
}

function isDangerousStyle(rawValue: string): boolean {
  const compact = decodeCssForSecurityCheck(rawValue);
  return (
    compact.includes('expression(') ||
    compact.includes('javascript:') ||
    compact.includes('vbscript:') ||
    compact.includes('data:') ||
    compact.includes('url(') ||
    compact.includes('@import') ||
    compact.includes('behavior') ||
    compact.includes('-moz-binding')
  );
}

function sanitizeTagAttributes(attrSection: string): string {
  if (!attrSection) return '';
  let out = '';
  let pos = 0;
  const len = attrSection.length;

  while (pos < len) {
    const sepStart = pos;
    while (pos < len && /[\s/]/.test(attrSection[pos])) {
      pos += 1;
    }
    const sep = attrSection.slice(sepStart, pos);
    if (pos >= len) {
      out += sep;
      break;
    }

    const nameStart = pos;
    if (pos < len && attrSection[pos] === '=') {
      pos += 1;
    }
    while (pos < len && !/[\s=/>]/.test(attrSection[pos])) {
      pos += 1;
    }
    const rawName = attrSection.slice(nameStart, pos);
    if (!rawName) {
      pos += 1;
      continue;
    }

    let wsPos = pos;
    while (wsPos < len && /\s/.test(attrSection[wsPos])) {
      wsPos += 1;
    }

    let hasValue = false;
    let rawVal = '';
    let quoted: '"' | "'" | null = null;

    if (wsPos < len && attrSection[wsPos] === '=') {
      hasValue = true;
      pos = wsPos + 1;
      while (pos < len && /\s/.test(attrSection[pos])) {
        pos += 1;
      }
      if (pos < len) {
        const ch = attrSection[pos];
        if (ch === '"' || ch === "'") {
          quoted = ch;
          const valStart = pos + 1;
          const endQuote = attrSection.indexOf(ch, valStart);
          if (endQuote === -1) {
            rawVal = attrSection.slice(valStart);
            pos = len;
          } else {
            rawVal = attrSection.slice(valStart, endQuote);
            pos = endQuote + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len && !/[\s>]/.test(attrSection[pos])) {
            pos += 1;
          }
          rawVal = attrSection.slice(valStart, pos);
        }
      }
    }

    const name = rawName.toLowerCase();
    if (/^on[a-z]+$/.test(name) || name === 'srcdoc' || name === 'formaction') {
      continue;
    }
    if (name === 'style' && hasValue && isDangerousStyle(rawVal)) {
      continue;
    }

    if (name === 'srcset' && hasValue) {
      const candidates = rawVal.split(',');
      const hasBadSrcsetCandidate = candidates.some((cand) => {
        const urlPart = cand.trim().split(/\s+/)[0] || '';
        return urlPart.length > 0 && hasDangerousUri(urlPart);
      });
      if (hasBadSrcsetCandidate) {
        continue;
      }
    }

    const safeSep =
      sep || (out.length > 0 && !/[\s/]$/.test(out) ? ' ' : '');

    if (hasValue && hasDangerousUri(rawVal)) {
      out += `${safeSep}${rawName}="#"`;
      continue;
    }

    if (hasValue) {
      const serializedVal = quoted ? `${quoted}${rawVal}${quoted}` : rawVal;
      out += `${safeSep}${rawName}=${serializedVal}`;
    } else {
      out += `${safeSep}${rawName}`;
    }
  }

  return out;
}

function sanitizeHtmlTags(html: string): string {
  let out = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    if (lt + 1 < len && /[a-zA-Z]/.test(html[lt + 1])) {
      let j = lt + 1;
      while (j < len && !/[\s/>]/.test(html[j])) {
        j += 1;
      }

      type AttrState =
        | 'beforeAttrName'
        | 'attrName'
        | 'afterAttrName'
        | 'beforeAttrValue'
        | 'quotedValue'
        | 'unquotedValue';

      let state: AttrState = 'beforeAttrName';
      let quote: '"' | "'" | null = null;
      let closed = false;

      while (j < len) {
        const ch = html[j];
        if (state === 'quotedValue') {
          if (ch === quote) {
            quote = null;
            state = 'beforeAttrName';
          }
          j += 1;
          continue;
        }

        if (ch === '>') {
          closed = true;
          break;
        }

        if (state === 'beforeAttrName') {
          if (!/[\s/]/.test(ch)) {
            state = 'attrName';
          }
        } else if (state === 'attrName') {
          if (/\s/.test(ch)) {
            state = 'afterAttrName';
          } else if (ch === '/') {
            state = 'beforeAttrName';
          } else if (ch === '=') {
            state = 'beforeAttrValue';
          }
        } else if (state === 'afterAttrName') {
          if (ch === '/') {
            state = 'beforeAttrName';
          } else if (ch === '=') {
            state = 'beforeAttrValue';
          } else if (!/\s/.test(ch)) {
            state = 'attrName';
          }
        } else if (state === 'beforeAttrValue') {
          if (ch === '"' || ch === "'") {
            quote = ch;
            state = 'quotedValue';
          } else if (!/\s/.test(ch)) {
            state = 'unquotedValue';
          }
        } else if (state === 'unquotedValue') {
          if (/\s/.test(ch)) {
            state = 'beforeAttrName';
          }
        }

        j += 1;
      }

      if (closed && j < len && html[j] === '>') {
        const tagInner = html.slice(lt + 1, j);
        const match = tagInner.match(/^([a-zA-Z][^\s/>]*)([\s\S]*)$/);
        if (match) {
          const tagName = match[1];
          const rest = match[2];
          out += `<${tagName}${sanitizeTagAttributes(rest)}>`;
          i = j + 1;
          continue;
        }
      }

      if (!closed) {
        out += '&lt;';
        i = lt + 1;
        continue;
      }
    }

    out += '<';
    i = lt + 1;
  }

  return out;
}

export function sanitizeInboundEmailHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  let current =
    rawHtml.length > MAX_INBOUND_HTML_BYTES
      ? rawHtml.slice(0, MAX_INBOUND_HTML_BYTES)
      : rawHtml;
  for (let pass = 0; pass < 8; pass += 1) {
    const withoutComments = stripHtmlCommentsLinear(current);
    const withoutDangerous = stripDangerousHtmlBlocksLinear(withoutComments);
    const next = sanitizeHtmlTags(withoutDangerous);
    if (next === current) {
      return next;
    }
    current = next;
  }
  return current;
}

/**
 * Fetches an inbound email received by Resend and forwards a DMARC-safe copy
 * to SUPPORT_FORWARD_TO with Reply-To set to the original sender.
 */
export async function forwardInboundSupportEmail(params: {
  emailId: string;
  from: string;
  to: string[];
  subject?: string;
  resendClient?: Pick<Resend, 'emails'>;
}): Promise<ForwardInboundResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey && !params.resendClient) {
    throw new Error('RESEND_API_KEY is required to forward inbound support emails.');
  }

  const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
  const forwardFrom =
    process.env.SUPPORT_FORWARD_FROM?.trim() || `EgretBill Support <support@${fromDomain}>`;
  const forwardTo = process.env.SUPPORT_FORWARD_TO?.trim() || 'nikhilkhanpara@gmail.com';
  const forwardFromBare = extractBareEmail(forwardFrom);
  const senderBare = extractBareEmail(params.from || '');

  // Loop protection: ignore messages sent by the forwarder address itself.
  if (!senderBare || senderBare === forwardFromBare) {
    return { forwarded: false, reason: 'ignored_sender_loop' };
  }

  const recipients = Array.isArray(params.to) ? params.to : [];
  if (hasInboundRoutingPrefixRecipient(recipients)) {
    return { forwarded: false, reason: 'ignored_invalid_inbound_routing' };
  }
  if (!recipients.some(isAllowedInboundRecipient)) {
    return { forwarded: false, reason: 'ignored_unmatched_recipient' };
  }

  const resend = params.resendClient ?? getResendClient(apiKey!);
  const inbound = await withResendTimeout(
    resend.emails.receiving.get(params.emailId),
    'emails.receiving.get'
  );
  if (inbound.error || !inbound.data) {
    throw new Error(
      `Failed to fetch inbound email ${params.emailId}: ${inbound.error?.message ?? 'empty response'}`
    );
  }

  const email = inbound.data;
  const originalFrom = email.from || params.from;
  const replyToEmail =
    normalizeSingleRecipientEmail(extractBareEmail(email.reply_to?.[0] || originalFrom)) ??
    undefined;
  const originalTo = (email.to?.length ? email.to : recipients).join(', ');
  const originalSubject =
    sanitizeEmailHeaderValue(email.subject || params.subject, 200) || '(no subject)';
  const attachments = Array.isArray(email.attachments) ? email.attachments : [];

  const attachmentNoteText =
    attachments.length > 0
      ? `\n\n---\nAttachments (${attachments.length}): ${attachments
          .map((a) => `${a.filename || 'unnamed'} (${a.size} bytes)`)
          .join(', ')}\nView full attachments in Resend Dashboard -> Emails -> Receiving.`
      : '';

  const attachmentNoteHtml =
    attachments.length > 0
      ? `<hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;" /><p style="font-size:12px;color:#6b7280;margin:0;">Attachments (${attachments.length}): ${attachments
          .map((a) => `${escapeHtml(a.filename || 'unnamed')} (${a.size} bytes)`)
          .join(', ')}. View full attachments in Resend Dashboard &rarr; Emails &rarr; Receiving.</p>`
      : '';

  const textBody = [
    `Forwarded from ${originalTo}`,
    `Original sender: ${originalFrom}`,
    `Subject: ${originalSubject}`,
    '---',
    email.text || '(No plain-text body)',
  ].join('\n') + attachmentNoteText;

  const headerHtml = `<div style="font-family:Arial,sans-serif;font-size:12px;color:#475569;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;margin-bottom:16px;">
    <strong>Forwarded from:</strong> ${escapeHtml(originalTo)}<br />
    <strong>Original sender:</strong> ${escapeHtml(originalFrom)}<br />
    <strong>Subject:</strong> ${escapeHtml(originalSubject)}
  </div>`;

  const bodyHtml = email.html
    ? sanitizeInboundEmailHtml(email.html)
    : `<pre style="font-family:Arial,sans-serif;white-space:pre-wrap;margin:0;">${escapeHtml(email.text || '(No message body)')}</pre>`;

  const sent = await withResendTimeout(
    resend.emails.send(
      {
        from: forwardFrom,
        to: forwardTo,
        replyTo: replyToEmail,
        subject: sanitizeEmailHeaderValue(`[Support] ${originalSubject}`, 220),
        text: textBody,
        html: `${headerHtml}${bodyHtml}${attachmentNoteHtml}`,
      },
      { idempotencyKey: `inbound-fwd:${params.emailId}` }
    ),
    'inbound.forward'
  );

  if (sent.error || !sent.data) {
    throw new Error(
      `Failed to forward inbound email ${params.emailId}: ${sent.error?.message ?? 'empty response'}`
    );
  }

  return { forwarded: true, id: sent.data.id };
}

export async function sendMagicLinkEmail({
  email,
  url,
}: {
  email: string;
  url: string;
}): Promise<void> {
  const safeEmail = assertSingleRecipientEmail(email, 'magic link');
  const safeUrl = sanitizeSafeUrl(url, ['https:', 'http:']);
  if (!safeUrl) {
    throw new Error('Invalid magic link URL.');
  }

  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY is required in production to send magic-link emails.');
    }
    const store = (globalThis.__figDevMagicLinks ??= new Map());
    const now = Date.now();
    store.set(safeEmail.toLowerCase(), {
      email: safeEmail,
      url: safeUrl,
      createdAt: now,
      expiresAt: now + DEV_LINK_TTL_MS,
    });
    if (shouldLogDevAuthUrl()) {
      console.info(`\n[auth][dev-magic-link] Sign-in link for ${safeEmail}:\n${safeUrl}\n`);
    }
    return;
  }

  const resend = getResendClient(apiKey);
  const from = process.env.EMAIL_FROM_AUTH || 'EgretBill <auth@mail.egretbill.com>';
  const safeHref = escapeHtmlAttr(safeUrl);

  const { error } = await withResendTimeout(
    resend.emails.send({
      from,
      to: safeEmail,
      subject: 'Sign in to EgretBill',
      text: `Click this link to sign in to your EgretBill workspace (expires in 10 minutes):\n\n${safeUrl}\n\nIf you didn't request this email, you can safely ignore it.`,
      html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin: 0 0 12px; font-size: 20px;">Sign in to EgretBill</h2>
        <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #374151;">
          Click the button below to access your cloud invoice workspace. This link expires in 10 minutes.
        </p>
        <a href="${safeHref}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 4px; font-weight: 600; font-size: 14px;">
          Sign in to EgretBill
        </a>
        <p style="margin: 24px 0 0; font-size: 12px; color: #6b7280;">
          If you did not request this sign-in link, you can safely ignore this email.
        </p>
      </div>
    `,
    }),
    'magic_link.send'
  );

  if (error) {
    console.error('[email] Resend magic link error:', sanitizeErrorForLog(error));
    throw new Error('Failed to send sign-in email. Please try again.');
  }
}

export async function sendTeamInviteEmail({
  email,
  organizationName,
  inviterName,
  role,
  inviteUrl,
}: {
  email: string;
  organizationName: string;
  inviterName: string;
  role: string;
  inviteUrl: string;
}): Promise<{ delivered: boolean }> {
  const safeEmail = assertSingleRecipientEmail(email, 'team invite');
  const safeInviteUrl = sanitizeSafeUrl(inviteUrl, ['https:', 'http:']);
  if (!safeInviteUrl) {
    throw new Error('Invalid team invitation URL.');
  }

  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[email] RESEND_API_KEY missing; team invite email could not be delivered.');
      return { delivered: false };
    }
    const store = (globalThis.__figDevMagicLinks ??= new Map());
    const now = Date.now();
    store.set(`invite:${safeEmail.toLowerCase()}`, {
      email: safeEmail,
      url: safeInviteUrl,
      createdAt: now,
      expiresAt: now + DEV_LINK_TTL_MS,
    });
    if (shouldLogDevAuthUrl()) {
      console.info(`\n[team][dev-invite] Invitation link for ${safeEmail} (${role} @ ${organizationName}):\n${safeInviteUrl}\n`);
    }
    return { delivered: true };
  }

  const resend = getResendClient(apiKey);
  const from = process.env.EMAIL_FROM_AUTH || 'EgretBill <auth@mail.egretbill.com>';
  const safeHref = escapeHtmlAttr(safeInviteUrl);
  const safeInviterHeader = sanitizeEmailHeaderValue(inviterName, 80) || 'A teammate';
  const safeOrgHeader = sanitizeEmailHeaderValue(organizationName, 100) || 'a workspace';
  const safeOrg = escapeHtmlAttr(organizationName);
  const safeInviter = escapeHtmlAttr(inviterName);
  const safeRole = escapeHtmlAttr(role);

  const { error } = await withResendTimeout(
    resend.emails.send({
      from,
      to: safeEmail,
      subject: sanitizeEmailHeaderValue(
        `${safeInviterHeader} invited you to ${safeOrgHeader} on EgretBill`,
        220
      ),
      text: `${safeInviterHeader} invited you to join "${safeOrgHeader}" on EgretBill as ${/^[aeiou]/i.test(role) ? 'an' : 'a'} ${role}.\n\nAccept your invitation (expires in 7 days):\n${safeInviteUrl}\n\nIf you weren't expecting this invitation, you can ignore this email.`,
      html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 500px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin: 0 0 12px; font-size: 20px;">You&apos;re invited to ${safeOrg}</h2>
        <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.5; color: #374151;">
          <strong>${safeInviter}</strong> invited you to collaborate on invoices in <strong>${safeOrg}</strong> with the <strong>${safeRole}</strong> role.
        </p>
        <a href="${safeHref}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 4px; font-weight: 600; font-size: 14px;">
          Accept Invitation
        </a>
        <p style="margin: 24px 0 0; font-size: 12px; color: #6b7280;">
          This invitation expires in 7 days. Sign in with <strong>${escapeHtmlAttr(email)}</strong> to join the workspace.
        </p>
      </div>
    `,
    }),
    'team_invite.send'
  );

  if (error) {
    console.error('[email] Resend team invite error:', sanitizeErrorForLog(error));
    return { delivered: false };
  }
  return { delivered: true };
}

function sanitizeDisplayName(name: string): string {
  return (
    name
      .replace(/["<>\\\r\n\t\u0000-\u001F\u007F]+/g, '')
      .trim()
      .slice(0, 60) || 'Business'
  );
}

export async function sendReplyToVerificationEmail(params: {
  email: string;
  businessName: string;
  verifyUrl: string;
}): Promise<{ delivered: boolean }> {
  const safeEmail = assertSingleRecipientEmail(params.email, 'Reply-To verification');
  const safeVerifyUrl = sanitizeSafeUrl(params.verifyUrl, ['https:', 'http:']);
  if (!safeVerifyUrl) {
    throw new Error('Invalid verification URL.');
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY is required in production.');
    }
    const store = (globalThis.__figDevMagicLinks ??= new Map());
    const now = Date.now();
    store.set(`verify-replyto:${safeEmail.toLowerCase()}`, {
      email: safeEmail,
      url: safeVerifyUrl,
      createdAt: now,
      expiresAt: now + DEV_LINK_TTL_MS,
    });
    if (shouldLogDevAuthUrl()) {
      console.info(`\n[email][dev-verify-replyto] Verification link for ${safeEmail}:\n${safeVerifyUrl}\n`);
    }
    return { delivered: true };
  }

  const resend = getResendClient(apiKey);
  const from = process.env.EMAIL_FROM_AUTH || 'EgretBill <auth@mail.egretbill.com>';
  const safeHref = escapeHtmlAttr(safeVerifyUrl);
  const safeBiz = escapeHtmlAttr(params.businessName || 'your business');

  const { error } = await withResendTimeout(
    resend.emails.send({
      from,
      to: safeEmail,
      subject: 'Verify your business Reply-To email on EgretBill',
      text: `Confirm that ${safeEmail} can be used as the Reply-To address when sending invoices for ${params.businessName || 'your workspace'}:\n\n${safeVerifyUrl}\n\nThis link expires in 24 hours.`,
      html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #111827;">
        <h2 style="margin: 0 0 12px; font-size: 20px;">Verify your Reply-To email</h2>
        <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #374151;">
          Click below to verify <strong>${escapeHtmlAttr(safeEmail)}</strong> for sending client invoices from <strong>${safeBiz}</strong>.
        </p>
        <a href="${safeHref}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 4px; font-weight: 600; font-size: 14px;">
          Verify Email Address
        </a>
        <p style="margin: 24px 0 0; font-size: 12px; color: #6b7280;">
          This verification link expires in 24 hours.
        </p>
      </div>
    `,
    }),
    'reply_to_verify.send'
  );

  if (error) {
    console.error('[email] Resend Reply-To verification error:', sanitizeErrorForLog(error));
    throw new Error('Failed to send verification email. Please try again.');
  }
  return { delivered: true };
}

export interface InvoiceEmailAttachment {
  filename: string;
  content: Buffer;
}

export interface InvoiceEmailAttachmentLink {
  fileName: string;
  url: string;
  sizeBytes?: number;
}

function formatAttachmentBytes(sizeBytes?: number): string {
  if (!sizeBytes || sizeBytes <= 0) return '';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function sendInvoiceEmail(params: {
  to: string;
  replyTo: string;
  businessName: string;
  invoiceNumber: string;
  documentType?: 'invoice' | 'quote' | 'estimate' | 'receipt';
  amountFormatted: string;
  dueDateFormatted: string;
  hostedUrl: string;
  publicToken?: string;
  paymentLink?: string;
  personalNote?: string;
  pdfFilename: string;
  pdfBuffer: Buffer;
  extraAttachments?: InvoiceEmailAttachment[];
  attachmentLinks?: InvoiceEmailAttachmentLink[];
  clientHubUrl?: string;
}): Promise<{ id: string | null }> {
  const safeTo = assertSingleRecipientEmail(params.to, 'invoice email');
  const apiKey = process.env.RESEND_API_KEY;
  const safeBizDisplay = sanitizeDisplayName(params.businessName);
  const safeInvHeader = sanitizeEmailHeaderValue(params.invoiceNumber, 60) || 'Invoice';
  const safeAmtHeader = sanitizeEmailHeaderValue(params.amountFormatted, 60);
  const safeReplyTo = normalizeSingleRecipientEmail(params.replyTo?.trim()) ?? undefined;
  const subject = sanitizeEmailHeaderValue(
    `Invoice ${safeInvHeader} from ${safeBizDisplay} (${safeAmtHeader})`,
    220
  );

  const safeHostedUrl = sanitizeSafeUrl(params.hostedUrl, ['https:', 'http:']);
  if (!safeHostedUrl) {
    throw new Error('Invalid hosted invoice URL.');
  }

  let safePaymentLink = '';
  if (params.paymentLink && params.paymentLink.trim()) {
    const validated = sanitizeSafeUrl(params.paymentLink, ['https:', 'http:', 'upi:'], {
      rejectPrivateHosts: true,
    });
    if (!validated) {
      throw new Error('Invalid payment link URL.');
    }
    safePaymentLink = validated;
  }

  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY is required in production to send invoices.');
    }
    const fakeId = `dev_msg_${Date.now()}`;
    console.info(
      `\n[email][dev-invoice] To: ${safeTo} | Reply-To: ${params.replyTo} | Subject: ${subject}\nHosted: ${safeHostedUrl}\nPDF: ${params.pdfFilename} (${params.pdfBuffer.length} bytes)\n`
    );
    return { id: fakeId };
  }

  const resend = getResendClient(apiKey);
  const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
  const fromAddress = sanitizeEmailHeaderValue(
    process.env.EMAIL_FROM_INVOICES ||
      `"${safeBizDisplay} via EgretBill" <invoices@${fromDomain}>`,
    200
  );

  const safeBizHtml = escapeHtmlAttr(safeBizDisplay);
  const safeInvNo = escapeHtmlAttr(params.invoiceNumber);
  const safeAmount = escapeHtmlAttr(params.amountFormatted);
  const safeDue = escapeHtmlAttr(params.dueDateFormatted);
  const safeHosted = escapeHtmlAttr(safeHostedUrl);
  const safeNoteHtml = params.personalNote
    ? `<p style="margin: 0 0 18px; font-size: 14px; line-height: 1.6; color: #374151; white-space: pre-line; background: #f9fafb; border-left: 3px solid #111827; padding: 12px 14px;">${escapeHtmlAttr(params.personalNote)}</p>`
    : '';
  const safePayButton = safePaymentLink
    ? `<a href="${escapeHtmlAttr(safePaymentLink)}" style="display: inline-block; background: #047857; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 4px; font-weight: 700; font-size: 14px; margin-right: 10px;">Pay Now</a>`
    : '';
  const isInvoiceDocument = (params.documentType ?? 'invoice') === 'invoice';
  const resolvedToken = isInvoiceDocument
    ? params.publicToken?.trim() || extractPublicTokenFromHostedUrl(safeHostedUrl)
    : null;
  const actionLinks = resolvedToken ? buildClientActionLinks(safeHostedUrl, resolvedToken) : null;
  const quickActionsHtml = actionLinks ? buildInteractiveEmailActionBlockHtml(actionLinks) : '';
  const quickActionsText = actionLinks ? buildInteractiveEmailActionBlockText(actionLinks) : '';
  const safeClientHubUrl = params.clientHubUrl
    ? sanitizeSafeUrl(params.clientHubUrl, ['https:', 'http:']) || ''
    : '';

  const safeAttachmentLinks = (params.attachmentLinks ?? [])
    .map((item) => {
      const safeUrl = sanitizeSafeUrl(item.url, ['https:', 'http:']);
      if (!safeUrl) return null;
      return {
        fileName: item.fileName.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim() || 'attachment',
        url: safeUrl,
        sizeLabel: formatAttachmentBytes(item.sizeBytes),
      };
    })
    .filter((v): v is { fileName: string; url: string; sizeLabel: string } => v !== null);

  const extraAttachments = (params.extraAttachments ?? [])
    .filter((a) => Boolean(a.filename?.trim()) && a.content && a.content.byteLength > 0)
    .map((a) => ({
      filename: sanitizeEmailHeaderValue(a.filename, 140) || 'attachment',
      content: a.content,
    }));

  const attachmentsListHtml =
    safeAttachmentLinks.length > 0
      ? `<div style="margin: 18px 0; padding: 14px 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px;">
          <p style="margin: 0 0 8px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #475569;">Supporting Documents</p>
          <ul style="margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.7; color: #111827;">
            ${safeAttachmentLinks
              .map(
                (item) =>
                  `<li><a href="${escapeHtmlAttr(item.url)}" style="color: #047857; font-weight: 600; text-decoration: underline;">${escapeHtml(item.fileName)}</a>${
                    item.sizeLabel ? ` <span style="color: #64748b; font-size: 12px;">(${escapeHtml(item.sizeLabel)})</span>` : ''
                  }</li>`
              )
              .join('')}
          </ul>
        </div>`
      : '';

  const textLines = [
    `Invoice ${params.invoiceNumber} from ${safeBizDisplay}`,
    `Amount due: ${params.amountFormatted}`,
    params.dueDateFormatted ? `Due date: ${params.dueDateFormatted}` : '',
    params.personalNote ? `\n${params.personalNote}\n` : '',
    `View & download invoice: ${safeHostedUrl}`,
    safePaymentLink ? `Pay online: ${safePaymentLink}` : '',
    quickActionsText ? `\n${quickActionsText}\n` : '',
    ...(safeAttachmentLinks.length > 0
      ? [
          '',
          'Supporting documents:',
          ...safeAttachmentLinks.map(
            (item) =>
              `- ${item.fileName}${item.sizeLabel ? ` (${item.sizeLabel})` : ''}: ${item.url}`
          ),
        ]
      : []),
    '',
    safeClientHubUrl
      ? `View all invoices & past receipts in your Client Hub: ${safeClientHubUrl}`
      : '',
    `The PDF invoice is also attached to this email. Reply directly to contact ${safeBizDisplay}.`,
  ].filter((line) => line !== '');

  const { data, error } = await withResendTimeout(
    resend.emails.send({
      from: fromAddress,
      to: safeTo,
      replyTo: safeReplyTo || undefined,
      subject,
      tags: [{ name: 'category', value: 'invoice_delivery' }],
      text: textLines.join('\n'),
      html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
        <div style="border-bottom: 2px solid #111827; padding-bottom: 14px; margin-bottom: 20px;">
          <p style="margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #6b7280; font-weight: 700;">Invoice from ${safeBizHtml}</p>
          <h2 style="margin: 6px 0 0; font-size: 22px; font-weight: 800;">Invoice ${safeInvNo}</h2>
        </div>

        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <tr>
            <td style="padding: 12px 16px; font-size: 12px; color: #6b7280; text-transform: uppercase; font-weight: 700;">Amount Due</td>
            <td style="padding: 12px 16px; font-size: 18px; font-weight: 800; text-align: right; color: #111827;">${safeAmount}</td>
          </tr>
          ${
            params.dueDateFormatted
              ? `<tr>
                  <td style="padding: 8px 16px 12px; font-size: 12px; color: #6b7280; text-transform: uppercase; font-weight: 700; border-top: 1px solid #e5e7eb;">Due Date</td>
                  <td style="padding: 8px 16px 12px; font-size: 13px; font-weight: 600; text-align: right; color: #374151; border-top: 1px solid #e5e7eb;">${safeDue}</td>
                </tr>`
              : ''
          }
        </table>

        ${safeNoteHtml}

        ${attachmentsListHtml}

        <div style="margin: 22px 0;">
          ${safePayButton}
          <a href="${safeHosted}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 4px; font-weight: 700; font-size: 14px;">
            View &amp; Download Invoice
          </a>
        </div>

        ${quickActionsHtml}

        <p style="margin: 24px 0 0; font-size: 12px; color: #6b7280; line-height: 1.5; border-top: 1px solid #e5e7eb; padding-top: 14px;">
          ${
            safeClientHubUrl
              ? `View all invoices &amp; past receipts in your <a href="${escapeHtmlAttr(safeClientHubUrl)}" style="color: #047857; font-weight: 600; text-decoration: underline;">Client Hub</a> (no login needed).<br />`
              : ''
          }A PDF copy is attached to this email. Reply directly to this email to reach ${safeBizHtml} (${escapeHtmlAttr(params.replyTo)}).
          <br />Sent via <a href="https://www.egretbill.com" style="color: #6b7280;">egretbill.com</a>.
        </p>
      </div>
    `,
      attachments: [
        {
          filename: sanitizeEmailHeaderValue(params.pdfFilename, 140) || 'invoice.pdf',
          content: params.pdfBuffer,
        },
        ...extraAttachments,
      ],
    }),
    'invoice.send'
  );

  if (error) {
    console.error('[email] Resend sendInvoiceEmail error:', sanitizeErrorForLog(error));
    throw new Error(error.message || 'Failed to deliver invoice email.');
  }

  return { id: data?.id ?? null };
}

export async function sendPaymentReceiptEmail(params: {
  to: string;
  replyTo?: string;
  businessName: string;
  invoiceNumber: string;
  paymentAmountFormatted: string;
  remainingBalanceFormatted: string;
  paidAtFormatted: string;
  methodLabel: string;
  reference?: string;
  hostedUrl?: string;
  pdfFilename?: string;
  pdfBuffer?: Buffer;
}): Promise<{ delivered: boolean; skipped: boolean; id: string | null }> {
  const safeTo = assertSingleRecipientEmail(params.to, 'payment receipt');
  const apiKey = process.env.RESEND_API_KEY;
  const safeBizDisplay = sanitizeDisplayName(params.businessName);
  const safeInvHeader = sanitizeEmailHeaderValue(params.invoiceNumber, 60) || 'Invoice';
  const safeAmtHeader = sanitizeEmailHeaderValue(params.paymentAmountFormatted, 60);
  const safeReplyTo = normalizeSingleRecipientEmail(params.replyTo?.trim()) ?? undefined;
  const subject = sanitizeEmailHeaderValue(
    `Payment receipt for ${safeInvHeader} (${safeAmtHeader})`,
    220
  );

  let safeHostedUrl = '';
  if (params.hostedUrl && params.hostedUrl.trim()) {
    safeHostedUrl = sanitizeSafeUrl(params.hostedUrl, ['https:', 'http:']) ?? '';
  }

  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      console.warn('[email] RESEND_API_KEY missing; skipping payment receipt email.');
      return { delivered: false, skipped: true, id: null };
    }
    const devId = `dev_rcpt_${Date.now()}`;
    console.info(
      `\n[email][dev-receipt] To: ${safeTo} | Invoice: ${params.invoiceNumber} | Amount: ${params.paymentAmountFormatted} | Remaining: ${params.remainingBalanceFormatted}\n`
    );
    return { delivered: true, skipped: true, id: devId };
  }

  const resend = getResendClient(apiKey);
  const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
  const fromAddress = sanitizeEmailHeaderValue(
    process.env.EMAIL_FROM_INVOICES ||
      `"${safeBizDisplay} via EgretBill" <invoices@${fromDomain}>`,
    200
  );

  const safeBizHtml = escapeHtml(safeBizDisplay);
  const safeInvNo = escapeHtml(params.invoiceNumber);
  const safePaid = escapeHtml(params.paymentAmountFormatted);
  const safeRemaining = escapeHtml(params.remainingBalanceFormatted);
  const safeDate = escapeHtml(params.paidAtFormatted);
  const safeMethod = escapeHtml(params.methodLabel);
  const safeRef = params.reference?.trim() ? escapeHtml(params.reference.trim()) : '';

  const textLines = [
    `Payment received by ${safeBizDisplay}`,
    `Invoice: ${params.invoiceNumber}`,
    `Amount paid: ${params.paymentAmountFormatted}`,
    `Remaining balance: ${params.remainingBalanceFormatted}`,
    `Date: ${params.paidAtFormatted}`,
    `Method: ${params.methodLabel}`,
    params.reference?.trim() ? `Reference: ${params.reference.trim()}` : '',
    safeHostedUrl ? `View invoice: ${safeHostedUrl}` : '',
  ].filter(Boolean);

  const { data, error } = await withResendTimeout(
    resend.emails.send({
      from: fromAddress,
      to: safeTo,
      ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
      subject,
      text: textLines.join('\n'),
      html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #111827;">
        <div style="border-bottom: 2px solid #047857; padding-bottom: 12px; margin-bottom: 18px;">
          <p style="margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #047857; font-weight: 700;">Payment Receipt</p>
          <h2 style="margin: 6px 0 0; font-size: 20px; font-weight: 700;">Thank you for your payment to ${safeBizHtml}</h2>
        </div>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; background: #f9fafb; border: 1px solid #e5e7eb;">
          <tr>
            <td style="padding: 10px 14px; font-size: 13px; color: #4b5563;">Invoice</td>
            <td style="padding: 10px 14px; font-size: 13px; font-weight: 600; text-align: right;">${safeInvNo}</td>
          </tr>
          <tr>
            <td style="padding: 10px 14px; font-size: 13px; color: #4b5563; border-top: 1px solid #e5e7eb;">Amount Received</td>
            <td style="padding: 10px 14px; font-size: 15px; font-weight: 700; text-align: right; color: #047857; border-top: 1px solid #e5e7eb;">${safePaid}</td>
          </tr>
          <tr>
            <td style="padding: 10px 14px; font-size: 13px; color: #4b5563; border-top: 1px solid #e5e7eb;">Remaining Balance</td>
            <td style="padding: 10px 14px; font-size: 13px; font-weight: 600; text-align: right; border-top: 1px solid #e5e7eb;">${safeRemaining}</td>
          </tr>
          <tr>
            <td style="padding: 10px 14px; font-size: 13px; color: #4b5563; border-top: 1px solid #e5e7eb;">Date</td>
            <td style="padding: 10px 14px; font-size: 13px; text-align: right; border-top: 1px solid #e5e7eb;">${safeDate}</td>
          </tr>
          <tr>
            <td style="padding: 10px 14px; font-size: 13px; color: #4b5563; border-top: 1px solid #e5e7eb;">Method</td>
            <td style="padding: 10px 14px; font-size: 13px; text-align: right; border-top: 1px solid #e5e7eb;">${safeMethod}</td>
          </tr>
          ${
            safeRef
              ? `<tr>
                  <td style="padding: 10px 14px; font-size: 13px; color: #4b5563; border-top: 1px solid #e5e7eb;">Reference</td>
                  <td style="padding: 10px 14px; font-size: 13px; text-align: right; border-top: 1px solid #e5e7eb;">${safeRef}</td>
                </tr>`
              : ''
          }
        </table>
        ${
          safeHostedUrl
            ? `<div style="margin: 18px 0;">
                <a href="${escapeHtmlAttr(safeHostedUrl)}" style="display: inline-block; background: #111827; color: #ffffff; text-decoration: none; padding: 10px 18px; border-radius: 4px; font-weight: 600; font-size: 14px;">View Invoice</a>
              </div>`
            : ''
        }
        <p style="margin: 20px 0 0; font-size: 12px; color: #6b7280; border-top: 1px solid #e5e7eb; padding-top: 12px;">
          Sent via <a href="https://www.egretbill.com" style="color: #6b7280;">egretbill.com</a>.
        </p>
      </div>
    `,
      ...(params.pdfFilename && params.pdfBuffer && params.pdfBuffer.length > 0
        ? {
            attachments: [
              {
                filename: sanitizeEmailHeaderValue(params.pdfFilename, 140) || 'receipt.pdf',
                content: params.pdfBuffer,
              },
            ],
          }
        : {}),
    }),
    'payment_receipt.send'
  );

  if (error) {
    console.error('[email] Resend sendPaymentReceiptEmail error:', sanitizeErrorForLog(error));
    return { delivered: false, skipped: false, id: null };
  }

  return { delivered: true, skipped: false, id: data?.id ?? null };
}
