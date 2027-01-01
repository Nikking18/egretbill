import { waitUntil } from '@vercel/functions';
import { NextResponse } from 'next/server';
import type { BusinessProfile, Invoice } from '../../../lib/types';
import { getEntitlements } from '../../../lib/entitlements';
import { renderInvoicePdf, policyFor } from '../../../lib/pdf/render';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  readRequestTextWithLimit,
  sanitizeErrorForLog,
} from '../../../lib/server/http';
import { clientIp, dailyIpHash } from '../../../lib/server/ip';
import { loadOrgLogoDataUri } from '../../../lib/server/logo';
import {
  consumeFreeMonthlyQuota,
  recordUnlimitedPdfExport,
  refundFreeMonthlyQuota,
} from '../../../lib/server/monthlyQuota';
import { consumeGuestQuota, refundGuestQuota } from '../../../lib/server/quota';
import { assertPermission } from '../../../lib/server/permissions';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../lib/server/rateLimit';
import { getOptionalOrgContext } from '../../../lib/server/session';
import { validateAndSanitizeDrawnSignature } from '../../../lib/server/signatures';
import { verifyTurnstile } from '../../../lib/server/turnstile';
import {
  invoiceContentHash,
  MAX_RENDER_BODY_BYTES,
  RenderRequestSchema,
  safeFileName,
} from '../../../lib/server/renderRequest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const AUTH_PDF_BURST_LIMIT = 60;
const AUTH_PDF_BURST_WINDOW_SECONDS = 60;

function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);

    const contentType = (req.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return json(
        {
          error: 'unsupported_media_type',
          message: 'Content-Type must be application/json.',
        },
        415
      );
    }

    await enforceRateLimit({
      key: `pdf:pre:${ipRateLimitIdentifier(req)}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const ctx = await getOptionalOrgContext(req);
    let guestIp: string | null = null;
    let guestIpHash: string | null = null;

    if (!ctx) {
      guestIp = clientIp(req.headers);
      guestIpHash = dailyIpHash(guestIp);
      await enforceRateLimit({
        key: `pdf:guest:${guestIpHash}`,
        limit: 20,
        windowSeconds: 60,
        req,
      });
    }

    const raw = await readRequestTextWithLimit(
      req,
      MAX_RENDER_BODY_BYTES,
      'Invoice is too large to render.'
    );

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(raw);
    } catch {
      return json(
        {
          error: 'validation_error',
          message: 'The invoice data is invalid.',
        },
        400
      );
    }

    // For unauthenticated Guest callers, verify Turnstile BEFORE running full Zod/2.9MB logo regex validation.
    if (!ctx) {
      const rawObj =
        rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)
          ? (rawJson as Record<string, unknown>)
          : null;
      const turnstileToken =
        typeof rawObj?.turnstileToken === 'string' ? rawObj.turnstileToken : undefined;
      const human = await verifyTurnstile(turnstileToken, guestIp!);
      if (!human) {
        return json(
          {
            error: 'bot_check',
            message: 'Security check failed. Please refresh the page and try again.',
          },
          403
        );
      }
    }

    const parsedResult = RenderRequestSchema.safeParse(rawJson);
    if (!parsedResult.success) {
      const details = parsedResult.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`);
      return json(
        {
          error: 'validation_error',
          message: 'The invoice data is invalid.',
          details,
        },
        400
      );
    }
    const parsed = parsedResult.data;

    const invoice = parsed.invoice as Invoice;
    const profile = parsed.profile as BusinessProfile;

    // Branch 1: Anonymous Guest (Stage 1 path — zero Postgres wake)
    if (!ctx) {
      const ipHash = guestIpHash!;

      if (invoice.estimateSignatureType === 'drawn' && invoice.estimateSignatureData) {
        invoice.estimateSignatureData = await validateAndSanitizeDrawnSignature(
          invoice.estimateSignatureData
        );
      }

      const contentHash = invoiceContentHash({
        invoice,
        profile: { ...profile, logoBase64: '' },
      });

      const quota = await consumeGuestQuota(ipHash, contentHash);
      const quotaHeaders: Record<string, string> = {
        'X-Plan': 'guest',
        'X-Quota-Limit': String(quota.limit),
        'X-Quota-Remaining': String(quota.remaining),
        'X-Quota-Reset': quota.resetsAt,
        'X-Quota-Period': 'day',
      };
      if (!quota.allowed) {
        const parsedResetMs = Date.parse(quota.resetsAt);
        const retryAfterSec = Number.isFinite(parsedResetMs)
          ? Math.max(1, Math.ceil((parsedResetMs - Date.now()) / 1000))
          : 60;
        return json(
          {
            error: 'quota',
            plan: 'guest',
            message: `You've used your ${quota.limit} free guest PDFs for today on this network.`,
            quota: {
              limit: quota.limit,
              used: quota.used,
              remaining: 0,
              period: 'day',
              resetsAt: quota.resetsAt,
            },
          },
          429,
          { ...quotaHeaders, 'Retry-After': String(retryAfterSec) }
        );
      }

      try {
        const guestPdfInvoice: Invoice = getEntitlements('free').estimateAgreements
          ? invoice
          : {
              ...invoice,
              agreementTitle: undefined,
              agreementBody: undefined,
              agreementAcceptedAt: undefined,
            };
        const pdf = await renderInvoicePdf(guestPdfInvoice, profile, policyFor('guest'));
        return pdfResponse(pdf, invoice.invoiceNumber, quotaHeaders);
      } catch (err) {
        if (!quota.retry) await refundGuestQuota(ipHash, contentHash);
        if (err instanceof ApiError) {
          return handleApiError(err);
        }
        console.error('[pdf] render failed:', sanitizeErrorForLog(err));
        return json(
          {
            error: 'server_error',
            message: 'Could not generate the PDF. Please try again.',
          },
          500
        );
      }
    }

    // Prevent read-only VIEWER/APPROVERs from submitting arbitrary client JSON to be stamped with the org's logo.
    // Read-only roles download authoritative saved PDFs via GET /api/v1/invoices/[id]/pdf instead.
    assertPermission(ctx, 'invoice:write_draft');

    // Authenticated burst rate limit (60 renders / 60s per org across Free, Pro Trial, Pro, and Business)
    // Prevents a compromised account or runaway script from DoS'ing serverless PDF rendering.
    await enforceRateLimit({
      key: `pdf:org:${ctx.organization.id}`,
      limit: AUTH_PDF_BURST_LIMIT,
      windowSeconds: AUTH_PDF_BURST_WINDOW_SECONDS,
      req,
    });

    if (invoice.estimateSignatureType === 'drawn' && invoice.estimateSignatureData) {
      invoice.estimateSignatureData = await validateAndSanitizeDrawnSignature(
        invoice.estimateSignatureData
      );
    }

    // Branch 2: Signed-in Free Workspace (10 PDFs/month, watermark-free, no custom logo on export)
    if (ctx.effectivePlan === 'free') {
      const contentHash = invoiceContentHash({
        invoice,
        profile: { ...profile, logoBase64: '' },
      });
      const quota = await consumeFreeMonthlyQuota(ctx.organization.id, contentHash);
      const quotaHeaders: Record<string, string> = {
        'X-Plan': 'free',
        'X-Quota-Limit': String(quota.limit),
        'X-Quota-Remaining': String(quota.remaining),
        'X-Quota-Reset': quota.resetsAt,
        'X-Quota-Period': 'month',
      };

      if (!quota.allowed) {
        const parsedResetMs = Date.parse(quota.resetsAt);
        const retryAfterSec = Number.isFinite(parsedResetMs)
          ? Math.max(1, Math.ceil((parsedResetMs - Date.now()) / 1000))
          : 60;
        return json(
          {
            error: 'quota',
            plan: 'free',
            message:
              "You've used your 10 free PDFs for this month. Upgrade to Pro for unlimited PDFs and custom logos.",
            quota: {
              limit: quota.limit,
              used: quota.used,
              remaining: 0,
              period: 'month',
              resetsAt: quota.resetsAt,
            },
          },
          429,
          { ...quotaHeaders, 'Retry-After': String(retryAfterSec) }
        );
      }

      try {
        const safeFreeProfile: BusinessProfile = { ...profile, logoBase64: '' };
        const freePdfInvoice: Invoice = getEntitlements('free').estimateAgreements
          ? invoice
          : {
              ...invoice,
              agreementTitle: undefined,
              agreementBody: undefined,
              agreementAcceptedAt: undefined,
            };
        const pdf = await renderInvoicePdf(
          freePdfInvoice,
          safeFreeProfile,
          policyFor('free')
        );
        return pdfResponse(pdf, invoice.invoiceNumber, quotaHeaders);
      } catch (err) {
        if (!quota.retry) {
          await refundFreeMonthlyQuota(ctx.organization.id, contentHash);
        }
        if (err instanceof ApiError) {
          return handleApiError(err);
        }
        console.error('[pdf] free render failed:', sanitizeErrorForLog(err));
        return json(
          {
            error: 'server_error',
            message: 'Could not generate the PDF. Please try again.',
          },
          500
        );
      }
    }

    // Branch 3: Pro Trial / Pro / Business (unlimited PDFs + server-loaded sanitized cloud logo)
    try {
      const dbProfile = await ctx.scoped.getDefaultProfile();
      const cloudLogo = await loadOrgLogoDataUri(dbProfile?.logoStorageKey);
      const safeCloudProfile: BusinessProfile = {
        ...profile,
        logoBase64: cloudLogo,
      };
      const pdf = await renderInvoicePdf(
        invoice,
        safeCloudProfile,
        policyFor(ctx.effectivePlan)
      );
      const recordPromise = recordUnlimitedPdfExport(ctx.organization.id);
      try {
        waitUntil(recordPromise);
      } catch {
        void recordPromise;
      }
      return pdfResponse(pdf, invoice.invoiceNumber, {
        'X-Plan': ctx.effectivePlan,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        return handleApiError(err);
      }
      console.error('[pdf] pro render failed:', sanitizeErrorForLog(err));
      return json(
        {
          error: 'server_error',
          message: 'Could not generate the PDF. Please try again.',
        },
        500
      );
    }
  } catch (err) {
    if (err instanceof ApiError) {
      return handleApiError(err);
    }
    return handleApiError(err);
  }
}

function pdfResponse(
  pdf: Buffer,
  invoiceNumber: string,
  extra: Record<string, string>
) {
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeFileName(invoiceNumber)}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      ...extra,
    },
  });
}
