import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getEffectivePlan } from '../../../../../lib/entitlements';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { clientIp, dailyIpHash } from '../../../../../lib/server/ip';
import { enforceRateLimit, ipRateLimitIdentifier } from '../../../../../lib/server/rateLimit';
import { EstimateApproveSchema } from '../../../../../lib/server/schemas';
import { validateAndSanitizeEstimateSignature } from '../../../../../lib/server/signatures';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  context: { params: Promise<{ token: string }> }
) {
  try {
    assertSameOrigin(req);

    await enforceRateLimit({
      key: `pubapprove:${ipRateLimitIdentifier(req)}`,
      limit: 15,
      windowSeconds: 300,
      req,
    });

    const { token } = await context.params;
    if (!token || token.length < 16 || token.length > 120) {
      throw new ApiError(404, 'not_found', 'Quote or estimate link not found.');
    }

    const input = await parseJsonBody(req, EstimateApproveSchema, 260_000);

    const db = await ensureDbReady();
    // Read-only token existence & status check before decoding signature PNGs with sharp (D12-09)
    const [preCheck] = await db
      .select({
        id: schema.invoices.id,
        organizationId: schema.invoices.organizationId,
        status: schema.invoices.status,
        sentAt: schema.invoices.sentAt,
        voidedAt: schema.invoices.voidedAt,
        estimateApprovedAt: schema.invoices.estimateApprovedAt,
        issuerSnapshot: schema.invoices.issuerSnapshot,
        orgPlan: schema.organization.plan,
        orgStatus: schema.organization.subscriptionStatus,
        orgTrialEndsAt: schema.organization.trialEndsAt,
        orgGracePeriodEndsAt: schema.organization.gracePeriodEndsAt,
      })
      .from(schema.invoices)
      .innerJoin(
        schema.organization,
        eq(schema.invoices.organizationId, schema.organization.id)
      )
      .where(eq(schema.invoices.publicToken, token))
      .limit(1);

    if (!preCheck) {
      throw new ApiError(404, 'not_found', 'Quote or estimate link not found.');
    }

    const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 24);
    await enforceRateLimit({
      key: `pubapprove-tok:${tokenHash}`,
      limit: 10,
      windowSeconds: 3600,
      req,
    });
    await enforceRateLimit({
      key: `pubapprove-org:${preCheck.organizationId}`,
      limit: 30,
      windowSeconds: 3600,
      req,
    });
    const prePlan = getEffectivePlan({
      plan: preCheck.orgPlan,
      subscriptionStatus: preCheck.orgStatus,
      trialEndsAt: preCheck.orgTrialEndsAt,
      gracePeriodEndsAt: preCheck.orgGracePeriodEndsAt,
    });
    if (
      preCheck.status === 'Draft' ||
      (!preCheck.sentAt &&
        (prePlan === 'free' ||
          preCheck.voidedAt !== null ||
          preCheck.status === 'Cancelled'))
    ) {
      throw new ApiError(404, 'not_found', 'Quote or estimate link not found.');
    }

    const preDocType = preCheck.issuerSnapshot?.documentType ?? 'invoice';
    if (preDocType !== 'quote' && preDocType !== 'estimate') {
      throw new ApiError(
        400,
        'validation_error',
        'Only quotes or estimates can be approved.'
      );
    }

    if (preCheck.voidedAt || preCheck.status === 'Cancelled') {
      throw new ApiError(
        409,
        'already_voided',
        'This quote or estimate has been voided and cannot be approved.'
      );
    }

    if (preCheck.status === 'Paid') {
      throw new ApiError(
        409,
        'conflict',
        'This quote or estimate has already been paid and cannot be approved.'
      );
    }

    if (preCheck.estimateApprovedAt) {
      throw new ApiError(
        409,
        'conflict',
        'This quote or estimate has already been approved.'
      );
    }

    const sig = await validateAndSanitizeEstimateSignature(input);
    const signedIpHash = dailyIpHash(clientIp(req.headers));
    const now = new Date();

    const approved = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          invoice: schema.invoices,
          org: schema.organization,
        })
        .from(schema.invoices)
        .innerJoin(
          schema.organization,
          eq(schema.invoices.organizationId, schema.organization.id)
        )
        .where(eq(schema.invoices.publicToken, token))
        .for('update')
        .limit(1);

      if (!row) {
        throw new ApiError(404, 'not_found', 'Quote or estimate link not found.');
      }

      const effectivePlan = getEffectivePlan(row.org);
      if (
        row.invoice.status === 'Draft' ||
        (!row.invoice.sentAt &&
          (effectivePlan === 'free' ||
            row.invoice.voidedAt !== null ||
            row.invoice.status === 'Cancelled'))
      ) {
        throw new ApiError(404, 'not_found', 'Quote or estimate link not found.');
      }

      const docType = row.invoice.issuerSnapshot?.documentType ?? 'invoice';
      if (docType !== 'quote' && docType !== 'estimate') {
        throw new ApiError(
          400,
          'validation_error',
          'Only quotes or estimates can be approved.'
        );
      }

      if (row.invoice.voidedAt || row.invoice.status === 'Cancelled') {
        throw new ApiError(
          409,
          'already_voided',
          'This quote or estimate has been voided and cannot be approved.'
        );
      }

      if (row.invoice.status === 'Paid') {
        throw new ApiError(
          409,
          'conflict',
          'This quote or estimate has already been paid and cannot be approved.'
        );
      }

      if (row.invoice.estimateApprovedAt) {
        throw new ApiError(
          409,
          'conflict',
          'This quote or estimate has already been approved.'
        );
      }

      if (input.expectedUpdatedAt !== undefined) {
        const expectedMs = Date.parse(input.expectedUpdatedAt);
        if (!Number.isFinite(expectedMs) || expectedMs !== row.invoice.updatedAt.getTime()) {
          throw new ApiError(
            409,
            'conflict',
            'This quote or estimate was updated after you opened it. Please refresh the page to review the latest pricing and terms before approving.'
          );
        }
      }

      const hasAgreement = Boolean(row.invoice.issuerSnapshot?.agreementBody?.trim());
      if (hasAgreement && input.agreementAccepted !== true) {
        throw new ApiError(
          400,
          'validation_error',
          'Please read and accept the Scope & Agreement terms before signing.'
        );
      }

      const nextSnapshot = hasAgreement
        ? {
            ...(row.invoice.issuerSnapshot ?? {
              name: '',
              ownerName: '',
              email: '',
              phone: '',
              website: '',
              address: '',
            }),
            agreementAcceptedAt: now.toISOString(),
          }
        : row.invoice.issuerSnapshot;

      const [updated] = await tx
        .update(schema.invoices)
        .set({
          estimateApprovedAt: now,
          estimateApprovedBy: sig.approverName,
          estimateSignatureType: sig.signatureType,
          estimateSignatureData: sig.signatureData,
          estimateSignerTitle: sig.signerTitle,
          estimateSignerEmail: sig.signerEmail,
          estimateSignedIpHash: signedIpHash,
          ...(hasAgreement ? { issuerSnapshot: nextSnapshot } : {}),
          updatedAt: now,
        })
        .where(eq(schema.invoices.id, row.invoice.id))
        .returning();

      await writeAuditLog(
        {
          organizationId: row.invoice.organizationId,
          actorUserId: null,
          actorType: 'system',
          actorRole: 'client',
          action: 'estimate.approved',
          entityType: 'invoice',
          entityId: row.invoice.id,
          diff: {
            invoiceNumber: row.invoice.invoiceNumber,
            documentType: docType,
            approverName: sig.approverName,
            signatureType: sig.signatureType,
            ...(sig.signerTitle ? { signerTitle: sig.signerTitle } : {}),
            approvedAt: now.toISOString(),
          },
          req,
        },
        tx
      );

      return updated;
    });

    return jsonNoStore({
      ok: true,
      invoiceNumber: approved.invoiceNumber,
      approvedAt: now.toISOString(),
      approvedBy: sig.approverName,
      signatureType: sig.signatureType,
      signatureData: sig.signatureData,
      signerTitle: sig.signerTitle,
    });
  } catch (err) {
    return handleApiError(err);
  }
}
