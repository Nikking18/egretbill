import { and, eq } from 'drizzle-orm';
import { getEntitlements } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import {
  encodeExpenseAmounts,
  ExpenseUpdateSchema,
  serializeExpense,
} from '../../../../../lib/server/expenses';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
} from '../../../../../lib/server/http';
import { fromMinorUnits } from '../../../../../lib/server/money';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../lib/server/session';
import { getObjectStorage } from '../../../../../lib/server/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, context: RouteContext) {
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
      key: `expenses-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, ExpenseUpdateSchema, 16_000);
    const db = await ensureDbReady();

    const updated = await db.transaction(async (tx) => {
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

      const existingCur = existing.currencyCode.trim().toUpperCase() || 'USD';
      const nextCur = input.currencyCode ?? existingCur;

      // Note: isContractorPayment and deductibility remain editable even after rebilling;
      // only currency, client, billable status, amount, and tax are locked.
      if (existing.rebilledInvoiceId) {
        if (input.currencyCode && input.currencyCode !== existingCur) {
          throw new ApiError(
            409,
            'conflict',
            'Cannot change currency on an expense that has already been rebilled.'
          );
        }
        if (input.clientId !== undefined && input.clientId !== existing.clientId) {
          throw new ApiError(
            409,
            'conflict',
            'Cannot change client on an expense that has already been rebilled.'
          );
        }
        if (input.isBillable === false) {
          throw new ApiError(
            409,
            'conflict',
            'Cannot mark a rebilled expense as non-billable.'
          );
        }
        const checkAmt = input.amount ?? fromMinorUnits(existing.amountMu, existingCur);
        const checkTax = input.tax ?? fromMinorUnits(existing.taxMu, existingCur);
        const { amountMu: nextCheckAmtMu, taxMu: nextCheckTaxMu } = encodeExpenseAmounts(
          checkAmt,
          checkTax,
          nextCur
        );
        if (
          (input.amount !== undefined && nextCheckAmtMu !== existing.amountMu) ||
          (input.tax !== undefined && nextCheckTaxMu !== existing.taxMu)
        ) {
          throw new ApiError(
            409,
            'conflict',
            'Cannot change amount or tax on an expense that has already been rebilled.'
          );
        }
      }

      let verifiedClientId = existing.clientId;
      if (input.clientId !== undefined) {
        verifiedClientId = await withOrgScope(
          ctx.organization.id,
          tx
        ).assertClientBelongsToOrg(input.clientId);
      }

      const currentAmt = fromMinorUnits(existing.amountMu, existingCur);
      const currentTax = fromMinorUnits(existing.taxMu, existingCur);
      const nextAmt = input.amount ?? currentAmt;
      const nextTax = input.tax ?? currentTax;
      if (nextTax > nextAmt) {
        throw new ApiError(400, 'validation_error', 'Tax paid cannot exceed total expense amount.');
      }
      const { amountMu, taxMu } = encodeExpenseAmounts(nextAmt, nextTax, nextCur);

      const [saved] = await tx
        .update(schema.expenses)
        .set({
          ...(input.expenseDate !== undefined ? { expenseDate: input.expenseDate } : {}),
          ...(input.vendor !== undefined ? { vendor: input.vendor } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          currencyCode: nextCur,
          amountMu,
          taxMu,
          ...(input.isBillable !== undefined ? { isBillable: input.isBillable } : {}),
          ...(input.isContractorPayment !== undefined
            ? { isContractorPayment: input.isContractorPayment }
            : {}),
          ...(input.deductibility !== undefined ? { deductibility: input.deductibility } : {}),
          clientId: verifiedClientId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.expenses.organizationId, ctx.organization.id),
            eq(schema.expenses.id, validId)
          )
        )
        .returning();

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'expense.updated',
          entityType: 'expense',
          entityId: validId,
          diff: {
            vendor: saved.vendor,
            amountMu: saved.amountMu,
            currencyCode: nextCur,
            isContractorPayment: saved.isContractorPayment,
            deductibility: saved.deductibility,
          },
          req,
        },
        tx
      );

      return saved;
    });

    return jsonNoStore({ expense: serializeExpense(updated) });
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
      key: `expenses-write:${ctx.organization.id}`,
      limit: 120,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = await ensureDbReady();

    const deleted = await db.transaction(async (tx) => {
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
      if (existing.rebilledInvoiceId) {
        throw new ApiError(
          409,
          'conflict',
          'Cannot delete an expense that has already been rebilled to an invoice.'
        );
      }

      const [row] = await tx
        .delete(schema.expenses)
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
          action: 'expense.deleted',
          entityType: 'expense',
          entityId: validId,
          diff: { vendor: row.vendor, amountMu: row.amountMu },
          req,
        },
        tx
      );

      return row;
    });

    if (deleted.receiptStorageKey) {
      await getObjectStorage()
        .delete(deleted.receiptStorageKey)
        .catch(() => {});
    }

    return jsonNoStore({ ok: true });
  } catch (err) {
    return handleApiError(err);
  }
}
