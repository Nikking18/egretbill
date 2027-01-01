import { createHash } from 'node:crypto';
import { policyFor, renderInvoicePdf } from '../../../../lib/pdf/render';
import { loadPublicInvoiceByToken } from '../../../../lib/server/delivery';
import { handleApiError, jsonNoStore, sanitizeErrorForLog } from '../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../lib/server/rateLimit';
import { safeFileName } from '../../../../lib/server/renderRequest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(
  req: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    await enforceRateLimit({
      key: `pubpdf:${ipRateLimitIdentifier(req)}`,
      limit: 20,
      windowSeconds: 300,
      req,
    });

    const { token } = await context.params;
    if (!token || token.length < 16 || token.length > 120) {
      return jsonNoStore({ error: 'not_found', message: 'Invoice link not found.' }, 404);
    }
    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 24);
    await enforceRateLimit({
      key: `pubpdf:tok:${tokenHash}`,
      limit: 30,
      windowSeconds: 300,
      req,
    });
    const bundle = await loadPublicInvoiceByToken(token);
    if (!bundle) {
      return jsonNoStore({ error: 'not_found', message: 'Invoice link not found.' }, 404);
    }
    if (bundle.effectivePlan === 'free' && !bundle.sentAt) {
      return jsonNoStore(
        {
          error: 'plan_required',
          message: 'Hosted client PDF downloads require a sent Pro or Business invoice.',
        },
        403
      );
    }

    const isOpen =
      bundle.invoice.status !== 'Paid' &&
      bundle.invoice.status !== 'Cancelled' &&
      !bundle.invoice.voidedAt;
    const amountDue =
      bundle.invoice.status === 'Paid' ? 0 : Math.max(0, bundle.invoice.balanceDue);
    const renderInvoice =
      !isOpen || amountDue <= 0
        ? { ...bundle.invoice, paymentLink: '' }
        : bundle.invoice;

    const pdfBuffer = await renderInvoicePdf(
      renderInvoice,
      bundle.profile,
      policyFor(bundle.effectivePlan)
    );

    return new Response(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safeFileName(bundle.invoice.invoiceNumber)}"`,
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ApiError') {
      return handleApiError(err);
    }
    console.error('[public-pdf] render error:', sanitizeErrorForLog(err));
    return jsonNoStore(
      { error: 'server_error', message: 'Could not generate invoice PDF.' },
      500
    );
  }
}
