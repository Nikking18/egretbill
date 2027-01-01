import { getBillingProvider } from '../../../../lib/billing/dodo';
import { processBillingEvent } from '../../../../lib/billing/sync';
import { ensureDbReady } from '../../../../lib/server/db';
import {
  ApiError,
  handleApiError,
  jsonNoStore,
  readRequestTextWithLimit,
} from '../../../../lib/server/http';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../lib/server/rateLimit';
import { sanitizeErrorForLog } from '../../../../lib/server/webhooks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_DODO_WEBHOOK_BYTES = 262_144;

export async function POST(req: Request) {
  try {
    await enforceRateLimit({
      key: `wh:dodo:${ipRateLimitIdentifier(req)}`,
      limit: 300,
      windowSeconds: 60,
      req,
    });
  } catch (err) {
    return handleApiError(err);
  }

  const webhookId = req.headers.get('webhook-id') || '';
  const webhookSignature = req.headers.get('webhook-signature') || '';
  const webhookTimestamp = req.headers.get('webhook-timestamp') || '';

  if (!webhookId || !webhookSignature || !webhookTimestamp) {
    return jsonNoStore(
      { error: 'missing_signature', message: 'Missing Dodo Payments webhook signature headers.' },
      400
    );
  }

  let rawBody: string;
  try {
    rawBody = await readRequestTextWithLimit(
      req,
      MAX_DODO_WEBHOOK_BYTES,
      'Webhook payload is too large.'
    );
  } catch (err) {
    if (err instanceof ApiError) {
      return handleApiError(err);
    }
    return jsonNoStore({ error: 'invalid_body', message: 'Could not read request body.' }, 400);
  }

  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonNoStore(
        { error: 'invalid_json', message: 'Webhook body must be a JSON object.' },
        400
      );
    }
  } catch {
    return jsonNoStore({ error: 'invalid_json', message: 'Webhook body must be valid JSON.' }, 400);
  }

  const provider = getBillingProvider();
  let event;
  try {
    event = await provider.verifyAndParseWebhook(rawBody, req.headers);
  } catch (err) {
    console.error('[billing/webhook] signature verification failed:', sanitizeErrorForLog(err));
    return jsonNoStore(
      { error: 'invalid_signature', message: 'Webhook signature verification failed.' },
      400
    );
  }

  try {
    await ensureDbReady();
    const result = await processBillingEvent(event);
    return jsonNoStore({
      received: true,
      duplicate: result.duplicate,
      processed: result.processed,
    });
  } catch (err) {
    console.error('[billing/webhook] event processing error:', sanitizeErrorForLog(err));
    return jsonNoStore(
      { error: 'webhook_processing_error', message: 'Failed to process billing event.' },
      500
    );
  }
}
