import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '../../../../lib/server/db';
import * as schema from '../../../../lib/server/db/schema';
import { handleApiError, jsonNoStore, parseUuidParam } from '../../../../lib/server/http';
import { serializeCreditNote } from '../../../../lib/server/payments';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    await enforceRateLimit({
      key: `credits-read:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const url = new URL(req.url);
    const rawInvoiceId = url.searchParams.get('invoiceId')?.trim() || '';
    const invoiceId = rawInvoiceId ? parseUuidParam(rawInvoiceId) : null;

    const rows = await getDb()
      .select()
      .from(schema.creditNotes)
      .where(
        invoiceId
          ? and(
              ctx.scoped.eqOrg(schema.creditNotes),
              eq(schema.creditNotes.invoiceId, invoiceId)
            )
          : ctx.scoped.eqOrg(schema.creditNotes)
      )
      .orderBy(desc(schema.creditNotes.createdAt))
      .limit(500);

    return jsonNoStore({
      credits: rows.map(serializeCreditNote),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
