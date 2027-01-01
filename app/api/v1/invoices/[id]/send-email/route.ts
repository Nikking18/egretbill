import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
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
  sanitizeErrorForLog,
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
          throw new ApiError(403, 'dual_approval_required' as ApiErrorCode, check.reason);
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
    const appOrigin = resolveAppOrigin(req);
    const cleanNote = sanitizePlainTextNote(input.note);

    // Atomically lock the workspace and reserve a daily warm-up slot BEFORE rendering/sending via Resend
    // so parallel bursts cannot exceed the tiered daily cap (20/day wk1 -> 100/day -> 250/day)
    // and PDF/metadata are rendered from the exact locked DB snapshot.
    const reservation = await db.transaction(async (tx) => {
      const txScoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await txScoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      const lockedPlan = getEffectivePlan(lockedOrg, now);
      const lockedEntitlements = getEntitlements(lockedPlan);
      if (!lockedEntitlements.email) {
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

      const lockedProfile = await txScoped.getDefaultProfile();
      const lockedBusinessEmail = (lockedProfile?.email || ctx.user.email).trim().toLowerCase();
      const lockedReplyToVerified =
        (ctx.user.emailVerified && lockedBusinessEmail === ctx.user.email.trim().toLowerCase()) ||
        Boolean(lockedProfile?.emailVerified);
      if (!lockedReplyToVerified) {
        throw new ApiError(
          403,
          'email_unverified',
          `Please verify your business Reply-To email (${lockedBusinessEmail}) before sending client invoices.`,
          { email: lockedBusinessEmail }
        );
      }

      if (lockedPlan === 'business') {
        const lockedDualPolicy = parseDualApprovalPolicy(lockedOrg.metadata);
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

      const attachmentRows = await tx
        .select()
        .from(schema.invoiceAttachments)
        .where(
          txScoped.whereOrg(
            schema.invoiceAttachments,
            eq(schema.invoiceAttachments.invoiceId, lockedRecord.invoice.id)
          )
        )
        .orderBy(asc(schema.invoiceAttachments.createdAt));

      let clientHubStatementToken: string | null = null;
      if (lockedEntitlements.clientHub && lockedRecord.invoice.clientId) {
        const [cRow] = await tx
          .select({
            statementToken: schema.clients.statementToken,
            email: schema.clients.email,
          })
          .from(schema.clients)
          .where(
            and(
              eq(schema.clients.organizationId, ctx.organization.id),
              eq(schema.clients.id, lockedRecord.invoice.clientId)
            )
          )
          .limit(1);
        if (
          cRow?.statementToken &&
          cRow.email &&
          cRow.email.trim().toLowerCase() === input.to.trim().toLowerCase()
        ) {
          clientHubStatementToken = cRow.statementToken;
        }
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

      return {
        delivery: inserted,
        dailyLimit: effectiveDailyLimit,
        sentTodayAfterReserve: sentToday + 1,
        lockedRecord,
        lockedProfile,
        lockedPlan,
        lockedEntitlements,
        lockedOrgName: lockedOrg.name,
        businessEmail: lockedBusinessEmail,
        reservedUpdatedAt: lockedRecord.invoice.updatedAt,
        attachmentRows,
        clientHubStatementToken,
      };
    });

    const refundReservedDelivery = async () => {
      await db
        .delete(schema.invoiceDeliveries)
        .where(
          and(
            eq(schema.invoiceDeliveries.organizationId, ctx.organization.id),
            eq(schema.invoiceDeliveries.id, reservation.delivery.id)
          )
        )
        .catch((cleanupErr) => {
          console.error(
            '[send-email] failed to refund reserved delivery row:',
            sanitizeErrorForLog(cleanupErr)
          );
        });
    };

    const lockedInvoiceRow = reservation.lockedRecord.invoice;
    const invoice = serializeInvoice(
      lockedInvoiceRow,
      reservation.lockedRecord.lineItems
    );
    const pdfInvoice =
      invoice.status === 'Draft' ? { ...invoice, status: 'Sent' as const } : invoice;
    const profile = applyIssuerSnapshot(
      serializeProfile(reservation.lockedProfile),
      lockedInvoiceRow.issuerSnapshot
    );
    const { code, symbol } = getInvoiceCurrency(invoice, profile);
    const amountDue = invoice.status === 'Paid' ? 0 : Math.max(0, invoice.balanceDue);
    const amountFormatted = formatCurrency(amountDue, code, symbol);
    const dueDateFormatted = invoice.dueDate ? formatDate(invoice.dueDate) : '';
    const hostedUrl = `${appOrigin}/i/${lockedInvoiceRow.publicToken}`;
    const safePaymentLink =
      sanitizeSafeUrl(invoice.paymentLink, ['https:', 'http:', 'upi:'], {
        rejectPrivateHosts: true,
      }) || undefined;
    const clientHubUrl = reservation.clientHubStatementToken
      ? `${appOrigin}/s/${encodeURIComponent(reservation.clientHubStatementToken)}`
      : undefined;

    let pdfBuffer: Buffer;
    let extraAttachments: InvoiceEmailAttachment[] = [];
    let attachmentLinks: InvoiceEmailAttachmentLink[] = [];
    try {
      // Fetch private logo so Pro/Business PDFs include the business logo
      profile.logoBase64 = reservation.lockedEntitlements.logoOnExport
        ? await loadOrgLogoDataUri(reservation.lockedProfile?.logoStorageKey)
        : '';

      pdfBuffer = await renderInvoicePdf(
        pdfInvoice,
        profile,
        policyFor(reservation.lockedPlan)
      );

      // Load supporting invoice attachments: attach directly if combined <= 10 MB,
      // otherwise include safe hosted download links in the email body.
      if (reservation.attachmentRows.length > 0) {
        const storage = getObjectStorage();
        const expectedTotalBytes =
          pdfBuffer.byteLength +
          reservation.attachmentRows.reduce((sum, a) => sum + Math.max(0, a.sizeBytes), 0);

        const buildFallbackLinks = (): InvoiceEmailAttachmentLink[] =>
          reservation.attachmentRows.map((att) => ({
            fileName: sanitizeAttachmentFileName(att.fileName),
            url: `${appOrigin}/api/i/${encodeURIComponent(lockedInvoiceRow.publicToken)}/attachments/${encodeURIComponent(att.id)}`,
            sizeBytes: att.sizeBytes,
          }));

        if (expectedTotalBytes <= MAX_EMAIL_ATTACHMENTS_BYTES) {
          const loaded: InvoiceEmailAttachment[] = [];
          let actualTotalBytes = pdfBuffer.byteLength;
          let loadFailed = false;

          for (const att of reservation.attachmentRows) {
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

          if (!loadFailed && loaded.length === reservation.attachmentRows.length) {
            extraAttachments = loaded;
          } else {
            attachmentLinks = buildFallbackLinks();
          }
        } else {
          attachmentLinks = buildFallbackLinks();
        }
      }
    } catch (prepErr) {
      await refundReservedDelivery();
      throw prepErr;
    }

    let providerMessageId: string | null;
    try {
      const sent = await sendInvoiceEmail({
        to: input.to,
        replyTo: reservation.businessEmail,
        businessName: profile.name || reservation.lockedOrgName || 'EgretBill User',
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
      await refundReservedDelivery();
      if (sendErr instanceof ApiError) {
        throw sendErr;
      }
      console.error('[send-email] delivery failed:', sanitizeErrorForLog(sendErr));
      throw new ApiError(
        502,
        'email_delivery_failed' as ApiErrorCode,
        'Could not deliver invoice email right now. Please check your recipient address and verified Reply-To email, then try again.'
      );
    }

    const month = utcMonth(now);

    let finalizeResult: {
      delivery: typeof schema.invoiceDeliveries.$inferSelect | undefined;
      promotionAborted: 'voided' | 'dual_approval' | null;
      promotionAbortedReason: string | null;
      newStatus: string;
    };
    try {
      finalizeResult = await db.transaction(async (tx) => {
        const txScoped = withOrgScope(ctx.organization.id, tx);
        const [updatedDelivery] = await tx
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

        // Lock org -> invoice FOR UPDATE to verify state wasn't voided or modified mid-flight
        const lockedOrg = await txScoped.lockOrgForUpdate();
        const freshRecord = await txScoped.getInvoiceWithItems(lockedInvoiceRow.id, {
          forUpdate: true,
        });

        let promotionAborted: 'voided' | 'dual_approval' | null = null;
        let promotionAbortedReason: string | null = null;
        let finalStatus: string = freshRecord?.invoice.status ?? lockedInvoiceRow.status;

        if (
          !freshRecord ||
          freshRecord.invoice.voidedAt ||
          freshRecord.invoice.status === 'Cancelled'
        ) {
          promotionAborted = 'voided';
          promotionAbortedReason =
            'Invoice was voided or cancelled while the email was sending.';
        } else {
          const modifiedMidFlight =
            freshRecord.invoice.updatedAt.getTime() !==
            reservation.reservedUpdatedAt.getTime();
          let dualApprovalOk = true;
          if (modifiedMidFlight && freshRecord.invoice.status === 'Draft') {
            const finalizePlan = getEffectivePlan(lockedOrg ?? ctx.organization, now);
            if (finalizePlan === 'business') {
              const finalizeDualPolicy = parseDualApprovalPolicy(
                (lockedOrg ?? ctx.organization).metadata
              );
              const finalizeProfile = await txScoped.getDefaultProfile();
              const finalizeDefaultCurrency = (
                finalizeProfile?.defaultCurrency || 'USD'
              )
                .trim()
                .toUpperCase();
              const finalizeSourceQuoteTotalMu =
                await resolveSourceQuoteGrandTotalMu(
                  tx,
                  ctx.organization.id,
                  freshRecord.invoice
                );
              if (
                requiresDualApproval(
                  finalizeDualPolicy,
                  freshRecord.invoice.grandTotalMu,
                  freshRecord.invoice.issuerSnapshot?.documentType,
                  freshRecord.invoice.currencyCode,
                  finalizeDefaultCurrency,
                  finalizeSourceQuoteTotalMu
                )
              ) {
                const latestApprovals = await getLatestInvoiceApprovals(
                  tx,
                  ctx.organization.id,
                  [freshRecord.invoice.id]
                );
                const check = checkDualApprovalForSend({
                  policy: finalizeDualPolicy,
                  invoice: freshRecord.invoice,
                  defaultCurrencyCode: finalizeDefaultCurrency,
                  lineItems: freshRecord.lineItems,
                  latestApproval: latestApprovals.get(freshRecord.invoice.id),
                  sourceQuoteGrandTotalMu: finalizeSourceQuoteTotalMu,
                });
                if (!check.ok) {
                  dualApprovalOk = false;
                  promotionAborted = 'dual_approval';
                  promotionAbortedReason = check.reason;
                }
              }
            }
          }

          if (dualApprovalOk) {
            const nextStatus =
              freshRecord.invoice.status === 'Draft'
                ? 'Sent'
                : freshRecord.invoice.status;
            await tx
              .update(schema.invoices)
              .set({
                ...(freshRecord.invoice.status === 'Draft'
                  ? { status: 'Sent' as const }
                  : {}),
                sentAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.invoices.id, freshRecord.invoice.id),
                  eq(schema.invoices.organizationId, ctx.organization.id),
                  isNull(schema.invoices.voidedAt),
                  ne(schema.invoices.status, 'Cancelled')
                )
              );
            finalStatus = nextStatus;
          }
        }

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
            entityId: lockedInvoiceRow.id,
            diff: {
              invoiceNumber: lockedInvoiceRow.invoiceNumber,
              channel: 'email',
              previousStatus: lockedInvoiceRow.status,
              nextStatus: finalStatus,
              ...(promotionAborted ? { promotionAborted } : {}),
            },
            req,
          },
          tx
        );

        return {
          delivery: updatedDelivery,
          promotionAborted,
          promotionAbortedReason,
          newStatus: finalStatus,
        };
      });
    } catch (finalizeErr) {
      // Email already sent: do NOT delete invoiceDeliveries row; log for reconciliation.
      console.error('[send-email] critical_reconciliation_needed: email sent but DB finalize failed', {
        organizationId: ctx.organization.id,
        invoiceId: lockedInvoiceRow.id,
        deliveryId: reservation.delivery.id,
        providerMessageId,
        error: sanitizeErrorForLog(finalizeErr),
      });
      throw finalizeErr;
    }

    if (finalizeResult.promotionAborted === 'voided') {
      throw new ApiError(
        409,
        'already_voided',
        finalizeResult.promotionAbortedReason ||
          'Invoice was voided or cancelled while the email was sending.'
      );
    }
    if (finalizeResult.promotionAborted === 'dual_approval') {
      throw new ApiError(
        403,
        'dual_approval_required' as ApiErrorCode,
        finalizeResult.promotionAbortedReason ||
          'Invoice was modified mid-flight and requires Dual Approval before sending.'
      );
    }

    const finalDelivery = finalizeResult.delivery ?? reservation.delivery;

    return jsonNoStore({
      ok: true,
      hostedUrl,
      dailyRemaining: Math.max(
        0,
        reservation.dailyLimit - reservation.sentTodayAfterReserve
      ),
      delivery: {
        id: finalDelivery.id,
        channel: finalDelivery.channel,
        recipient: finalDelivery.recipient,
        status: finalDelivery.status,
        note: finalDelivery.note,
        createdAt: finalDelivery.createdAt.toISOString(),
      },
      newStatus: finalizeResult.newStatus,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
