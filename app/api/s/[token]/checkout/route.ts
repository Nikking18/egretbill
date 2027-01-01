import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getPaymentProvider } from '../../../../../lib/adapters/paymentProvider';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  isUuid,
  jsonNoStore,
  readFormDataWithLimit,
  readRequestTextWithLimit,
} from '../../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';
import { loadPublicStatementByToken } from '../../../../../lib/server/statements';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const StatementCheckoutSchema = z.object({
  currencyCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  invoiceId: z.string().trim().optional(),
  provider: z.enum(['stripe_connect', 'byo_link']).optional(),
});

async function parseCheckoutBody(req: Request): Promise<{
  input: z.infer<typeof StatementCheckoutSchema>;
  isFormSubmit: boolean;
}> {
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('multipart/form-data')) {
    const form = await readFormDataWithLimit(
      req,
      16_000,
      'Request payload is too large.'
    );
    const rawCurrency = form.get('currencyCode');
    const rawInvoiceId = form.get('invoiceId');
    const rawProvider = form.get('provider');
    const input = StatementCheckoutSchema.parse({
      currencyCode: typeof rawCurrency === 'string' && rawCurrency.trim() ? rawCurrency : undefined,
      invoiceId: typeof rawInvoiceId === 'string' && rawInvoiceId.trim() ? rawInvoiceId : undefined,
      provider: typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider : undefined,
    });
    return { input, isFormSubmit: true };
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const rawForm = await readRequestTextWithLimit(
      req,
      16_000,
      'Request payload is too large.'
    );
    const form = new URLSearchParams(rawForm);
    const rawCurrency = form.get('currencyCode');
    const rawInvoiceId = form.get('invoiceId');
    const rawProvider = form.get('provider');
    const input = StatementCheckoutSchema.parse({
      currencyCode: rawCurrency && rawCurrency.trim() ? rawCurrency : undefined,
      invoiceId: rawInvoiceId && rawInvoiceId.trim() ? rawInvoiceId : undefined,
      provider: rawProvider && rawProvider.trim() ? rawProvider : undefined,
    });
    return { input, isFormSubmit: true };
  }

  const rawText = await readRequestTextWithLimit(
    req,
    16_000,
    'Request payload is too large.'
  );
  if (!rawText.trim()) {
    return { input: {}, isFormSubmit: false };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new ApiError(400, 'validation_error', 'Request body must be valid JSON.');
  }
  return { input: StatementCheckoutSchema.parse(parsedJson), isFormSubmit: false };
}

export async function POST(
  req: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    assertSameOrigin(req);

    await enforceRateLimit({
      key: `pubstmtchk:${ipRateLimitIdentifier(req)}`,
      limit: 20,
      windowSeconds: 300,
      req,
    });

    const { token } = await context.params;
    const bundle = await loadPublicStatementByToken(token);
    if (!bundle) {
      throw new ApiError(404, 'not_found', 'Statement link not found.');
    }

    const { input, isFormSubmit } = await parseCheckoutBody(req);
    if (input.invoiceId && !isUuid(input.invoiceId)) {
      throw new ApiError(400, 'validation_error', 'Invalid invoice identifier.');
    }

    let targetInvoices = bundle.openInvoices.filter((i) => i.balanceDueMu > 0);
    let targetCurrency: string;

    if (input.invoiceId) {
      const matched = targetInvoices.find((i) => i.id === input.invoiceId);
      if (!matched) {
        throw new ApiError(
          404,
          'not_found',
          'Open invoice not found on this statement.'
        );
      }
      targetInvoices = [matched];
      targetCurrency = matched.currencyCode;
    } else {
      const openCurrencies = Object.keys(bundle.openBalanceByCurrency);
      if (openCurrencies.length === 0 || targetInvoices.length === 0) {
        throw new ApiError(409, 'conflict', 'This statement has no open balance due.');
      }

      if (input.currencyCode) {
        targetCurrency = input.currencyCode;
      } else if (openCurrencies.length === 1) {
        targetCurrency = openCurrencies[0];
      } else {
        throw new ApiError(
          400,
          'validation_error',
          'Please specify currencyCode when paying a multi-currency statement.'
        );
      }

      targetInvoices = targetInvoices.filter((i) => i.currencyCode === targetCurrency);
      if (targetInvoices.length === 0) {
        throw new ApiError(
          409,
          'conflict',
          `No open invoices due in ${targetCurrency}.`
        );
      }
    }

    const totalDueMu = targetInvoices.reduce((sum, inv) => sum + inv.balanceDueMu, 0);
    if (totalDueMu <= 0) {
      throw new ApiError(409, 'conflict', 'No open balance due.');
    }

    if (input.provider === 'stripe_connect') {
      throw new ApiError(
        410,
        'payment_method_retired',
        'Direct Stripe Connect checkout is retired. Use the invoice payment link or direct bank transfer instructions.'
      );
    }

    let result;
    if (targetInvoices.length === 1 && targetInvoices[0].paymentLink) {
      result = await getPaymentProvider('byo_link').createCheckoutSession({
        invoiceId: targetInvoices[0].id,
        invoiceNumber: targetInvoices[0].invoiceNumber,
        amountMu: totalDueMu,
        currencyCode: targetCurrency,
        paymentLink: targetInvoices[0].paymentLink,
      });
    } else if (bundle.statementPaymentLink) {
      result = await getPaymentProvider('byo_link').createCheckoutSession({
        invoiceId: targetInvoices[0].id,
        invoiceNumber:
          targetInvoices.length === 1
            ? targetInvoices[0].invoiceNumber
            : `${bundle.client.name || 'Statement'} (${targetCurrency})`,
        amountMu: totalDueMu,
        currencyCode: targetCurrency,
        paymentLink: bundle.statementPaymentLink,
        invoiceIds: targetInvoices.map((inv) => inv.id),
      });
    } else {
      throw new ApiError(
        503,
        'billing_unavailable',
        'Online checkout is not enabled for this statement.'
      );
    }

    const accept = (req.headers.get('accept') || '').toLowerCase();
    if (
      isFormSubmit &&
      !accept.includes('application/json') &&
      /^https?:\/\//i.test(result.url)
    ) {
      return NextResponse.redirect(result.url, 303);
    }

    return jsonNoStore(result);
  } catch (err) {
    return handleApiError(err);
  }
}
