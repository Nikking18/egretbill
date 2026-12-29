import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { writeAuditLog } from './audit';
import type { AppDb, DbOrTx } from './db';
import * as schema from './db/schema';
import { sanitizeInboundEmailHtml } from './email';

export type InboundAliasKind = 'bill' | 'ar';
export type SenderAuthStatus = 'pass' | 'fail' | 'unknown';

export interface ParsedInboundRoutingAddress {
  kind: InboundAliasKind;
  slug: string;
  hmac: string;
  address: string;
}

function getInboundRoutingSecret(): string {
  return (
    process.env.RESEND_WEBHOOK_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim() ||
    process.env.IP_HASH_PEPPER?.trim() ||
    'egretbill-dev-inbound'
  );
}

function getAllowedInboundDomains(): string[] {
  const domains = new Set<string>(['egretbill.com', 'mail.egretbill.com']);
  const envDomain = process.env.RESEND_EMAIL_DOMAIN?.trim().toLowerCase();
  if (envDomain) {
    domains.add(envDomain);
    if (envDomain.startsWith('mail.') && envDomain.length > 5) {
      domains.add(envDomain.slice(5));
    }
  }
  return Array.from(domains);
}

function extractBareEmail(address: string): string {
  const match = address.match(/<([^>]+)>/);
  return (match ? match[1] : address).trim().toLowerCase();
}

export function computeInboundAliasHmac(
  kind: InboundAliasKind,
  slug: string
): string {
  return createHmac('sha256', getInboundRoutingSecret())
    .update(`inbound_alias:${kind}:${slug.toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
}

export function buildOrgInboundAddress(
  kind: InboundAliasKind,
  slug: string
): string {
  const domain = process.env.RESEND_EMAIL_DOMAIN?.trim().toLowerCase() || 'mail.egretbill.com';
  const safeSlug = slug.trim().toLowerCase();
  const hmac = computeInboundAliasHmac(kind, safeSlug);
  return `${kind}+${safeSlug}.${hmac}@${domain}`;
}

export function parseInboundRoutingAddress(
  recipients: readonly string[]
): ParsedInboundRoutingAddress | null {
  const allowedDomains = getAllowedInboundDomains();
  for (const raw of recipients) {
    const bare = extractBareEmail(raw || '');
    const atIdx = bare.lastIndexOf('@');
    if (atIdx <= 0) continue;
    const localPart = bare.slice(0, atIdx);
    const domain = bare.slice(atIdx + 1);
    if (!allowedDomains.includes(domain)) continue;

    const match = /^(bill|ar)\+([a-z0-9_-]{3,48})\.([0-9a-f]{12})$/i.exec(localPart);
    if (!match) continue;

    const kind = match[1].toLowerCase() as InboundAliasKind;
    const slug = match[2].toLowerCase();
    const providedHmac = match[3].toLowerCase();
    const expectedHmac = computeInboundAliasHmac(kind, slug);

    const a = Buffer.from(expectedHmac, 'utf8');
    const b = Buffer.from(providedHmac, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) {
      return { kind, slug, hmac: providedHmac, address: bare };
    }
  }
  return null;
}

export function extractSenderAuthStatus(
  headers?:
    | Record<string, string | string[] | undefined>
    | Array<{ name?: string; value?: string }>
    | null
): SenderAuthStatus {
  if (!headers) return 'unknown';

  const authResultsValues: string[] = [];
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h?.name?.toLowerCase() === 'authentication-results' && typeof h.value === 'string') {
        authResultsValues.push(h.value);
      }
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== 'authentication-results') continue;
      if (typeof v === 'string') authResultsValues.push(v);
      else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === 'string') authResultsValues.push(item);
        }
      }
    }
  }

  if (authResultsValues.length === 0) {
    return 'unknown';
  }

  const combined = authResultsValues.join('; ').toLowerCase();
  const hasFail = /\b(?:spf|dkim|dmarc)=(?:fail|softfail|permerror|temperror)\b/.test(combined);
  if (hasFail) return 'fail';

  const spfPass = /\bspf=pass\b/.test(combined);
  const dkimPass = /\bdkim=pass\b/.test(combined);
  const dmarcPass = /\bdmarc=pass\b/.test(combined);

  // Fail closed to 'unknown' unless explicit authentication passes are present
  if ((spfPass || dkimPass) && dmarcPass) {
    return 'pass';
  }
  if (spfPass && dkimPass) {
    return 'pass';
  }
  return 'unknown';
}

export function stripHtmlToPlainText(rawHtml: string): string {
  const safeHtml = sanitizeInboundEmailHtml(rawHtml);
  return safeHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function ensureOrgInboundSlug(
  db: DbOrTx,
  organizationId: string
): Promise<string> {
  const [org] = await db
    .select({
      id: schema.organization.id,
      slug: schema.organization.slug,
      inboundAddressSlug: schema.organization.inboundAddressSlug,
    })
    .from(schema.organization)
    .where(eq(schema.organization.id, organizationId))
    .limit(1);

  if (!org) {
    throw new Error(`Organization not found: ${organizationId}`);
  }
  if (org.inboundAddressSlug) {
    return org.inboundAddressSlug;
  }

  const base = org.slug
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  const candidate =
    base.length >= 3
      ? `${base}-${randomBytes(3).toString('hex')}`
      : `org-${randomBytes(5).toString('hex')}`;

  const [updated] = await db
    .update(schema.organization)
    .set({
      inboundAddressSlug: candidate,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.organization.id, organizationId),
        isNull(schema.organization.inboundAddressSlug)
      )
    )
    .returning({ inboundAddressSlug: schema.organization.inboundAddressSlug });

  if (updated?.inboundAddressSlug) {
    return updated.inboundAddressSlug;
  }

  const [reread] = await db
    .select({ inboundAddressSlug: schema.organization.inboundAddressSlug })
    .from(schema.organization)
    .where(eq(schema.organization.id, organizationId))
    .limit(1);
  return reread?.inboundAddressSlug || candidate;
}

export interface HandleArReplyResult {
  handled: boolean;
  reason?: string;
  organizationId?: string;
  pausedInvoiceIds?: string[];
  threadId?: string;
  senderAuthStatus?: SenderAuthStatus;
}

/**
 * Deterministic auto-pause on ANY direct client email reply routed to
 * `ar+{slug}.{hmac12}@mail.egretbill.com` — halts reminders immediately
 * before any AI classification runs.
 */
export async function handleArInboundEmailReply(
  db: AppDb,
  params: {
    routing: ParsedInboundRoutingAddress;
    emailId: string;
    from: string;
    subject: string;
    text?: string | null;
    html?: string | null;
    headers?: Record<string, string | string[] | undefined> | Array<{ name?: string; value?: string }> | null;
    now?: Date;
  }
): Promise<HandleArReplyResult> {
  const now = params.now ?? new Date();
  const [org] = await db
    .select({ id: schema.organization.id })
    .from(schema.organization)
    .where(eq(schema.organization.inboundAddressSlug, params.routing.slug))
    .limit(1);

  if (!org) {
    return { handled: false, reason: 'org_not_found' };
  }

  const senderEmail = extractBareEmail(params.from || '');
  const senderAuthStatus = extractSenderAuthStatus(params.headers);
  const subject = (params.subject || '(no subject)').slice(0, 200);
  const sanitizedText = (
    params.text?.trim() ||
    (params.html ? stripHtmlToPlainText(params.html) : '')
  ).slice(0, 12_000);

  // Match open invoices in THIS org by invoice number mentioned in subject OR sender email
  const openInvoices = await db
    .select({
      id: schema.invoices.id,
      invoiceNumber: schema.invoices.invoiceNumber,
      clientId: schema.invoices.clientId,
      clientSnapshot: schema.invoices.clientSnapshot,
      reminderEnabled: schema.invoices.reminderEnabled,
    })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, org.id),
        inArray(schema.invoices.status, ['Sent', 'Viewed', 'Overdue']),
        isNull(schema.invoices.voidedAt),
        gt(schema.invoices.balanceDueMu, 0)
      )
    );

  const subjectUpper = subject.toUpperCase();
  const matched = openInvoices.filter((inv) => {
    const numMatch =
      inv.invoiceNumber.trim().length >= 3 &&
      subjectUpper.includes(inv.invoiceNumber.trim().toUpperCase());
    const emailMatch =
      Boolean(senderEmail) &&
      (inv.clientSnapshot?.email || '').trim().toLowerCase() === senderEmail;
    return numMatch || emailMatch;
  });

  const primaryInv = matched[0] ?? null;
  const pausedInvoiceIds = matched.map((inv) => inv.id);

  const outcome = await db.transaction(async (tx) => {
    if (pausedInvoiceIds.length > 0) {
      await tx
        .update(schema.invoices)
        .set({
          reminderEnabled: false,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.invoices.organizationId, org.id),
            inArray(schema.invoices.id, pausedInvoiceIds)
          )
        );
    }

    const existingThreads = primaryInv
      ? await tx
          .select()
          .from(schema.arInboxThreads)
          .where(
            and(
              eq(schema.arInboxThreads.organizationId, org.id),
              eq(schema.arInboxThreads.invoiceId, primaryInv.id)
            )
          )
          .limit(1)
      : [];

    let thread = existingThreads[0] ?? null;
    if (thread) {
      [thread] = await tx
        .update(schema.arInboxThreads)
        .set({
          status: 'open',
          autoRemindersPaused: true,
          pauseReason: 'Auto-paused on client email reply',
          lastIntent: thread.lastIntent || 'client_reply',
          lastMessageAt: now,
          updatedAt: now,
        })
        .where(eq(schema.arInboxThreads.id, thread.id))
        .returning();
    } else {
      [thread] = await tx
        .insert(schema.arInboxThreads)
        .values({
          organizationId: org.id,
          invoiceId: primaryInv?.id ?? null,
          clientId: primaryInv?.clientId ?? null,
          clientEmail: senderEmail,
          subject,
          status: 'open',
          lastIntent: 'client_reply',
          autoRemindersPaused: true,
          pauseReason: 'Auto-paused on client email reply',
          lastMessageAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    }

    await tx.insert(schema.arThreadMessages).values({
      organizationId: org.id,
      threadId: thread.id,
      direction: 'inbound',
      channel: 'email',
      providerMessageId: params.emailId,
      fromAddress: senderEmail,
      sanitizedText,
      intentClassification: 'client_reply',
      replyStatus: 'none',
      createdAt: now,
    });

    const auditRow = await writeAuditLog(
      {
        organizationId: org.id,
        actorType: 'webhook',
        actorRole: 'system',
        action: 'ar.auto_pause_on_reply',
        entityType: 'ar_inbox_thread',
        entityId: thread.id,
        diff: {
          emailId: params.emailId,
          senderAuthStatus,
          pausedInvoiceCount: pausedInvoiceIds.length,
          invoiceId: primaryInv?.id ?? null,
        },
      },
      tx
    );

    await tx.insert(schema.agentActions).values({
      organizationId: org.id,
      actionType: 'ar.auto_pause_on_reply',
      entityType: 'ar_inbox_thread',
      entityId: thread.id,
      trustMode: 'deterministic',
      reasoning:
        pausedInvoiceIds.length > 0
          ? `Paused automated reminders on ${pausedInvoiceIds.length} open invoice(s) immediately upon receiving client reply.`
          : 'Logged client reply in AR Inbox with auto-pause enabled.',
      evidenceRefsJson: {
        emailId: params.emailId,
        pausedInvoiceIds,
        senderAuthStatus,
      },
      undoPayloadJson:
        pausedInvoiceIds.length > 0
          ? { resumeInvoiceIds: pausedInvoiceIds, threadId: thread.id }
          : null,
      auditLogId: auditRow.id,
      status: 'executed',
      createdAt: now,
    });

    return { threadId: thread.id };
  });

  return {
    handled: true,
    organizationId: org.id,
    pausedInvoiceIds,
    threadId: outcome.threadId,
    senderAuthStatus,
  };
}
