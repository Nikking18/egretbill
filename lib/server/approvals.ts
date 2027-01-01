import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import { hasPermission } from '../roles';
import type { DbOrTx } from './db';
import * as schema from './db/schema';
import type { ClientSnapshot, IssuerSnapshot } from './db/schema';

export interface InvoiceApprovalSummary {
  invoiceId: string;
  approvedAt: string;
  approvedByUserId: string | null;
  approvedByName: string;
  approvedByRole: string;
  approvedByActiveCanApprove?: boolean;
  note: string | null;
  grandTotalMu?: number;
  approvalFingerprint?: string;
  auditLogId: string;
  lastEditorUserId?: string | null;
  materialEditorUserIds?: string[];
}

export type ApprovalFingerprintInvoice = {
  clientId?: string | null;
  invoiceNumber: string;
  issueDate: string;
  dueDate?: string | null;
  paymentTerms?: string | null;
  projectTitle?: string | null;
  poNumber?: string | null;
  currencyCode: string;
  currencySymbol: string;
  invoiceLanguage?: string | null;
  clientSnapshot: ClientSnapshot | null | undefined;
  issuerSnapshot: IssuerSnapshot | null | undefined;
  discountType: string;
  discountValue: number;
  taxRateBps: number;
  taxRatePpm?: number | null;
  shippingFeeMu: number;
  taxMode?: string | null;
  withholdingRateBps?: number | null;
  depositRequiredMu?: number | null;
  grandTotalMu: number;
  notes: string;
  paymentInstructions: string;
  paymentLink?: string | null;
  terms: string;
};

export type ApprovalFingerprintLineItem = Pick<
  typeof schema.invoiceLineItems.$inferSelect,
  | 'position'
  | 'description'
  | 'quantityMilli'
  | 'unitType'
  | 'unitPriceMu'
  | 'discountMu'
  | 'taxable'
> & { id?: string | null };

export function computeInvoiceApprovalFingerprint(
  invoiceRow: ApprovalFingerprintInvoice,
  lineItems: readonly ApprovalFingerprintLineItem[]
): string {
  const cs = invoiceRow.clientSnapshot;
  const is = invoiceRow.issuerSnapshot;
  const isActiveLateFee = Boolean(is?.lateFeeAppliedAt && !is?.lateFeeWaivedAt);
  const activeLateFeeLineItemId =
    isActiveLateFee && is?.lateFeeLineItemId ? is.lateFeeLineItemId : null;
  const declaredLateFeeMu =
    isActiveLateFee &&
    typeof is?.lateFeeAmountMu === 'number' &&
    Number.isFinite(is.lateFeeAmountMu) &&
    is.lateFeeAmountMu > 0
      ? Math.round(is.lateFeeAmountMu)
      : 0;
  const matchedLateFeeLine = activeLateFeeLineItemId
    ? lineItems.find((li) => li.id && li.id === activeLateFeeLineItemId)
    : undefined;
  const matchedLateFeeLineMu = matchedLateFeeLine
    ? Math.max(
        0,
        Number(
          (BigInt(Math.max(0, Math.round(matchedLateFeeLine.quantityMilli))) *
            BigInt(Math.max(0, Math.round(matchedLateFeeLine.unitPriceMu))) +
            500n) /
            1000n
        ) - matchedLateFeeLine.discountMu
      )
    : 0;
  const excludeActiveLateFeeLine = Boolean(
    matchedLateFeeLine &&
      declaredLateFeeMu > 0 &&
      matchedLateFeeLineMu === declaredLateFeeMu
  );
  const activeLateFeeMu = excludeActiveLateFeeLine ? declaredLateFeeMu : 0;
  const effectiveGrandTotalMu = Math.max(0, invoiceRow.grandTotalMu - activeLateFeeMu);

  const payload = {
    clientId: invoiceRow.clientId ?? null,
    invoiceNumber: invoiceRow.invoiceNumber,
    documentType: is?.documentType ?? 'invoice',
    date: invoiceRow.issueDate,
    dueDate: invoiceRow.dueDate ?? '',
    paymentTerms: invoiceRow.paymentTerms ?? '',
    projectTitle: invoiceRow.projectTitle ?? '',
    poNumber: invoiceRow.poNumber ?? '',
    currencyCode: (invoiceRow.currencyCode || 'USD').trim() || 'USD',
    currencySymbol: invoiceRow.currencySymbol,
    invoiceLanguage: invoiceRow.invoiceLanguage?.trim() || 'en',
    clientSnapshot: {
      name: cs?.name ?? '',
      company: cs?.company ?? '',
      email: cs?.email ?? '',
      phone: cs?.phone ?? '',
      taxId: cs?.taxId ?? '',
      address: cs?.address ?? '',
    },
    issuerSnapshot: {
      name: is?.name ?? '',
      ownerName: is?.ownerName ?? '',
      email: is?.email ?? '',
      phone: is?.phone ?? '',
      website: is?.website ?? '',
      address: is?.address ?? '',
      taxId: is?.taxId ?? '',
      documentType: is?.documentType ?? 'invoice',
      serviceDate: is?.serviceDate ?? '',
      reverseCharge: Boolean(is?.reverseCharge),
      smallBusinessExempt: Boolean(is?.smallBusinessExempt),
      secondaryTaxLabel: is?.secondaryTaxLabel ?? '',
      secondaryTaxRate:
        typeof is?.secondaryTaxRate === 'number' && Number.isFinite(is.secondaryTaxRate)
          ? is.secondaryTaxRate
          : 0,
      lateFeeOptOut: Boolean(is?.lateFeeOptOut),
      agreementTitle: is?.agreementTitle ?? '',
      agreementBody: is?.agreementBody ?? '',
    },
    discountType: invoiceRow.discountType,
    discountValueMu: invoiceRow.discountValue,
    taxRateBps: invoiceRow.taxRateBps,
    taxRatePpm: invoiceRow.taxRatePpm ?? invoiceRow.taxRateBps * 100,
    shippingFeeMu: invoiceRow.shippingFeeMu,
    taxMode: invoiceRow.taxMode ?? 'exclusive',
    withholdingRateBps: invoiceRow.withholdingRateBps ?? 0,
    depositRequiredMu: invoiceRow.depositRequiredMu ?? null,
    grandTotalMu: effectiveGrandTotalMu,
    notes: invoiceRow.notes,
    paymentInstructions: invoiceRow.paymentInstructions,
    paymentLink: invoiceRow.paymentLink ?? '',
    terms: invoiceRow.terms,
    lineItems: [...lineItems]
      .filter(
        (li) =>
          !(
            excludeActiveLateFeeLine &&
            activeLateFeeLineItemId &&
            li.id &&
            li.id === activeLateFeeLineItemId
          )
      )
      .sort((a, b) => a.position - b.position)
      .map((li) => ({
        description: li.description,
        quantityMilli: li.quantityMilli,
        unitType: li.unitType,
        unitPriceMu: li.unitPriceMu,
        discountMu: li.discountMu,
        taxable: li.taxable,
      })),
  };

  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function canRoleApproveInvoices(role: string | null | undefined): boolean {
  return hasPermission(role, 'invoice:approve');
}

export function isNonMaterialStatusOrPaymentAuditRow(row: {
  action: string;
  diffJson: unknown;
}): boolean {
  if (
    row.action === 'invoice.payment_updated' ||
    row.action === 'invoice.status_updated'
  ) {
    return true;
  }
  if (
    row.action === 'invoice.updated' &&
    row.diffJson &&
    typeof row.diffJson === 'object' &&
    !Array.isArray(row.diffJson)
  ) {
    const d = row.diffJson as Record<string, unknown>;
    if (d.statusOrPaymentOnly !== true) {
      return false;
    }
    const hasStatusDiff =
      'previousStatus' in d &&
      'nextStatus' in d &&
      'previousAmountPaidMu' in d &&
      'nextAmountPaidMu' in d;
    const hasGrandTotalPair =
      'previousGrandTotalMu' in d && 'nextGrandTotalMu' in d;
    const grandTotalChanged = hasGrandTotalPair
      ? d.previousGrandTotalMu !== d.nextGrandTotalMu
      : 'previousGrandTotalMu' in d || 'nextGrandTotalMu' in d;
    if (hasStatusDiff && !grandTotalChanged) {
      return true;
    }
  }
  return false;
}

export function isInvoiceApprovalValid(
  approval: InvoiceApprovalSummary | null | undefined,
  invoiceRow: ApprovalFingerprintInvoice & { status?: string | null },
  lineItems: readonly ApprovalFingerprintLineItem[]
): boolean {
  if (!approval) return false;
  if (
    invoiceRow.status === 'Draft' &&
    approval.approvedByActiveCanApprove === false
  ) {
    return false;
  }
  if (approval.approvalFingerprint) {
    return (
      approval.approvalFingerprint ===
      computeInvoiceApprovalFingerprint(invoiceRow, lineItems)
    );
  }
  return (
    approval.grandTotalMu === undefined ||
    approval.grandTotalMu === invoiceRow.grandTotalMu
  );
}

const INVOICE_EDIT_AUDIT_ACTIONS = new Set([
  'invoice.created',
  'invoice.updated',
  'invoice.attachment_added',
  'invoice.attachment_removed',
  'autopilot.draft_approved',
  'estimate.converted',
  'estimate.progress_draw_created',
]);

function extractDiffAuthorIds(diffJson: unknown): string[] {
  if (!diffJson || typeof diffJson !== 'object' || Array.isArray(diffJson)) {
    return [];
  }
  const d = diffJson as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof d.originalAuthorUserId === 'string' && d.originalAuthorUserId.trim()) {
    ids.push(d.originalAuthorUserId.trim());
  }
  if (typeof d.sourceQuoteAuthorUserId === 'string' && d.sourceQuoteAuthorUserId.trim()) {
    ids.push(d.sourceQuoteAuthorUserId.trim());
  }
  return ids;
}

/**
 * Resolves the most recent `invoice.approved` audit log entry for each requested
 * invoice ID within a single organization, along with the latest substantive editor
 * user ID (`lastEditorUserId`) for self-approval enforcement and active member
 * approver capability for Drafts. Zero extra schema migrations needed.
 */
export async function getLatestInvoiceApprovals(
  executor: DbOrTx,
  organizationId: string,
  invoiceIds: readonly string[]
): Promise<Map<string, InvoiceApprovalSummary>> {
  const result = new Map<string, InvoiceApprovalSummary>();
  if (invoiceIds.length === 0) return result;

  const rows = await executor
    .select({
      id: schema.auditLogs.id,
      entityId: schema.auditLogs.entityId,
      action: schema.auditLogs.action,
      actorUserId: schema.auditLogs.actorUserId,
      actorRole: schema.auditLogs.actorRole,
      diffJson: schema.auditLogs.diffJson,
      createdAt: schema.auditLogs.createdAt,
      userName: schema.user.name,
      userEmail: schema.user.email,
    })
    .from(schema.auditLogs)
    .leftJoin(schema.user, eq(schema.auditLogs.actorUserId, schema.user.id))
    .where(
      and(
        eq(schema.auditLogs.organizationId, organizationId),
        eq(schema.auditLogs.entityType, 'invoice'),
        inArray(schema.auditLogs.action, [
          'invoice.approved',
          'invoice.approval_invalidated',
          'invoice.created',
          'invoice.updated',
          'invoice.attachment_added',
          'invoice.attachment_removed',
          'autopilot.draft_approved',
          'estimate.converted',
          'estimate.progress_draw_created',
        ]),
        inArray(schema.auditLogs.entityId, [...invoiceIds])
      )
    )
    .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id));

  const latestApprovalRows = new Map<string, (typeof rows)[number]>();
  const invalidatedInvoiceIds = new Set<string>();
  const latestEditorIds = new Map<string, string | null>();
  const materialEditorsByInvoice = new Map<string, Set<string>>();

  for (const row of rows) {
    if (row.action === 'invoice.approval_invalidated') {
      if (!latestApprovalRows.has(row.entityId)) {
        invalidatedInvoiceIds.add(row.entityId);
      }
    } else if (row.action === 'invoice.approved') {
      if (!latestApprovalRows.has(row.entityId) && !invalidatedInvoiceIds.has(row.entityId)) {
        latestApprovalRows.set(row.entityId, row);
      }
    } else if (
      INVOICE_EDIT_AUDIT_ACTIONS.has(row.action) &&
      !isNonMaterialStatusOrPaymentAuditRow(row)
    ) {
      const diffAuthors = extractDiffAuthorIds(row.diffJson);
      if (!latestEditorIds.has(row.entityId)) {
        latestEditorIds.set(row.entityId, row.actorUserId ?? diffAuthors[0] ?? null);
      }
      if (row.actorUserId || diffAuthors.length > 0) {
        let bucket = materialEditorsByInvoice.get(row.entityId);
        if (!bucket) {
          bucket = new Set<string>();
          materialEditorsByInvoice.set(row.entityId, bucket);
        }
        if (row.actorUserId) {
          bucket.add(row.actorUserId);
        }
        for (const authorId of diffAuthors) {
          bucket.add(authorId);
        }
      }
    }
  }

  // Also include source quote creators for converted / progress-draw invoices (non-Change Order)
  const approvedInvoiceIds = Array.from(latestApprovalRows.keys());
  if (approvedInvoiceIds.length > 0) {
    const invOriginRows = await executor
      .select({
        id: schema.invoices.id,
        convertedFromId: schema.invoices.convertedFromId,
        issuerSnapshot: schema.invoices.issuerSnapshot,
        createdAt: schema.invoices.createdAt,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          inArray(schema.invoices.id, approvedInvoiceIds)
        )
      );
    const convertedOrigins = invOriginRows.filter(
      (r) => r.convertedFromId && r.issuerSnapshot?.isChangeOrder !== true
    );
    const sourceQuoteIds = Array.from(
      new Set(convertedOrigins.map((r) => r.convertedFromId as string))
    );
    if (sourceQuoteIds.length > 0) {
      const maxChildCreatedAt = convertedOrigins.reduce<Date | null>(
        (max, r) => (!max || r.createdAt > max ? r.createdAt : max),
        null
      );
      const [sourceRows, sourceAuditRows] = await Promise.all([
        executor
          .select({
            id: schema.invoices.id,
            createdByUserId: schema.invoices.createdByUserId,
          })
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.organizationId, organizationId),
              inArray(schema.invoices.id, sourceQuoteIds)
            )
          ),
        executor
          .select({
            entityId: schema.auditLogs.entityId,
            action: schema.auditLogs.action,
            actorUserId: schema.auditLogs.actorUserId,
            diffJson: schema.auditLogs.diffJson,
            createdAt: schema.auditLogs.createdAt,
          })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.organizationId, organizationId),
              eq(schema.auditLogs.entityType, 'invoice'),
              inArray(schema.auditLogs.entityId, sourceQuoteIds),
              ...(maxChildCreatedAt
                ? [lte(schema.auditLogs.createdAt, maxChildCreatedAt)]
                : []),
              inArray(schema.auditLogs.action, [
                'invoice.created',
                'invoice.updated',
                'invoice.attachment_added',
                'invoice.attachment_removed',
                'autopilot.draft_approved',
                'estimate.converted',
                'estimate.progress_draw_created',
              ])
            )
          ),
      ]);
      const sourceAuthorById = new Map(sourceRows.map((s) => [s.id, s.createdByUserId]));
      const sourceAuditEntriesByQuoteId = new Map<
        string,
        Array<{ createdAt: Date; editors: string[] }>
      >();
      for (const sRow of sourceAuditRows) {
        if (isNonMaterialStatusOrPaymentAuditRow(sRow)) continue;
        const diffAuthors = extractDiffAuthorIds(sRow.diffJson);
        if (!sRow.actorUserId && diffAuthors.length === 0) continue;
        const rowEditors: string[] = [];
        if (sRow.actorUserId) {
          rowEditors.push(sRow.actorUserId);
        }
        for (const authorId of diffAuthors) {
          rowEditors.push(authorId);
        }
        let quoteBucket = sourceAuditEntriesByQuoteId.get(sRow.entityId);
        if (!quoteBucket) {
          quoteBucket = [];
          sourceAuditEntriesByQuoteId.set(sRow.entityId, quoteBucket);
        }
        quoteBucket.push({ createdAt: sRow.createdAt, editors: rowEditors });
      }
      for (const invOrigin of convertedOrigins) {
        const sourceAuthor = sourceAuthorById.get(invOrigin.convertedFromId as string);
        const sourceEntries = sourceAuditEntriesByQuoteId.get(
          invOrigin.convertedFromId as string
        );
        const matchingEditors = sourceEntries
          ? sourceEntries
              .filter((entry) => entry.createdAt.getTime() <= invOrigin.createdAt.getTime())
              .flatMap((entry) => entry.editors)
          : [];
        if (sourceAuthor || matchingEditors.length > 0) {
          let bucket = materialEditorsByInvoice.get(invOrigin.id);
          if (!bucket) {
            bucket = new Set<string>();
            materialEditorsByInvoice.set(invOrigin.id, bucket);
          }
          if (sourceAuthor) {
            bucket.add(sourceAuthor);
          }
          for (const edId of matchingEditors) {
            bucket.add(edId);
          }
        }
      }
    }
  }

  const approverUserIds = Array.from(
    new Set(
      Array.from(latestApprovalRows.values())
        .map((r) => r.actorUserId)
        .filter((uid): uid is string => typeof uid === 'string' && uid.length > 0)
    )
  );
  const memberRoleByUserId = new Map<string, string>();
  if (approverUserIds.length > 0) {
    const memberRows = await executor
      .select({
        userId: schema.member.userId,
        role: schema.member.role,
      })
      .from(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, organizationId),
          inArray(schema.member.userId, approverUserIds)
        )
      );
    for (const m of memberRows) {
      memberRoleByUserId.set(m.userId, m.role);
    }
  }

  for (const [entityId, row] of latestApprovalRows) {
    const diff =
      row.diffJson && typeof row.diffJson === 'object'
        ? (row.diffJson as Record<string, unknown>)
        : null;
    const diffName =
      typeof diff?.approvedByName === 'string' && diff.approvedByName.trim()
        ? diff.approvedByName.trim()
        : null;
    const approvedByName =
      diffName ||
      row.userName?.trim() ||
      row.userEmail?.trim() ||
      row.actorRole ||
      'Team member';
    const note =
      typeof diff?.note === 'string' && diff.note.trim() ? diff.note.trim() : null;
    const grandTotalMu =
      typeof diff?.grandTotalMu === 'number' && Number.isFinite(diff.grandTotalMu)
        ? diff.grandTotalMu
        : undefined;
    const approvalFingerprint =
      typeof diff?.approvalFingerprint === 'string' && diff.approvalFingerprint.trim()
        ? diff.approvalFingerprint.trim()
        : undefined;
    const currentMemberRole = row.actorUserId
      ? memberRoleByUserId.get(row.actorUserId) ?? null
      : null;
    const approvedByActiveCanApprove = row.actorUserId
      ? currentMemberRole !== null && canRoleApproveInvoices(currentMemberRole)
      : undefined;

    result.set(entityId, {
      invoiceId: entityId,
      approvedAt: row.createdAt.toISOString(),
      approvedByUserId: row.actorUserId ?? null,
      approvedByName,
      approvedByRole: row.actorRole || 'approver',
      ...(approvedByActiveCanApprove !== undefined ? { approvedByActiveCanApprove } : {}),
      note,
      ...(grandTotalMu !== undefined ? { grandTotalMu } : {}),
      ...(approvalFingerprint !== undefined ? { approvalFingerprint } : {}),
      auditLogId: row.id,
      lastEditorUserId: latestEditorIds.get(entityId) ?? null,
      materialEditorUserIds: Array.from(materialEditorsByInvoice.get(entityId) ?? []),
    });
  }

  return result;
}
