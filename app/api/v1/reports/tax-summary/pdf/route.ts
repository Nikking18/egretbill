import { writeAuditLog } from '../../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../../lib/server/db';
import { ApiError, handleApiError } from '../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../lib/server/session';
import { buildWorkspaceTaxSummary } from '../../../../../../lib/server/taxSummary';
import { renderTaxSummaryPdf } from '../../../../../../lib/pdf/render';
import type { TaxFilingProfile } from '../../../../../../lib/pdf/TaxSummaryDocument';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    assertPermission(ctx, 'client:read');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Tax filing summary PDFs require a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `tax-summary-pdf:${ctx.organization.id}`,
      limit: 20,
      windowSeconds: 300,
      req,
    });

    const { searchParams } = new URL(req.url);
    const rawProfile = (searchParams.get('profile') || 'us').trim().toLowerCase();
    const filingProfile: TaxFilingProfile = rawProfile === 'ca' ? 'ca' : 'us';
    const includeDrafts = searchParams.get('includeDrafts') === 'true';

    const db = await ensureDbReady();
    const summary = await buildWorkspaceTaxSummary(db, ctx.organization.id, {
      taxYear: searchParams.get('taxYear'),
      regime: searchParams.get('regime'),
      from: searchParams.get('from'),
      to: searchParams.get('to'),
      includeDrafts,
    });

    const pdfBuf = await renderTaxSummaryPdf(summary, filingProfile);

    await writeAuditLog({
      organizationId: ctx.organization.id,
      actorUserId: ctx.user.id,
      actorType: 'user',
      actorRole: ctx.role,
      action: 'report.tax_summary_pdf_downloaded',
      entityType: 'organization',
      entityId: ctx.organization.id,
      diff: {
        period: summary.period.label,
        filingProfile,
        invoiceCount: summary.matchingInvoiceIds.length,
      },
      req,
    });

    const safeSlug = (summary.period.label || 'all')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();

    return new Response(new Uint8Array(pdfBuf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="egretbill-tax-summary-${filingProfile}-${safeSlug || 'period'}.pdf"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
