import { and, count, eq, gte, inArray, isNull, lte, notLike, sql } from 'drizzle-orm';
import { getCurrencyFractionDigits } from '../csvExport';
import type { DbOrTx } from './db';
import * as schema from './db/schema';
import {
  assertSingleRecipientEmail,
  getResendClient,
  sanitizeEmailHeaderValue,
  withResendTimeout,
} from './email';
import { fromMinorUnits } from './money';
import { sanitizeSafeUrl } from './schemas';
import {
  buildWorkspaceTaxSummary,
  getIrs1099NecThresholdUsd,
  type CraGstCliffSummary,
} from './taxSummary';

export interface WeeklyCashDigest {
  generatedAtIso: string;
  isoWeekKey: string;
  collectedLast7dByCurrency: Record<string, number>;
  openOverdueCount: number;
  openOverdueTotalByCurrency: Record<string, number>;
  dueNext7dCount: number;
  pendingDraftsCount: number;
  openDisputesCount: number;
  threshold1099Usd: number;
  craGstCliff: CraGstCliffSummary | null;
}

export function getIsoWeekKey(now: Date = new Date()): string {
  const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export async function buildWeeklyCashDigest(
  db: DbOrTx,
  organizationId: string,
  now: Date = new Date()
): Promise<WeeklyCashDigest> {
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
  const todayIso = now.toISOString().slice(0, 10);
  const next7Iso = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  const year = now.getUTCFullYear();

  const [paidRows, overdueRows, dueSoonRow, draftsRow, disputesRow, taxSummary] =
    await Promise.all([
      db
        .select({
          invoiceId: schema.payments.invoiceId,
          currencyCode: schema.payments.currencyCode,
          amountMu: schema.payments.amountMu,
          refundedMu: schema.payments.refundedMu,
        })
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.organizationId, organizationId),
            eq(schema.payments.direction, 'inbound'),
            eq(schema.payments.status, 'succeeded'),
            notLike(schema.payments.idempotencyKey, 'deposit_carryover:%'),
            gte(schema.payments.paidAt, sevenDaysAgo)
          )
        ),
      db
        .select({
          currencyCode: schema.invoices.currencyCode,
          balanceDueMu: schema.invoices.balanceDueMu,
        })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, organizationId),
            inArray(schema.invoices.status, ['Sent', 'Viewed', 'Overdue']),
            isNull(schema.invoices.voidedAt),
            sql`${schema.invoices.balanceDueMu} > 0`,
            sql`${schema.invoices.dueDate} IS NOT NULL AND ${schema.invoices.dueDate} < ${todayIso}`,
            sql`coalesce(${schema.invoices.issuerSnapshot}->>'documentType', 'invoice') NOT IN ('quote', 'estimate', 'receipt')`
          )
        ),
      db
        .select({ total: count() })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, organizationId),
            inArray(schema.invoices.status, ['Sent', 'Viewed']),
            isNull(schema.invoices.voidedAt),
            sql`${schema.invoices.balanceDueMu} > 0`,
            gte(schema.invoices.dueDate, todayIso),
            lte(schema.invoices.dueDate, next7Iso),
            sql`coalesce(${schema.invoices.issuerSnapshot}->>'documentType', 'invoice') NOT IN ('quote', 'estimate', 'receipt')`
          )
        ),
      db
        .select({ total: count() })
        .from(schema.inboundDrafts)
        .where(
          and(
            eq(schema.inboundDrafts.organizationId, organizationId),
            eq(schema.inboundDrafts.reviewStatus, 'pending')
          )
        ),
      db
        .select({ total: count() })
        .from(schema.arInboxThreads)
        .where(
          and(
            eq(schema.arInboxThreads.organizationId, organizationId),
            eq(schema.arInboxThreads.status, 'disputed')
          )
        ),
      buildWorkspaceTaxSummary(db, organizationId, { taxYear: year, regime: 'calendar' }),
    ]);

  const paidInvIds = Array.from(
    new Set(paidRows.map((r) => r.invoiceId).filter((id): id is string => Boolean(id)))
  );
  const invalidPayInvIds = new Set<string>();
  for (let i = 0; i < paidInvIds.length; i += 500) {
    const idChunk = paidInvIds.slice(i, i + 500);
    const linkedInvs = await db
      .select({
        id: schema.invoices.id,
        status: schema.invoices.status,
        voidedAt: schema.invoices.voidedAt,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          inArray(schema.invoices.id, idChunk)
        )
      );
    for (const inv of linkedInvs) {
      const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
      if (inv.voidedAt || inv.status === 'Cancelled' || docType === 'quote' || docType === 'estimate') {
        invalidPayInvIds.add(inv.id);
      }
    }
  }

  const paidMuByCurrency = new Map<string, number>();
  for (const r of paidRows) {
    if (r.invoiceId && invalidPayInvIds.has(r.invoiceId)) continue;
    const cc = r.currencyCode.trim().toUpperCase() || 'USD';
    const net = Math.max(0, r.amountMu - r.refundedMu);
    if (net > 0) paidMuByCurrency.set(cc, (paidMuByCurrency.get(cc) ?? 0) + net);
  }
  const collectedLast7dByCurrency: Record<string, number> = {};
  for (const [cc, mu] of paidMuByCurrency) {
    collectedLast7dByCurrency[cc] = fromMinorUnits(mu, cc);
  }

  const overdueMuByCurrency = new Map<string, number>();
  for (const r of overdueRows) {
    const cc = r.currencyCode.trim().toUpperCase() || 'USD';
    overdueMuByCurrency.set(cc, (overdueMuByCurrency.get(cc) ?? 0) + Math.max(0, r.balanceDueMu));
  }
  const openOverdueTotalByCurrency: Record<string, number> = {};
  for (const [cc, mu] of overdueMuByCurrency) {
    openOverdueTotalByCurrency[cc] = fromMinorUnits(mu, cc);
  }

  return {
    generatedAtIso: now.toISOString(),
    isoWeekKey: getIsoWeekKey(now),
    collectedLast7dByCurrency,
    openOverdueCount: overdueRows.length,
    openOverdueTotalByCurrency,
    dueNext7dCount: Number(dueSoonRow[0]?.total ?? 0),
    pendingDraftsCount: Number(draftsRow[0]?.total ?? 0),
    openDisputesCount: Number(disputesRow[0]?.total ?? 0),
    threshold1099Usd: getIrs1099NecThresholdUsd(year),
    craGstCliff: taxSummary.craGstCliff,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function sendWeeklyCashDigestEmail(params: {
  to: string;
  businessName: string;
  digest: WeeklyCashDigest;
  dashboardUrl?: string;
}): Promise<{ id: string | null; delivered: boolean; simulated?: boolean }> {
  const safeTo = assertSingleRecipientEmail(params.to, 'weekly cash digest');
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const safeBiz =
    sanitizeEmailHeaderValue(params.businessName.replace(/[<>]/g, ' '), 100) || 'Your Workspace';
  const subject = sanitizeEmailHeaderValue(
    `Weekly Cash Digest — ${safeBiz} (${params.digest.isoWeekKey})`,
    220
  );
  const dashboardUrl =
    sanitizeSafeUrl(params.dashboardUrl, ['https:', 'http:'], {
      rejectPrivateHosts: true,
    }) || 'https://www.egretbill.com/autopilot';

  const collectedStr =
    Object.entries(params.digest.collectedLast7dByCurrency)
      .map(([cc, amt]) => `${cc} ${amt.toFixed(getCurrencyFractionDigits(cc))}`)
      .join(' · ') || 'No payments recorded';
  const overdueStr =
    Object.entries(params.digest.openOverdueTotalByCurrency)
      .map(([cc, amt]) => `${cc} ${amt.toFixed(getCurrencyFractionDigits(cc))}`)
      .join(' · ') || 'None';

  if (!apiKey) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY is required in production to send Weekly Cash Digest.');
    }
    return { id: `dev_digest_${Date.now()}`, delivered: true, simulated: true };
  }

  const fromDomain = process.env.RESEND_EMAIL_DOMAIN?.trim() || 'mail.egretbill.com';
  const from = `EgretBill Autopilot <invoices@${fromDomain}>`;
  const digestYear = Number(params.digest.generatedAtIso?.slice(0, 4)) || new Date().getUTCFullYear();
  const text = [
    `Weekly Cash Digest for ${safeBiz} (${params.digest.isoWeekKey})`,
    `Collected last 7 days: ${collectedStr}`,
    `Overdue open invoices: ${params.digest.openOverdueCount} (${overdueStr})`,
    `Due in next 7 days: ${params.digest.dueNext7dCount}`,
    `Pending drafts to approve: ${params.digest.pendingDraftsCount}`,
    `Open disputes (auto-paused): ${params.digest.openDisputesCount}`,
    `US ${digestYear} 1099-NEC vendor threshold: $${params.digest.threshold1099Usd.toLocaleString('en-US')}`,
    params.digest.craGstCliff
      ? `CRA GST/HST $30K CAD cliff status: ${params.digest.craGstCliff.status.toUpperCase()} (Single Q: CAD ${params.digest.craGstCliff.singleQuarterMaxCad}, Rolling 4Q: CAD ${params.digest.craGstCliff.rollingFourQuartersMaxCad})`
      : '',
    `Open Autopilot: ${dashboardUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  const safeBizHtml = escapeHtml(safeBiz);
  const collectedStrHtml = escapeHtml(collectedStr);
  const overdueStrHtml = escapeHtml(overdueStr);
  const dashboardUrlHtml = escapeHtml(dashboardUrl);

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0d1912;background:#f5f8f5;">
      <div style="background:#112a1f;color:#ffffff;padding:18px 20px;border-radius:10px 10px 0 0;">
        <p style="margin:0;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#9fe870;font-weight:700;">EgretBill Autopilot · Weekly Cash Digest</p>
        <h2 style="margin:6px 0 0;font-size:20px;font-weight:800;">${safeBizHtml}</h2>
      </div>
      <div style="background:#ffffff;padding:20px;border:1px solid #d4dfd7;border-top:none;border-radius:0 0 10px 10px;font-size:13px;line-height:1.6;">
        <p style="margin:0 0 8px;"><strong>Collected (last 7 days):</strong> ${collectedStrHtml}</p>
        <p style="margin:0 0 8px;"><strong>Overdue open invoices:</strong> ${params.digest.openOverdueCount} (${overdueStrHtml})</p>
        <p style="margin:0 0 8px;"><strong>Due in next 7 days:</strong> ${params.digest.dueNext7dCount}</p>
        <p style="margin:0 0 8px;"><strong>Pending drafts awaiting 1-tap approval:</strong> ${params.digest.pendingDraftsCount}</p>
        <p style="margin:0 0 14px;"><strong>Open disputes (auto-paused):</strong> ${params.digest.openDisputesCount}</p>
        <a href="${dashboardUrlHtml}" style="display:inline-block;padding:10px 18px;background:#9fe870;color:#0b1f16;font-weight:700;text-decoration:none;border-radius:999px;">Review in Autopilot</a>
      </div>
    </div>
  `;

  const resend = getResendClient(apiKey);
  const { data, error } = await withResendTimeout(
    resend.emails.send({ from, to: safeTo, subject, text, html }),
    'weekly_digest.send'
  );
  if (error) {
    throw new Error(error.message || 'Failed to send weekly digest email.');
  }
  return { id: data?.id ?? null, delivered: true };
}
