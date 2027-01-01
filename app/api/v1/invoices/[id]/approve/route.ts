import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getEffectivePlan } from '../../../../../../lib/entitlements';
import {
  computeInvoiceApprovalFingerprint,
  getLatestInvoiceApprovals,
  isInvoiceApprovalValid,
  type InvoiceApprovalSummary,
} from '../../../../../../lib/server/approvals';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import { getDb } from '../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  getInvoiceMaterialEditorUserIds,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from '../../../../../../lib/server/dualApproval';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseUuidParam,
  readRequestTextWithLimit,
} from '../../../../../../lib/server/http';
import { hasPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { serializeInvoice } from '../../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ApproveInvoiceSchema = z.object({
  note: z.string().trim().max(500).optional(),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    if (!hasPermission(ctx.role, 'invoice:approve')) {
      throw new ApiError(
        403,
        'forbidden',
        'Your workspace role does not allow approving invoices.'
      );
    }

    await enforceRateLimit({
      key: `invoice-approve:${ctx.organization.id}`,
      limit: 60,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);

    const rawBody = await readRequestTextWithLimit(
      req,
      8_000,
      'Request payload is too large.'
    );

    let note: string | undefined;
    if (rawBody.trim()) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        throw new ApiError(400, 'validation_error', 'Request body must be valid JSON.');
      }
      note = ApproveInvoiceSchema.parse(parsedJson).note || undefined;
    }

    const db = getDb();

    const result = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      const [liveMember] = await tx
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(
          and(
            eq(schema.member.organizationId, ctx.organization.id),
            eq(schema.member.userId, ctx.user.id)
          )
        )
        .for('update')
        .limit(1);
      const liveRole = liveMember?.role ?? null;
      if (!liveRole || !hasPermission(liveRole, 'invoice:approve')) {
        throw new ApiError(
          403,
          'forbidden',
          'Your workspace role does not allow approving invoices.'
        );
      }

      const record = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!record) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }
      if (record.invoice.voidedAt || record.invoice.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Voided or cancelled invoices cannot be approved.'
        );
      }
      if (record.invoice.status === 'Draft' && record.lineItems.length === 0) {
        throw new ApiError(
          400,
          'validation_error',
          'Cannot approve an empty draft invoice with no line items.'
        );
      }

      const defaultProfile = await scoped.getDefaultProfile();
      const defaultCurrencyCode = (defaultProfile?.defaultCurrency || 'USD').trim().toUpperCase();
      const activeOrg = lockedOrg ?? ctx.organization;
      const policy = parseDualApprovalPolicy(activeOrg.metadata);
      const sourceQuoteGrandTotalMu =
        getEffectivePlan(activeOrg) === 'business' && policy.enabled
          ? await resolveSourceQuoteGrandTotalMu(tx, ctx.organization.id, record.invoice)
          : null;
      if (
        getEffectivePlan(activeOrg) === 'business' &&
        policy.enabled &&
        policy.requireDifferentApprover &&
        requiresDualApproval(
          policy,
          record.invoice.grandTotalMu,
          record.invoice.issuerSnapshot?.documentType,
          record.invoice.currencyCode,
          defaultCurrencyCode,
          sourceQuoteGrandTotalMu
        )
      ) {
        const materialEditors = await getInvoiceMaterialEditorUserIds(
          tx,
          ctx.organization.id,
          validId
        );
        const isCreator =
          Boolean(record.invoice.createdByUserId) &&
          record.invoice.createdByUserId === ctx.user.id;
        const isMaterialEditor = materialEditors.has(ctx.user.id);
        if (isCreator || isMaterialEditor) {
          throw new ApiError(
            403,
            'forbidden',
            'Dual approval requires a different team member than the person who created or last edited this invoice.'
          );
        }
      }

      const existingMap = await getLatestInvoiceApprovals(tx, ctx.organization.id, [
        validId,
      ]);
      const existingApproval = existingMap.get(validId);
      if (isInvoiceApprovalValid(existingApproval, record.invoice, record.lineItems)) {
        throw new ApiError(
          409,
          'conflict',
          'This invoice has already been approved.'
        );
      }

      const approvalFingerprint = computeInvoiceApprovalFingerprint(
        record.invoice,
        record.lineItems
      );

      const effectiveApproverName =
        ctx.user.name?.trim() || ctx.user.email?.trim() || liveRole;

      const auditRow = await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: liveRole,
          action: 'invoice.approved',
          entityType: 'invoice',
          entityId: validId,
          diff: {
            invoiceNumber: record.invoice.invoiceNumber,
            status: record.invoice.status,
            grandTotalMu: record.invoice.grandTotalMu,
            approvalFingerprint,
            currencyCode: record.invoice.currencyCode.trim() || 'USD',
            approvedByName: effectiveApproverName,
            ...(note ? { note } : {}),
          },
          req,
        },
        tx
      );

      const approval: InvoiceApprovalSummary = {
        invoiceId: validId,
        approvedAt: auditRow.createdAt.toISOString(),
        approvedByUserId: ctx.user.id,
        approvedByName: effectiveApproverName,
        approvedByRole: liveRole,
        approvedByActiveCanApprove: true,
        note: note ?? null,
        grandTotalMu: record.invoice.grandTotalMu,
        approvalFingerprint,
        auditLogId: auditRow.id,
      };

      return {
        record,
        approval,
      };
    });

    return jsonNoStore({
      ok: true,
      approval: {
        invoiceId: result.approval.invoiceId,
        invoiceNumber: result.record.invoice.invoiceNumber,
        approvedAt: result.approval.approvedAt,
        approvedByUserId: result.approval.approvedByUserId,
        approvedByName: result.approval.approvedByName,
        approvedByRole: result.approval.approvedByRole,
        note: result.approval.note,
        auditLogId: result.approval.auditLogId,
      },
      invoice: serializeInvoice(
        result.record.invoice,
        result.record.lineItems,
        undefined,
        result.approval
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
}
