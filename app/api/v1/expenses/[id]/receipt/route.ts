import { and, eq } from 'drizzle-orm';
import { getEntitlements } from '../../../../../../lib/entitlements';
import {
  buildAttachmentDownloadHeaders,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_CONTENT_LENGTH,
  sanitizeAttachmentFileName,
  validateAttachmentBuffer,
} from '../../../../../../lib/server/attachments';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../../lib/server/db';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  makeExpenseReceiptStorageKey,
  serializeExpense,
} from '../../../../../../lib/server/expenses';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
  readFormDataWithLimit,
} from '../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../lib/server/session';
import { getObjectStorage } from '../../../../../../lib/server/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Expense receipt uploads require a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `expense-receipt:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 300,
      req,
    });

    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_ATTACHMENT_CONTENT_LENGTH) {
        throw new ApiError(413, 'payload_too_large', 'Receipt file must be 5 MB or smaller.');
      }
    }

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const formData = await readFormDataWithLimit(
      req,
      MAX_ATTACHMENT_CONTENT_LENGTH,
      'Receipt file must be 5 MB or smaller.'
    );
    const fileEntry = formData.get('file');
    if (!(fileEntry instanceof File)) {
      throw new ApiError(400, 'validation_error', 'Attach a receipt file under the "file" field.');
    }
    if (fileEntry.size > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, 'payload_too_large', 'Receipt file must be 5 MB or smaller.');
    }

    const rawBuf = Buffer.from(await fileEntry.arrayBuffer());
    const validated = await validateAttachmentBuffer(rawBuf);
    const safeName = sanitizeAttachmentFileName(fileEntry.name, validated.ext);

    const db = await ensureDbReady();
    const [existing] = await db
      .select()
      .from(schema.expenses)
      .where(
        and(
          eq(schema.expenses.organizationId, ctx.organization.id),
          eq(schema.expenses.id, validId)
        )
      )
      .limit(1);

    if (!existing) {
      throw new ApiError(404, 'not_found', 'Expense not found.');
    }

    const storage = getObjectStorage();
    const newKey = makeExpenseReceiptStorageKey(ctx.organization.id, validId, validated.ext);
    await storage.put(newKey, validated.sanitizedBuffer, validated.contentType);

    let updated: typeof schema.expenses.$inferSelect;
    let previousKey: string | null = null;
    try {
      const txResult = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ receiptStorageKey: schema.expenses.receiptStorageKey })
          .from(schema.expenses)
          .where(
            and(
              eq(schema.expenses.organizationId, ctx.organization.id),
              eq(schema.expenses.id, validId)
            )
          )
          .for('update')
          .limit(1);

        if (!locked) {
          throw new ApiError(404, 'not_found', 'Expense not found.');
        }

        const [row] = await tx
          .update(schema.expenses)
          .set({
            receiptStorageKey: newKey,
            receiptFileName: safeName,
            receiptContentType: validated.contentType,
            receiptSizeBytes: validated.sizeBytes,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.expenses.organizationId, ctx.organization.id),
              eq(schema.expenses.id, validId)
            )
          )
          .returning();

        if (!row) {
          throw new ApiError(404, 'not_found', 'Expense not found.');
        }

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'expense.receipt_uploaded',
            entityType: 'expense',
            entityId: validId,
            diff: { fileName: safeName, sizeBytes: validated.sizeBytes, contentType: validated.contentType },
            req,
          },
          tx
        );
        return { row, prevKey: locked.receiptStorageKey };
      });
      updated = txResult.row;
      previousKey = txResult.prevKey;
    } catch (dbErr) {
      await storage.delete(newKey).catch(() => {});
      throw dbErr;
    }

    if (previousKey && previousKey !== newKey) {
      await storage.delete(previousKey).catch(() => {});
    }

    return jsonNoStore({ expense: serializeExpense(updated) });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function GET(req: Request, context: RouteContext) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    await enforceRateLimit({
      key: `expense-receipt-get:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 300,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = await ensureDbReady();

    const [expense] = await db
      .select()
      .from(schema.expenses)
      .where(
        and(
          eq(schema.expenses.organizationId, ctx.organization.id),
          eq(schema.expenses.id, validId)
        )
      )
      .limit(1);

    if (!expense || !expense.receiptStorageKey) {
      throw new ApiError(404, 'not_found', 'Receipt not found.');
    }

    const stored = await getObjectStorage().get(expense.receiptStorageKey);
    if (!stored) {
      throw new ApiError(404, 'not_found', 'Receipt file is unavailable.');
    }

    const { searchParams } = new URL(req.url);
    const isDownload = searchParams.get('download') === '1';
    const isPdf = expense.receiptContentType === 'application/pdf';
    const headers = buildAttachmentDownloadHeaders(
      expense.receiptFileName || 'receipt.pdf',
      expense.receiptContentType || 'application/octet-stream',
      { disposition: isDownload || isPdf ? 'attachment' : 'inline' }
    );
    headers['Cache-Control'] = 'private, no-store';
    headers['Content-Length'] = String(stored.body.byteLength);

    return new Response(new Uint8Array(stored.body), {
      status: 200,
      headers,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');

    if (!getEntitlements(ctx.effectivePlan).expenses) {
      throw new ApiError(
        403,
        'plan_required',
        'Simple Expense & Receipt Log requires a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `expense-receipt:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 300,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = await ensureDbReady();

    const deletedKey = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.expenses)
        .where(
          and(
            eq(schema.expenses.organizationId, ctx.organization.id),
            eq(schema.expenses.id, validId)
          )
        )
        .for('update')
        .limit(1);

      if (!existing) {
        throw new ApiError(404, 'not_found', 'Expense not found.');
      }

      await tx
        .update(schema.expenses)
        .set({
          receiptStorageKey: null,
          receiptFileName: null,
          receiptContentType: null,
          receiptSizeBytes: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.expenses.organizationId, ctx.organization.id),
            eq(schema.expenses.id, validId)
          )
        );

      if (existing.receiptStorageKey) {
        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'expense.receipt_deleted',
            entityType: 'expense',
            entityId: validId,
            diff: {
              fileName: existing.receiptFileName ?? null,
              contentType: existing.receiptContentType ?? null,
              sizeBytes: existing.receiptSizeBytes ?? null,
            },
            req,
          },
          tx
        );
      }

      return existing.receiptStorageKey;
    });

    if (deletedKey) {
      await getObjectStorage().delete(deletedKey).catch(() => {});
    }

    return jsonNoStore({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
