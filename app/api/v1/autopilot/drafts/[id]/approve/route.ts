import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditLog } from '../../../../../../../lib/server/audit';
import { enqueueAutopilotJob } from '../../../../../../../lib/server/autopilotJobs';
import { getDb } from '../../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
  resolveAppOrigin,
} from '../../../../../../../lib/server/http';
import { quantityToMilli, toMinorUnits } from '../../../../../../../lib/server/money';
import { assertPermission } from '../../../../../../../lib/server/permissions';
import { generatePublicToken, serializeInvoice } from '../../../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../../../lib/server/session';
import {
  CANCEL_BEFORE_SEND_DELAY_SECONDS,
} from '../../../../../../../lib/server/trustDial';
import type { LineItem } from '../../../../../../../lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ApproveDraftSchema = z
  .object({
    queueSendWithCancelWindow: z.boolean().optional().default(false),
    recipientEmail: z.string().trim().email().optional(),
  })
  .optional();

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:write_draft');
    const { id } = await context.params;
    const draftId = parseUuidParam(id);
    const input = await parseJsonBody(req, ApproveDraftSchema, 4_000).catch(() => ({
      queueSendWithCancelWindow: false,
      recipientEmail: undefined,
    }));

    const db = getDb();
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);

    const outcome = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const [draft] = await tx
        .select()
        .from(schema.inboundDrafts)
        .where(
          and(
            eq(schema.inboundDrafts.organizationId, ctx.organization.id),
            eq(schema.inboundDrafts.id, draftId)
          )
        )
        .for('update')
        .limit(1);

      if (!draft) {
        throw new ApiError(404, 'not_found', 'Draft not found.');
      }
      if (draft.reviewStatus !== 'pending') {
        throw new ApiError(409, 'conflict', `Draft is already ${draft.reviewStatus}.`);
      }

      const preview = (draft.computedPreviewJson ?? {}) as {
        currencyCode?: string;
        taxRatePercent?: number;
        lineItems?: LineItem[];
        subtotalMu?: number;
        taxTotalMu?: number;
        grandTotalMu?: number;
      };
      const extracted = (draft.extractedJson ?? {}) as {
        clientName?: string | null;
        clientEmail?: string | null;
        clientCompany?: string | null;
        poNumber?: string | null;
        paymentTerms?: string | null;
        dueDate?: string | null;
        notes?: string | null;
      };

      const currencyCode = (preview.currencyCode || 'USD').trim().toUpperCase();
      const taxRatePercent = Number(preview.taxRatePercent ?? 0);
      const taxRateBps = Math.round(taxRatePercent * 100);
      const taxRatePpm = Math.round(taxRatePercent * 10_000);
      const subtotalMu = Math.max(0, Math.round(preview.subtotalMu ?? 0));
      const taxTotalMu = Math.max(0, Math.round(preview.taxTotalMu ?? 0));
      const grandTotalMu = Math.max(0, Math.round(preview.grandTotalMu ?? subtotalMu + taxTotalMu));
      const profile = await scoped.getDefaultProfile();
      const nextNum = await scoped.computeNextInvoiceNumber();

      const [newInvoice] = await tx
        .insert(schema.invoices)
        .values({
          organizationId: ctx.organization.id,
          createdByUserId: ctx.user.id,
          businessProfileId: profile?.id ?? null,
          invoiceNumber: nextNum,
          publicToken: generatePublicToken(),
          status: 'Draft',
          issueDate: todayIso,
          dueDate: extracted.dueDate || null,
          paymentTerms: extracted.paymentTerms || profile?.defaultPaymentTerms || 'Net 15 Days',
          currencyCode,
          currencySymbol: profile?.defaultCurrencySymbol || currencyCode,
          clientSnapshot: {
            name: extracted.clientName || 'Client',
            company: extracted.clientCompany || undefined,
            email: input?.recipientEmail || extracted.clientEmail || undefined,
            address: '',
          },
          issuerSnapshot: {
            name: profile?.name || ctx.organization.name || '',
            ownerName: profile?.ownerName || '',
            email: profile?.email || ctx.user.email,
            phone: profile?.phone || '',
            website: profile?.website || '',
            address: profile?.address || '',
            taxId: profile?.taxId || '',
            documentType: 'invoice',
          },
          poNumber: extracted.poNumber || '',
          paymentLink: profile?.defaultPaymentLink || '',
          terms: profile?.defaultTerms || '',
          taxRateBps,
          taxRatePpm,
          subtotalMu,
          taxableSubtotalMu: subtotalMu,
          taxTotalMu,
          grandTotalMu,
          amountPaidMu: 0,
          balanceDueMu: grandTotalMu,
          notes: extracted.notes || '',
          convertedFromId: draft.sourceInvoiceId ?? null,
        })
        .returning();

      const lineItemsInput = Array.isArray(preview.lineItems) ? preview.lineItems : [];
      const insertedLines =
        lineItemsInput.length > 0
          ? await tx
              .insert(schema.invoiceLineItems)
              .values(
                lineItemsInput.map((li, idx) => ({
                  invoiceId: newInvoice.id,
                  organizationId: ctx.organization.id,
                  position: idx,
                  description: li.description || 'Service',
                  quantityMilli: quantityToMilli(li.quantity || 1),
                  unitType: li.unitType || 'item',
                  unitPriceMu: toMinorUnits(li.unitPrice || 0, currencyCode),
                  discountMu: 0,
                  taxable: li.taxable !== false,
                }))
              )
              .returning()
          : [];

      await tx
        .update(schema.inboundDrafts)
        .set({
          reviewStatus: input?.queueSendWithCancelWindow ? 'auto_queued' : 'approved',
          createdInvoiceId: newInvoice.id,
          updatedAt: now,
        })
        .where(eq(schema.inboundDrafts.id, draft.id));

      const auditRow = await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'autopilot.draft_approved',
          entityType: 'invoice',
          entityId: newInvoice.id,
          diff: { draftId: draft.id, invoiceNumber: newInvoice.invoiceNumber, grandTotalMu },
          req,
        },
        tx
      );

      return { draft, newInvoice, insertedLines, auditId: auditRow.id, recipient: input?.recipientEmail || extracted.clientEmail || '' };
    });

    let scheduledJob: typeof schema.autopilotJobs.$inferSelect | null = null;
    if (input?.queueSendWithCancelWindow && outcome.recipient) {
      assertPermission(ctx, 'invoice:send');
      if (ctx.organization.emailSendingPaused) {
        throw new ApiError(
          403,
          'sending_paused',
          ctx.organization.emailPauseReason ||
            'Email sending is currently paused for this workspace.'
        );
      }

      const origin = resolveAppOrigin(req);
      const enq = await enqueueAutopilotJob(db, {
        organizationId: ctx.organization.id,
        jobType: 'delayed_invoice_send',
        idempotencyKey: `delayed_send:${outcome.newInvoice.id}`,
        payloadJson: {
          invoiceId: outcome.newInvoice.id,
          draftId: outcome.draft.id,
          to: outcome.recipient,
          appOrigin: origin,
        },
        delaySeconds: CANCEL_BEFORE_SEND_DELAY_SECONDS,
        workerUrl: `${origin}/api/webhooks/qstash/autopilot-worker`,
        now,
      });
      scheduledJob = enq.job;

      await db
        .update(schema.inboundDrafts)
        .set({ scheduledSendJobId: scheduledJob.id, updatedAt: now })
        .where(eq(schema.inboundDrafts.id, outcome.draft.id));

      await db.insert(schema.agentActions).values({
        organizationId: ctx.organization.id,
        actionType: 'invoice.delayed_send_queued',
        entityType: 'autopilot_job',
        entityId: scheduledJob.id,
        trustMode: 'copilot',
        confidenceBps: outcome.draft.confidenceBps,
        reasoning: 'Human-approved invoice send queued with 10-minute Cancel-Before-Send safety window.',
        evidenceRefsJson: { draftId: outcome.draft.id, invoiceId: outcome.newInvoice.id },
        undoPayloadJson: { jobId: scheduledJob.id, cancelWindow: true },
        auditLogId: outcome.auditId,
        status: 'queued',
        createdAt: now,
      });
    }

    return jsonNoStore(
      {
        invoice: serializeInvoice(outcome.newInvoice, outcome.insertedLines),
        scheduledSendJob: scheduledJob,
      },
      201
    );
  } catch (err) {
    return handleApiError(err);
  }
}
