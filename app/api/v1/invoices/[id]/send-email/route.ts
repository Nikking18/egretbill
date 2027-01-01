import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { formatCurrency, formatDate, getInvoiceCurrency } from '../../../../../../lib/calculations';
import { getEffectivePlan, getEntitlements } from '../../../../../../lib/entitlements';
import { policyFor, renderInvoicePdf } from '../../../../../../lib/pdf/render';
import { sanitizeAttachmentFileName } from '../../../../../../lib/server/attachments';
import { getLatestInvoiceApprovals } from '../../../../../../lib/server/approvals';
import { writeAuditLog } from '../../../../../../lib/server/audit';
import { getDb } from '../../../../../../lib/server/db';
import { withOrgScope } from '../../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../../lib/server/db/schema';
import {
  checkDualApprovalForSend,
  parseDualApprovalPolicy,
  requiresDualApproval,
  resolveSourceQuoteGrandTotalMu,
} from '../../../../../../lib/server/dualApproval';
import {
  countEmailsSentToday,
  getDailyEmailLimit,
  sanitizePlainTextNote,
} from '../../../../../../lib/server/delivery';
import {
  sendInvoiceEmail,
  type InvoiceEmailAttachment,
  type InvoiceEmailAttachmentLink,
} from '../../../../../../lib/server/email';
import {
  ApiError,
  type ApiErrorCode,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  parseUuidParam,
  resolveAppOrigin,
} from '../../../../../../lib/server/http';
import { utcMonth } from '../../../../../../lib/server/monthlyQuota';
import { loadOrgLogoDataUri } from '../../../../../../lib/server/logo';
import { enforceRateLimit } from '../../../../../../lib/server/rateLimit';
import { safeFileName } from '../../../../../../lib/server/renderRequest';
import { sanitizeSafeUrl } from '../../../../../../lib/server/schemas';
import {
  applyIssuerSnapshot,
  serializeInvoice,
  serializeProfile,
} from '../../../../../../lib/server/serializers';
import { assertPermission } from '../../../../../../lib/server/permissions';
import { requireOrgContext } from '../../../../../../lib/server/session';
import { getObjectStorage } from '../../../../../../lib/server/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Resend safe total payload cap for direct email attachments (PDF + supporting files). */
const MAX_EMAIL_ATTACHMENTS_BYTES = 10 * 1024 * 1024;

const SendEmailSchema = z.object({
  to: z.string().trim().toLowerCase().email('Please enter a valid client email address.'),
  note: z.string().max(1500).optional().default(''),
});

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:send');
    await enforceRateLimit({
      key: `send-email-burst:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });

    const entitlements = getEntitlements(ctx.effectivePlan);
    if (!entitlements.email) {
      throw new ApiError(
        403,
        'plan_required',
        'Direct invoice emailing is included in Pro and Business plans. Upgrade to send invoices with PDF attachments.'
      );
    }

    if (ctx.organization.emailSendingPaused) {
      throw new ApiError(
        403,
        'sending_paused',
        ctx.organization.emailPauseReason ||
          'Email sending for this workspace is temporarily paused due to recent bounces or spam complaints.'
      );
    }

    const { id } = await context.params;
    const invoiceId = parseUuidParam(id);
    const input = await parseJsonBody(req, SendEmailSchema, 16_000);

    const [record, profileRow] = await Promise.all([
      ctx.scoped.getInvoiceWithItems(invoiceId),
      ctx.scoped.getDefaultProfile(),
    ]);

    if (!record) {
      throw new ApiError(404, 'not_found', 'Invoice not found.');
    }
    if (record.invoice.voidedAt || record.invoice.status === 'Cancelled') {
      throw new ApiError(
        409,
        'already_voided',
        'Voided invoices cannot be emailed to clients.'
      );
    }

    const db = getDb();
    if (ctx.effectivePlan === 'business') {
      const dualPolicy = parseDualApprovalPolicy(ctx.organization.metadata);
      const defaultCurrencyCode = (profileRow?.defaultCurrency || 'USD').trim().toUpperCase();
      const sourceQuoteGrandTotalMu = await resolveSourceQuoteGrandTotalMu(
        db,
        ctx.organization.id,
        record.invoice
      );
      if (
        requiresDualApproval(
          dualPolicy,
          record.invoice.grandTotalMu,
          record.invoice.issuerSnapshot?.documentType,
          record.invoice.currencyCode,
          defaultCurrencyCode,
          sourceQuoteGrandTotalMu
        )
      ) {
        const latestApprovals = await getLatestInvoiceApprovals(
          db,
          ctx.organization.id,
          [record.invoice.id]
        );
        const check = checkDualApprovalForSend({
          policy: dualPolicy,
          invoice: record.invoice,
          defaultCurrencyCode,
          lineItems: record.lineItems,
          latestApproval: latestApprovals.get(record.invoice.id),
          sourceQuoteGrandTotalMu,
        });
        if (!check.ok) {
          throw new ApiError(403, 'forbidden', check.reason);
        }
      }
    }

    // Verified Reply-To guardrail:
    // Business email must either be explicitly verified OR match the signed-in user's verified login email.
    const businessEmail = (profileRow?.email || ctx.user.email).trim().toLowerCase();
    const replyToVerified =
      (ctx.user.emailVerified && businessEmail === ctx.user.email.trim().toLowerCase()) ||
      Boolean(profileRow?.emailVerified);

    if (!replyToVerified) {
      throw new ApiError(
        403,
        'email_unverified',
        `Please verify your business Reply-To email (${businessEmail}) before sending client invoices.`,
        { email: businessEmail }
      );
    }

    const now = new Date();
    const dailyLimit = getDailyEmailLimit(ctx.organization.createdAt, now);

    const invoice = serializeInvoice(record.invoice, record.lineItems);
    const pdfInvoice =
      invoice.status === 'Draft' ? { ...invoice, status: 'Sent' as const } : invoice;
    const profile = applyIssuerSnapshot(
      serializeProfile(profileRow),
      record.invoice.issuerSnapshot
    );

    // Fetch private logo so Pro/Business PDFs include the business logo
    profile.logoBase64 = entitlements.logoOnExport
      ? await loadOrgLogoDataUri(profileRow?.logoStorageKey)
      : '';

    const pdfBuffer = await renderInvoicePdf(pdfInvoice, profile, policyFor(ctx.effectivePlan));
    const { code, symbol } = getInvoiceCurrency(invoice, profile);
    const amountDue = invoice.status === 'Paid' ? 0 : Math.max(0, invoice.balanceDue);
    const amountFormatted = formatCurrency(amountDue, code, symbol);
    const dueDateFormatted = invoice.dueDate ? formatDate(invoice.dueDate) : '';
    const appOrigin = resolveAppOrigin(req);
    const hostedUrl = `${appOrigin}/i/${record.invoice.publicToken}`;
    const cleanNote = sanitizePlainTextNote(input.note);
    const safePaymentLink =
      sanitizeSafeUrl(invoice.paymentLink, ['https:', 'http:', 'upi:'], {
        rejectPrivateHosts: true,
      }) || undefined;

    // Load supporting invoice attachments: attach directly if combined <= 10 MB,
    // otherwise include safe hosted download links in the email body.
    const attachmentRows = await db
      .select()
      .from(schema.invoiceAttachments)
      .where(
        ctx.scoped.whereOrg(
          schema.invoiceAttachments,
          eq(schema.invoiceAttachments.invoiceId, record.invoice.id)
        )
      )
      .orderBy(asc(schema.invoiceAttachments.createdAt));

    let extraAttachments: InvoiceEmailAttachment[] = [];
    let attachmentLinks: InvoiceEmailAttachmentLink[] = [];

    if (attachmentRows.length > 0) {
      const storage = getObjectStorage();
      const expectedTotalBytes =
        pdfBuffer.byteLength +
        attachmentRows.reduce((sum, a) => sum + Math.max(0, a.sizeBytes), 0);

      const buildFallbackLinks = (): InvoiceEmailAttachmentLink[] =>
        attachmentRows.map((att) => ({
          fileName: sanitizeAttachmentFileName(att.fileName),
          url: `${appOrigin}/api/i/${encodeURIComponent(record.invoice.publicToken)}/attachments/${encodeURIComponent(att.id)}`,
          sizeBytes: att.sizeBytes,
        }));

      if (expectedTotalBytes <= MAX_EMAIL_ATTACHMENTS_BYTES) {
        const loaded: InvoiceEmailAttachment[] = [];
        let actualTotalBytes = pdfBuffer.byteLength;
        let loadFailed = false;

        for (const att of attachmentRows) {
          try {
            const stored = await storage.get(att.storageKey);
            if (!stored) {
              loadFailed = true;
              break;
            }
            actualTotalBytes += stored.body.byteLength;
            if (actualTotalBytes > MAX_EMAIL_ATTACHMENTS_BYTES) {
              loadFailed = true;
              break;
            }
            loaded.push({
              filename: sanitizeAttachmentFileName(att.fileName),
              content: stored.body,
            });
          } catch {
            loadFailed = true;
            break;
          }
        }

        if (!loadFailed && loaded.length === attachmentRows.length) {
          extraAttachments = loaded;
        } else {
          attachmentLinks = buildFallbackLinks();
        }
      } else {
        attachmentLinks = buildFallbackLinks();
      }
    }

    // Atomically lock the workspace and reserve a daily warm-up slot BEFORE sending via Resend
    // so parallel bursts cannot exceed the tiered daily cap (20/day wk1 -> 100/day -> 250/day).
    const reservation = await db.transaction(async (tx) => {
      const txScoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await txScoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      const lockedPlan = getEffectivePlan(lockedOrg, now);
      if (!getEntitlements(lockedPlan).email) {
        throw new ApiError(
          403,
          'plan_required',
          'Direct invoice emailing is included in Pro and Business plans. Upgrade to send invoices with PDF attachments.'
        );
      }
      if (lockedOrg.emailSendingPaused) {
        throw new ApiError(
          403,
          'sending_paused',
          lockedOrg.emailPauseReason ||
            'Email sending for this workspace is temporarily paused due to recent bounces or spam complaints.'
        );
      }

      const lockedRecord = await txScoped.getInvoiceWithItems(invoiceId, { forUpdate: true });
      if (!lockedRecord) {
        throw new ApiError(404, 'not_found', 'Invoice not found.');
      }
      if (lockedRecord.invoice.voidedAt || lockedRecord.invoice.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'Voided invoices cannot be emailed to clients.'
        );
      }

      if (lockedPlan === 'business') {
        const lockedDualPolicy = parseDualApprovalPolicy(lockedOrg.metadata);
        const lockedProfile = await txScoped.getDefaultProfile();
        const lockedDefaultCurrency = (lockedProfile?.defaultCurrency || 'USD')
          .trim()
          .toUpperCase();
        const lockedSourceQuoteTotalMu = await resolveSourceQuoteGrandTotalMu(
          tx,
          ctx.organization.id,
          lockedRecord.invoice
        );
        if (
          requiresDualApproval(
            lockedDualPolicy,
            lockedRecord.invoice.grandTotalMu,
            lockedRecord.invoice.issuerSnapshot?.documentType,
            lockedRecord.invoice.currencyCode,
            lockedDefaultCurrency,
            lockedSourceQuoteTotalMu
          )
        ) {
          const latestApprovals = await getLatestInvoiceApprovals(
            tx,
            ctx.organization.id,
            [lockedRecord.invoice.id]
          );
          const check = checkDualApprovalForSend({
            policy: lockedDualPolicy,
            invoice: lockedRecord.invoice,
            defaultCurrencyCode: lockedDefaultCurrency,
            lineItems: lockedRecord.lineItems,
            latestApproval: latestApprovals.get(lockedRecord.invoice.id),
            sourceQuoteGrandTotalMu: lockedSourceQuoteTotalMu,
          });
          if (!check.ok) {
            throw new ApiError(403, 'forbidden', check.reason);
          }
        }
      }

      const effectiveDailyLimit = getDailyEmailLimit(lockedOrg.createdAt, now);
      const sentToday = await countEmailsSentToday(ctx.organization.id, now, tx);
      if (sentToday >= effectiveDailyLimit) {
        const nextUtcMidnightMs = Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() + 1,
          0,
          0,
          0,
          0
        );
        const retryAfter = Math.max(1, Math.ceil((nextUtcMidnightMs - now.getTime()) / 1000));
        throw new ApiError(
          429,
          'daily_send_limit',
          `You have reached today's email sending limit (${effectiveDailyLimit}/day). Limits expand automatically as your account ages.`,
          { dailyLimit: effectiveDailyLimit, sentToday, retryAfter }
        );
      }

      const [inserted] = await tx
        .insert(schema.invoiceDeliveries)
        .values({
          organizationId: ctx.organization.id,
          invoiceId: lockedRecord.invoice.id,
          channel: 'email',
          recipient: input.to,
          providerMessageId: null,
          status: 'sent',
          note: cleanNote,
          createdByUserId: ctx.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return { delivery: inserted, sentTodayAfterReserve: sentToday + 1 };
    });

    let clientHubUrl: string | undefined;
    if (entitlements.clientHub && record.invoice.clientId) {
      const [cRow] = await db
        .select({ statementToken: schema.clients.statementToken })
        .from(schema.clients)
        .where(
          and(
            eq(schema.clients.organizationId, ctx.organization.id),
            eq(schema.clients.id, record.invoice.clientId)
          )
        )
        .limit(1);
      if (cRow?.statementToken) {
        clientHubUrl = `${appOrigin}/s/${encodeURIComponent(cRow.statementToken)}`;
      }
    }

    let providerMessageId: string | null;
    try {
      const sent = await sendInvoiceEmail({
        to: input.to,
        replyTo: businessEmail,
        businessName: profile.name || ctx.organization.name || 'EgretBill User',
        invoiceNumber: invoice.invoiceNumber,
        documentType: invoice.documentType ?? 'invoice',
        amountFormatted,
        dueDateFormatted,
        hostedUrl,
        paymentLink: safePaymentLink,
        personalNote: cleanNote || undefined,
        pdfFilename: safeFileName(invoice.invoiceNumber),
        pdfBuffer,
        extraAttachments,
        attachmentLinks,
        clientHubUrl,
      });
      providerMessageId = sent.id;
    } catch (sendErr) {
      // Refund the reserved daily slot cleanly if Resend fails
      await db
        .delete(schema.invoiceDeliveries)
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, ctx.organization.id),
            eq(schema.invoiceDeliveries.id, reservation.delivery.id)
          )
        )
        .catch((cleanupErr) => {
          console.error('[send-email] failed to refund reserved delivery row:', cleanupErr);
        });
      if (sendErr instanceof ApiError) {
        throw sendErr;
      }
      console.error('[send-email] delivery failed:', sendErr);
      throw new ApiError(
        502,
        'email_delivery_failed' as ApiErrorCode,
        'Could not deliver invoice email right now. Please check your recipient address and verified Reply-To email, then try again.'
      );
    }

    const month = utcMonth(now);

    let delivery: typeof schema.invoiceDeliveries.$inferSelect | undefined;
    try {
      const [updatedDelivery] = await db.transaction(async (tx) => {
        const updated = await tx
          .update(schema.invoiceDeliveries)
          .set({
            providerMessageId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.invoiceDeliveries.organizationId, ctx.organization.id),
              eq(schema.invoiceDeliveries.id, reservation.delivery.id)
            )
          )
          .returning();

        // Update invoice status Draft -> Sent and record sentAt
        await tx
          .update(schema.invoices)
          .set({
            ...(record.invoice.status === 'Draft' ? { status: 'Sent' as const } : {}),
            sentAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.invoices.id, record.invoice.id),
              eq(schema.invoices.organizationId, ctx.organization.id)
            )
          );

        // Increment monthly emailsSentCount
        await tx
          .insert(schema.usageMonthly)
          .values({
            organizationId: ctx.organization.id,
            month,
            pdfExportsCount: 0,
            emailsSentCount: 1,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [schema.usageMonthly.organizationId, schema.usageMonthly.month],
            set: {
              emailsSentCount: sql`${schema.usageMonthly.emailsSentCount} + 1`,
              updatedAt: now,
            },
          });

        await writeAuditLog(
          {
            organizationId: ctx.organization.id,
            actorUserId: ctx.user.id,
            actorType: 'user',
            actorRole: ctx.role,
            action: 'invoice.sent_email',
            entityType: 'invoice',
            entityId: record.invoice.id,
            diff: {
              invoiceNumber: record.invoice.invoiceNumber,
              channel: 'email',
              previousStatus: record.invoice.status,
              nextStatus:
                record.invoice.status === 'Draft' ? 'Sent' : record.invoice.status,
            },
            req,
          },
          tx
        );

        return updated;
      });
      delivery = updatedDelivery;
    } catch (finalizeErr) {
      // Email already sent: do NOT delete invoiceDeliveries row; log for reconciliation.
      console.error('[send-email] critical_reconciliation_needed: email sent but DB finalize failed', {
        organizationId: ctx.organization.id,
        invoiceId: record.invoice.id,
        deliveryId: reservation.delivery.id,
        providerMessageId,
        error: finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr),
      });
      throw finalizeErr;
    }

    const finalDelivery = delivery ?? reservation.delivery;

    return jsonNoStore({
      ok: true,
      hostedUrl,
      dailyRemaining: Math.max(0, dailyLimit - reservation.sentTodayAfterReserve),
      delivery: {
        id: finalDelivery.id,
        channel: finalDelivery.channel,
        recipient: finalDelivery.recipient,
        status: finalDelivery.status,
        note: finalDelivery.note,
        createdAt: finalDelivery.createdAt.toISOString(),
      },
      newStatus: record.invoice.status === 'Draft' ? 'Sent' : record.invoice.status,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
