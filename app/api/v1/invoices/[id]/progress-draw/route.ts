import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { FREE_CLOUD_LIMITS, getEffectivePlan } from '../../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import { getDb } from '../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  extractPgErrorCode,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
  planLimitError,
} from '../../../../../../lib/server/http';
import {
  percentToPpm,
  quantityToMilli,
  toMinorUnits,
} from '../../../../../../lib/server/money';
import { computeNetPayableMu } from '../../../../../../lib/server/payments';
import { assertPermission } from '../../../../../../lib/server/permissions';
import {
  computeProgressDrawLineItems,
  computeProgressDrawSummary,
} from '../../../../../../lib/server/progressDraws';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { isValidIsoCalendarDate } from '../../../../../../lib/server/schemas';
import { generatePublicToken, serializeInvoice } from '../../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

const CreateProgressDrawSchema = z.object({
  percent: z
    .number()
    .finite()
    .min(0.01, 'Draw percentage must be at least 0.01%.')
    .max(100, 'Draw percentage cannot exceed 100%.'),
  label: z.string().trim().max(120).optional().default(''),
  dueDate: z
    .string()
    .trim()
    .refine(isValidIsoCalendarDate, 'dueDate must be a valid YYYY-MM-DD calendar date.')
    .optional(),
  notes: z.string().trim().max(1000).optional(),
});

export async function GET(req: Request, context: RouteContext) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const db = getDb();

    const [source] = await db
      .select()
      .from(schema.invoices)
      .where(ctx.scoped.whereOrg(schema.invoices, eq(schema.invoices.id, validId)))
      .limit(1);

    if (!source) {
      throw new ApiError(404, 'not_found', 'Quote or estimate not found.');
    }
    const docType = source.issuerSnapshot?.documentType ?? 'invoice';
    if (docType !== 'quote' && docType !== 'estimate') {
      throw new ApiError(
        400,
        'validation_error',
        'Progress draws are only available on quotes and estimates.'
      );
    }

    const linked = await db
      .select()
      .from(schema.invoices)
      .where(ctx.scoped.whereOrg(schema.invoices, eq(schema.invoices.convertedFromId, source.id)));

    const summary = computeProgressDrawSummary(source, linked);
    return jsonNoStore(summary);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req: Request, context: RouteContext) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    await enforceRateLimit({
      key: `progress-draw:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const { id } = await context.params;
    const validId = parseUuidParam(id);
    const input = await parseJsonBody(req, CreateProgressDrawSchema, 8_000);
    const db = getDb();
    const todayIso = new Date().toISOString().slice(0, 10);

    const outcome = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }

      if (getEffectivePlan(lockedOrg) === 'free') {
        const currentCount = await scoped.countInvoices();
        if (currentCount >= FREE_CLOUD_LIMITS.maxInvoices) {
          throw planLimitError('invoices', currentCount, FREE_CLOUD_LIMITS.maxInvoices);
        }
      }

      const sourceRecord = await scoped.getInvoiceWithItems(validId, { forUpdate: true });
      if (!sourceRecord) {
        throw new ApiError(404, 'not_found', 'Quote or estimate not found.');
      }

      const source = sourceRecord.invoice;
      const docType = source.issuerSnapshot?.documentType ?? 'invoice';
      if (docType !== 'quote' && docType !== 'estimate') {
        throw new ApiError(
          400,
          'validation_error',
          'Only quotes or estimates support progress draw invoices.'
        );
      }
      if (source.voidedAt || source.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Voided quotes or estimates cannot create progress draws.'
        );
      }
      if (source.grandTotalMu <= 0) {
        throw new ApiError(
          400,
          'validation_error',
          'Quote total must be greater than zero to create a progress draw.'
        );
      }

      const linked = await tx
        .select()
        .from(schema.invoices)
        .where(
          scoped.whereOrg(schema.invoices, eq(schema.invoices.convertedFromId, source.id))
        );

      const priorSummary = computeProgressDrawSummary(source, linked);
      if (priorSummary.fullyConverted) {
        throw new ApiError(
          409,
          'conflict',
          'This quote has already been fully converted to an invoice.'
        );
      }
      if (priorSummary.billedTotalMu >= source.grandTotalMu || priorSummary.remainingTotalMu <= 0) {
        throw new ApiError(
          409,
          'conflict',
          'This quote has already been fully billed across existing progress draws.'
        );
      }

      const requestedPercentBps = Math.round(input.percent * 100);
      if (requestedPercentBps < 1 || requestedPercentBps > priorSummary.remainingPercentBps) {
        throw new ApiError(
          400,
          'validation_error',
          `Requested draw exceeds remaining unbilled balance (${(priorSummary.remainingPercentBps / 100).toFixed(2)}%).`
        );
      }

      const activeDrawRows = linked.filter(
        (inv) =>
          !inv.voidedAt &&
          inv.status !== 'Cancelled' &&
          inv.issuerSnapshot?.isChangeOrder !== true &&
          Boolean(inv.issuerSnapshot?.progressDraw)
      );
      const maxPriorIndex = activeDrawRows.reduce(
        (max, d) => Math.max(max, d.issuerSnapshot?.progressDraw?.drawIndex ?? 0),
        0
      );
      const drawIndex = maxPriorIndex + 1;

      const computed = computeProgressDrawLineItems({
        sourceQuote: source,
        priorDraws: activeDrawRows.map((d) => ({
          percentBps: d.issuerSnapshot?.progressDraw?.percentBps ?? 0,
          subtotalMu: d.subtotalMu,
          discountTotalMu: d.discountTotalMu,
          taxableSubtotalMu: d.taxableSubtotalMu,
          taxTotalMu: d.taxTotalMu,
          shippingFeeMu: d.shippingFeeMu,
          grandTotalMu: d.grandTotalMu,
        })),
        requestedPercentBps,
        drawIndex,
        label: input.label || undefined,
      });

      if (source.grandTotalMu > 0 && computed.grandTotalMu <= 0) {
        throw new ApiError(
          400,
          'validation_error',
          'Progress draw percentage is too small and rounds to zero. Increase the percentage to bill a non-zero amount.'
        );
      }
      if (priorSummary.billedTotalMu + computed.grandTotalMu > source.grandTotalMu) {
        throw new ApiError(
          409,
          'conflict',
          'Requested progress draw would exceed the total value of the source quote.'
        );
      }

      const currencyCode = source.currencyCode.trim() || 'USD';
      const nextInvoiceNumber = await scoped.computeNextInvoiceNumber();
      const progressDrawMeta: schema.ProgressDrawMeta & {
        sourceQuoteGrandTotalMu?: number;
      } = {
        sourceQuoteId: source.id,
        sourceQuoteNumber: source.invoiceNumber,
        sourceQuoteGrandTotalMu: source.grandTotalMu,
        drawIndex,
        percentBps: requestedPercentBps,
        ...(input.label ? { label: input.label } : {}),
      };

      const nextIssuerSnapshot: schema.IssuerSnapshot = {
        name: source.issuerSnapshot?.name ?? '',
        ownerName: source.issuerSnapshot?.ownerName ?? '',
        email: source.issuerSnapshot?.email ?? '',
        phone: source.issuerSnapshot?.phone ?? '',
        website: source.issuerSnapshot?.website ?? '',
        address: source.issuerSnapshot?.address ?? '',
        ...(source.issuerSnapshot?.taxId !== undefined
          ? { taxId: source.issuerSnapshot.taxId }
          : {}),
        ...(source.issuerSnapshot?.serviceDate
          ? { serviceDate: source.issuerSnapshot.serviceDate }
          : {}),
        ...(source.issuerSnapshot?.reverseCharge ? { reverseCharge: true } : {}),
        ...(source.issuerSnapshot?.smallBusinessExempt ? { smallBusinessExempt: true } : {}),
        ...(source.issuerSnapshot?.secondaryTaxLabel
          ? { secondaryTaxLabel: source.issuerSnapshot.secondaryTaxLabel }
          : {}),
        ...(source.issuerSnapshot?.secondaryTaxRate !== undefined
          ? { secondaryTaxRate: source.issuerSnapshot.secondaryTaxRate }
          : {}),
        documentType: 'invoice',
        progressDraw: progressDrawMeta,
      };

      const netPayableMu = computeNetPayableMu(computed.grandTotalMu, source.withholdingRateBps);

      const [created] = await tx
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          businessProfileId: source.businessProfileId,
          clientId: source.clientId,
          invoiceNumber: nextInvoiceNumber,
          publicToken: generatePublicToken(),
          status: 'Draft',
          issueDate: todayIso,
          dueDate:
            input.dueDate ??
            (source.dueDate && source.dueDate >= todayIso ? source.dueDate : todayIso),
          paymentTerms: source.paymentTerms,
          currencyCode,
          currencySymbol: source.currencySymbol,
          templateStyle: source.templateStyle,
          invoiceLanguage: source.invoiceLanguage,
          clientSnapshot: source.clientSnapshot,
          issuerSnapshot: nextIssuerSnapshot,
          projectTitle: source.projectTitle,
          poNumber: source.poNumber,
          discountType: 'flat',
          discountValue: 0,
          taxRateBps: source.taxRateBps,
          taxRatePpm:
            source.taxRatePpm ?? percentToPpm(Math.min(100, source.taxRateBps / 100)),
          shippingFeeMu: computed.shippingFeeMu,
          subtotalMu: computed.subtotalMu,
          discountTotalMu: 0,
          taxableSubtotalMu: computed.taxableSubtotalMu,
          taxTotalMu: computed.taxTotalMu,
          grandTotalMu: computed.grandTotalMu,
          amountPaidMu: 0,
          balanceDueMu: netPayableMu,
          notes: input.notes ?? source.notes,
          paymentInstructions: source.paymentInstructions,
          paymentLink: source.paymentLink,
          terms: source.terms,
          convertedFromId: source.id,
          estimateApprovedAt: source.estimateApprovedAt,
          estimateApprovedBy: source.estimateApprovedBy,
          estimateSignatureType: source.estimateSignatureType,
          estimateSignatureData: source.estimateSignatureData,
          estimateSignerTitle: source.estimateSignerTitle,
          estimateSignerEmail: source.estimateSignerEmail,
          reminderEnabled: source.reminderEnabled,
          taxMode: source.taxMode,
          withholdingRateBps: source.withholdingRateBps,
        })
        .returning();

      const insertedLines = await tx
        .insert(schema.invoiceLineItems)
        .values(
          computed.lineItems.map((li, idx) => ({
            invoiceId: created.id,
            organizationId: ctx.organization.id,
            position: idx,
            description: li.description,
            quantityMilli: quantityToMilli(li.quantity),
            unitType: li.unitType,
            unitPriceMu: toMinorUnits(li.unitPrice, currencyCode),
            discountMu: 0,
            taxable: li.taxable,
          }))
        )
        .returning();

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'estimate.progress_draw_created',
          entityType: 'invoice',
          entityId: created.id,
          diff: {
            sourceQuoteId: source.id,
            sourceQuoteNumber: source.invoiceNumber,
            sourceQuoteAuthorUserId: source.createdByUserId ?? null,
            invoiceNumber: created.invoiceNumber,
            drawIndex,
            percentBps: requestedPercentBps,
            grandTotalMu: created.grandTotalMu,
          },
          req,
        },
        tx
      );

      const summary = computeProgressDrawSummary(source, [...linked, created]);
      return { invoice: created, lineItems: insertedLines, summary };
    });

    return jsonNoStore(
      {
        invoice: serializeInvoice(outcome.invoice, outcome.lineItems),
        summary: outcome.summary,
      },
      201
    );
  } catch (err) {
    if (extractPgErrorCode(err) === '23505') {
      return handleApiError(
        new ApiError(409, 'conflict', 'Invoice number conflict during draw creation. Please retry.')
      );
    }
    return handleApiError(err);
  }
}
