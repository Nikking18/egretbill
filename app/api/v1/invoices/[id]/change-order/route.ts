import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import {
  buildDeterministicPreview,
  extractAndComputeDraft,
} from '../../../../../../lib/server/autopilotExtractor';
import { getDb } from '../../../../../../lib/server/db';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
} from '../../../../../../lib/server/http';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ChangeOrderSchema = z.object({
  scopeText: z.string().trim().min(5, 'Describe the extra work or scope change.').max(6_000),
  allowDeterministicFallback: z.boolean().optional().default(true),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Change orders require a Pro or Business plan.'
      );
    }
    await enforceRateLimit({
      key: `change-order:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const invoiceId = parseUuidParam(id);
    const input = await parseJsonBody(req, ChangeOrderSchema, 32_000);
    const db = getDb();

    const [sourceInv] = await db
      .select()
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, ctx.organization.id),
          eq(schema.invoices.id, invoiceId)
        )
      )
      .limit(1);

    if (!sourceInv) {
      throw new ApiError(404, 'not_found', 'Source quote or invoice not found.');
    }
    if (sourceInv.voidedAt || sourceInv.status === 'Cancelled') {
      throw new ApiError(
        409,
        'already_voided',
        'Voided or cancelled quotes and invoices cannot be used for change orders.'
      );
    }
    if (sourceInv.issuerSnapshot?.documentType === 'receipt') {
      throw new ApiError(
        400,
        'validation_error',
        'Receipts cannot be used for change orders.'
      );
    }

    const sourceCurrency = sourceInv.currencyCode.trim().toUpperCase() || 'USD';
    const fallbackTaxRate = (sourceInv.taxRatePpm ?? sourceInv.taxRateBps * 100) / 10_000;
    const rawPreview = await extractAndComputeDraft({
      rawText: input.scopeText,
      subject: `Change Order for ${sourceInv.invoiceNumber}`,
      isChangeOrder: true,
      fallbackCurrency: sourceCurrency,
      fallbackTaxRate,
      allowDeterministicFallback: input.allowDeterministicFallback,
    });
    const preview =
      rawPreview.currencyCode !== sourceCurrency
        ? buildDeterministicPreview(
            { ...rawPreview.extracted, currencyCode: sourceCurrency },
            {
              extractionMode: rawPreview.extractionMode,
              modelName: rawPreview.modelName,
              fallbackCurrency: sourceCurrency,
              fallbackTaxRate,
            }
          )
        : rawPreview;

    // Preserve original quote's client snapshot & currency so scope text never overwrites client identity
    const mergedExtracted = {
      ...preview.extracted,
      currencyCode: sourceCurrency,
      clientName: sourceInv.clientSnapshot?.name || preview.extracted.clientName || null,
      clientEmail: sourceInv.clientSnapshot?.email || preview.extracted.clientEmail || null,
      clientCompany: sourceInv.clientSnapshot?.company || preview.extracted.clientCompany || null,
      poNumber: preview.extracted.poNumber || sourceInv.poNumber || null,
      isChangeOrder: true,
      authorUserId: ctx.user.id,
    };

    const now = new Date();
    const draft = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(schema.inboundDrafts)
        .values({
          organizationId: ctx.organization.id,
          sourceChannel: 'change_order',
          sourceInvoiceId: sourceInv.id,
          fromAddress: ctx.user.email,
          subject: `Change Order — ${sourceInv.invoiceNumber}`,
          senderAuthStatus: 'pass',
          rawSanitizedText: input.scopeText,
          extractedJson: mergedExtracted as unknown as Record<string, unknown>,
          computedPreviewJson: {
            extractionMode: preview.extractionMode,
            modelName: preview.modelName,
            currencyCode: preview.currencyCode,
            taxRatePercent: preview.taxRatePercent,
            lineItems: preview.lineItems,
            subtotalMu: preview.subtotalMu,
            taxTotalMu: preview.taxTotalMu,
            grandTotalMu: preview.grandTotalMu,
            statedTotalMu: preview.statedTotalMu,
          },
          statedVsComputedMismatch: preview.statedVsComputedMismatch,
          confidenceBps: preview.confidenceBps,
          reviewStatus: 'pending',
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const auditRow = await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'autopilot.change_order_drafted',
          entityType: 'inbound_draft',
          entityId: created.id,
          diff: {
            sourceInvoiceId: sourceInv.id,
            sourceInvoiceNumber: sourceInv.invoiceNumber,
            grandTotalMu: preview.grandTotalMu,
          },
          req,
        },
        tx
      );

      await tx.insert(schema.agentActions).values({
        organizationId: ctx.organization.id,
        actionType: 'autopilot.change_order_drafted',
        entityType: 'inbound_draft',
        entityId: created.id,
        trustMode: 'copilot',
        confidenceBps: preview.confidenceBps,
        reasoning: `Drafted Change Order linked to ${sourceInv.invoiceNumber} awaiting 1-tap approval.`,
        evidenceRefsJson: { sourceInvoiceId: sourceInv.id },
        auditLogId: auditRow.id,
        status: 'executed',
        createdAt: now,
      });

      return created;
    });

    return jsonNoStore({ draft, preview }, 201);
  } catch (err) {
    return handleApiError(err);
  }
}
