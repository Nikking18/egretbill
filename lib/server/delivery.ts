import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { and, asc, count, eq, gte, inArray } from 'drizzle-orm';
import { getEffectivePlan, getEntitlements, type Plan } from '../entitlements';
import type { BusinessProfile, Invoice, InvoiceAttachment } from '../types';
import { ensureDbReady, type DbOrTx } from './db';
import * as schema from './db/schema';
import { applyIssuerSnapshot, serializeInvoice, serializeProfile } from './serializers';
import { sanitizeSafeUrl } from './schemas';
import { loadOrgLogoDataUri } from './logo';

/**
 * Tiered daily email sending caps (anti-spam warm-up schedule):
 * - First 7 days after workspace creation: 20 emails/day
 * - Days 7–29: 100 emails/day
 * - Day 30+: 250 emails/day
 */
export function getDailyEmailLimit(orgCreatedAt: Date, now: Date = new Date()): number {
  const ageDays = Math.max(0, (now.getTime() - orgCreatedAt.getTime()) / 86_400_000);
  if (ageDays < 7) return 20;
  if (ageDays < 30) return 100;
  return 250;
}

export function utcStartOfDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
}

export async function countEmailsSentToday(
  organizationId: string,
  now: Date = new Date(),
  executor?: DbOrTx
): Promise<number> {
  const db = executor ?? (await ensureDbReady());
  const start = utcStartOfDay(now);
  const [row] = await db
    .select({ total: count() })
    .from(schema.invoiceDeliveries)
    .where(
      and(
        eq(schema.invoiceDeliveries.organizationId, organizationId),
        eq(schema.invoiceDeliveries.channel, 'email'),
        gte(schema.invoiceDeliveries.createdAt, start)
      )
    );
  return Number(row?.total ?? 0);
}

export async function countRecentBounces(
  organizationId: string,
  now: Date = new Date(),
  executor?: DbOrTx
): Promise<number> {
  const db = executor ?? (await ensureDbReady());
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({ total: count() })
    .from(schema.invoiceDeliveries)
    .where(
      and(
        eq(schema.invoiceDeliveries.organizationId, organizationId),
        eq(schema.invoiceDeliveries.channel, 'email'),
        inArray(schema.invoiceDeliveries.status, ['bounced', 'complained']),
        gte(schema.invoiceDeliveries.updatedAt, since)
      )
    );
  return Number(row?.total ?? 0);
}

export function hashVerificationToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function sanitizePlainTextNote(raw: string | undefined): string {
  if (!raw) return '';
  // Strip any HTML tags and normalize whitespace for anti-phishing safety
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 1000);
}

/**
 * Verifies Resend (Svix) webhook HMAC-SHA256 signatures using pure Node crypto.
 * Header format: svix-id, svix-timestamp, svix-signature ("v1,<base64> ...")
 */
export function verifyResendWebhookSignature(params: {
  rawBody: string;
  svixId: string | null;
  svixTimestamp: string | null;
  svixSignature: string | null;
  secret: string;
  nowSeconds?: number;
}): boolean {
  const { rawBody, svixId, svixTimestamp, svixSignature, secret } = params;
  const trimmedSecret = secret?.trim() ?? '';
  if (!svixId || !svixTimestamp || !svixSignature || !trimmedSecret) return false;

  const trimmedTs = svixTimestamp.trim();
  if (!/^\d+$/.test(trimmedTs)) {
    return false;
  }
  const ts = Number(trimmedTs);
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > 300) {
    return false;
  }

  const secretBase64 = trimmedSecret.startsWith('whsec_')
    ? trimmedSecret.slice(6)
    : trimmedSecret;
  const secretBytes = Buffer.from(secretBase64, 'base64');
  if (secretBytes.length === 0) return false;

  const signedPayload = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expected = createHmac('sha256', secretBytes).update(signedPayload).digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');

  const parts = svixSignature
    .split(' ')
    .map((part) => part.trim())
    .filter(Boolean);

  for (const part of parts) {
    const commaIdx = part.indexOf(',');
    if (commaIdx <= 0) continue;
    const version = part.slice(0, commaIdx);
    const sig = part.slice(commaIdx + 1);
    if (version !== 'v1' || !sig) continue;
    const candBuf = Buffer.from(sig, 'utf8');
    if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export interface PublicInvoiceBundle {
  invoice: Invoice;
  profile: BusinessProfile;
  organizationId: string;
  organizationName: string;
  effectivePlan: Plan;
  sentAt: string | null;
  logoBase64: string;
  allowLogoOnExport: boolean;
  reviewLinkUrl: string | null;
  attachments: InvoiceAttachment[];
  stripeConnectChargesEnabled: boolean;
  onlinePayEnabled: boolean;
  /** Internal server-only identifiers; do not pass to client components. */
  stripeConnectAccountId: string | null;
  clientId?: string | null;
}

export async function loadPublicInvoiceByToken(
  token: string
): Promise<PublicInvoiceBundle | null> {
  if (!token || token.length < 16 || token.length > 120) return null;
  const db = await ensureDbReady();

  const [row] = await db
    .select({
      invoice: schema.invoices,
      org: schema.organization,
    })
    .from(schema.invoices)
    .innerJoin(
      schema.organization,
      eq(schema.invoices.organizationId, schema.organization.id)
    )
    .where(eq(schema.invoices.publicToken, token))
    .limit(1);

  if (!row) return null;

  const effectivePlan = getEffectivePlan(row.org);
  // Block public access to Draft invoices (even if previously sent), unsent voided/cancelled invoices,
  // and unentitled Free invoices that were never sent while paid.
  // Preserves previously-sent voided invoices (`sentAt != null && voidedAt != null`).
  if (
    row.invoice.status === 'Draft' ||
    (!row.invoice.sentAt &&
      (row.invoice.voidedAt !== null ||
        row.invoice.status === 'Cancelled' ||
        effectivePlan === 'free'))
  ) {
    return null;
  }

  const [lineRows, profileRow, attachmentRows] = await Promise.all([
    db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, row.invoice.id))
      .orderBy(schema.invoiceLineItems.position),
    db
      .select()
      .from(schema.businessProfiles)
      .where(
        and(
          eq(schema.businessProfiles.organizationId, row.org.id),
          eq(schema.businessProfiles.isDefault, true)
        )
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select()
      .from(schema.invoiceAttachments)
      .where(
        and(
          eq(schema.invoiceAttachments.organizationId, row.org.id),
          eq(schema.invoiceAttachments.invoiceId, row.invoice.id)
        )
      )
      .orderBy(asc(schema.invoiceAttachments.createdAt)),
  ]);

  const entitlements = getEntitlements(effectivePlan);
  const invoice = serializeInvoice(row.invoice, lineRows, attachmentRows);
  const isVoided = Boolean(row.invoice.voidedAt) || row.invoice.status === 'Cancelled';
  const internalClientId = row.invoice.clientId ?? null;
  // Scrub internal/PII fields before exposing public invoice bundle
  invoice.createdByUserId = null;
  invoice.clientId = undefined;
  invoice.convertedFromId = null;
  invoice.reminderEnabled = undefined;
  invoice.reminderSnoozedUntil = null;
  invoice.lateFeeRule = null;
  invoice.lateFeeOptOut = undefined;
  invoice.progressDraw = undefined;
  invoice.lastViewedAt = null;
  invoice.estimateSignerEmail = null;
  if (isVoided) {
    invoice.attachments = [];
  }
  const attachments = isVoided ? [] : (invoice.attachments ?? []);
  const profile = applyIssuerSnapshot(
    serializeProfile(profileRow),
    row.invoice.issuerSnapshot
  );

  const logoBase64 = entitlements.logoOnExport
    ? await loadOrgLogoDataUri(profileRow?.logoStorageKey)
    : '';

  profile.logoUrl = null; // Public page uses inline sanitized base64 only when entitled
  profile.logoBase64 = logoBase64;
  // Never expose workspace-level defaults or internal email verification state in public client payloads
  profile.defaultNotes = '';
  profile.defaultTerms = '';
  profile.defaultPaymentLink = '';
  delete profile.defaultPaymentInstructions;
  profile.emailVerified = undefined;

  const stripeConnectChargesEnabled = Boolean(row.org.stripeConnectChargesEnabled);
  const stripeConnectAccountId = row.org.stripeConnectAccountId?.trim() || null;
  const onlinePayEnabled = false;

  return {
    invoice,
    profile,
    organizationId: row.org.id,
    organizationName: row.org.name,
    effectivePlan,
    sentAt: row.invoice.sentAt ? row.invoice.sentAt.toISOString() : null,
    logoBase64,
    allowLogoOnExport: entitlements.logoOnExport,
    reviewLinkUrl:
      sanitizeSafeUrl(row.org.reviewLinkUrl, ['https:'], {
        rejectPrivateHosts: true,
      }) || null,
    attachments,
    stripeConnectChargesEnabled,
    onlinePayEnabled,
    stripeConnectAccountId,
    clientId: internalClientId,
  };
}
