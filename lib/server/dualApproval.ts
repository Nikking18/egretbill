import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import type { DbOrTx } from './db';
import * as schema from './db/schema';
import { fromMinorUnits, toMinorUnits } from './money';
import {
  isInvoiceApprovalValid,
  isNonMaterialStatusOrPaymentAuditRow,
  type ApprovalFingerprintInvoice,
  type ApprovalFingerprintLineItem,
  type InvoiceApprovalSummary,
} from './approvals';

export interface DualApprovalPolicy {
  enabled: boolean;
  thresholdMu: number;
  requireDifferentApprover: boolean;
  currencyCode?: string;
}

export const DEFAULT_DUAL_APPROVAL_POLICY: DualApprovalPolicy = {
  enabled: false,
  thresholdMu: 500_000,
  requireDifferentApprover: true,
};

export function parseDualApprovalPolicy(
  metadataText: string | null | undefined
): DualApprovalPolicy {
  if (!metadataText || !metadataText.trim()) {
    return { ...DEFAULT_DUAL_APPROVAL_POLICY };
  }
  try {
    const parsed = JSON.parse(metadataText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_DUAL_APPROVAL_POLICY };
    }
    const raw = parsed.dualApproval;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ...DEFAULT_DUAL_APPROVAL_POLICY };
    }
    const obj = raw as Record<string, unknown>;
    const enabled = obj.enabled === true;
    const thresholdMu =
      typeof obj.thresholdMu === 'number' &&
      Number.isSafeInteger(obj.thresholdMu) &&
      obj.thresholdMu >= 0
        ? obj.thresholdMu
        : DEFAULT_DUAL_APPROVAL_POLICY.thresholdMu;
    const requireDifferentApprover =
      typeof obj.requireDifferentApprover === 'boolean'
        ? obj.requireDifferentApprover
        : DEFAULT_DUAL_APPROVAL_POLICY.requireDifferentApprover;
    const currencyCode =
      typeof obj.currencyCode === 'string' && /^[A-Za-z]{3}$/.test(obj.currencyCode.trim())
        ? obj.currencyCode.trim().toUpperCase()
        : undefined;

    return {
      enabled,
      thresholdMu,
      requireDifferentApprover,
      ...(currencyCode ? { currencyCode } : {}),
    };
  } catch {
    return { ...DEFAULT_DUAL_APPROVAL_POLICY };
  }
}

export function mergeDualApprovalMetadata(
  existingMetadataText: string | null | undefined,
  nextPolicy: DualApprovalPolicy
): string {
  let base: Record<string, unknown> = {};
  if (existingMetadataText && existingMetadataText.trim()) {
    try {
      const parsed = JSON.parse(existingMetadataText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      base = {};
    }
  }
  base.dualApproval = {
    enabled: Boolean(nextPolicy.enabled),
    thresholdMu: Math.max(0, Math.round(nextPolicy.thresholdMu)),
    requireDifferentApprover: Boolean(nextPolicy.requireDifferentApprover),
    ...(nextPolicy.currencyCode && /^[A-Za-z]{3}$/.test(nextPolicy.currencyCode.trim())
      ? { currencyCode: nextPolicy.currencyCode.trim().toUpperCase() }
      : {}),
  };
  return JSON.stringify(base);
}

export function requiresDualApproval(
  policy: DualApprovalPolicy,
  grandTotalMu: number,
  documentType?: string | null,
  invoiceCurrencyCode?: string | null,
  defaultCurrencyCode?: string | null,
  sourceQuoteGrandTotalMu?: number | null
): boolean {
  const effectiveGrandTotalMu =
    typeof sourceQuoteGrandTotalMu === 'number' &&
    Number.isFinite(sourceQuoteGrandTotalMu) &&
    sourceQuoteGrandTotalMu > 0
      ? Math.max(grandTotalMu, Math.round(sourceQuoteGrandTotalMu))
      : grandTotalMu;
  const docType = documentType ?? 'invoice';
  if (
    policy.enabled !== true ||
    effectiveGrandTotalMu <= 0 ||
    policy.thresholdMu < 0 ||
    docType === 'quote' ||
    docType === 'estimate'
  ) {
    return false;
  }
  const thresholdCur = (policy.currencyCode || defaultCurrencyCode || 'USD')
    .trim()
    .toUpperCase();
  if (invoiceCurrencyCode) {
    const invCur = invoiceCurrencyCode.trim().toUpperCase();
    if (invCur !== thresholdCur) {
      return true;
    }
  }
  const normalizedThresholdMu = toMinorUnits(
    fromMinorUnits(policy.thresholdMu, thresholdCur),
    thresholdCur
  );
  return effectiveGrandTotalMu >= normalizedThresholdMu;
}

export async function resolveSourceQuoteGrandTotalMu(
  executor: DbOrTx,
  organizationId: string,
  invoice: {
    convertedFromId?: string | null;
    issuerSnapshot?: schema.IssuerSnapshot | null;
  }
): Promise<number | null> {
  const pd = invoice.issuerSnapshot?.progressDraw as
    | (schema.ProgressDrawMeta & { sourceQuoteGrandTotalMu?: unknown })
    | undefined;
  if (pd) {
    if (
      typeof pd.sourceQuoteGrandTotalMu === 'number' &&
      Number.isFinite(pd.sourceQuoteGrandTotalMu) &&
      pd.sourceQuoteGrandTotalMu > 0
    ) {
      return Math.round(pd.sourceQuoteGrandTotalMu);
    }
    const sourceId = pd.sourceQuoteId || invoice.convertedFromId;
    if (!sourceId) {
      return null;
    }
    const [row] = await executor
      .select({ grandTotalMu: schema.invoices.grandTotalMu })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, sourceId)
        )
      )
      .limit(1);
    return row?.grandTotalMu ?? null;
  }

  if (invoice.issuerSnapshot?.isChangeOrder !== true || !invoice.convertedFromId) {
    return null;
  }

  const visited = new Set<string>();
  let currentId: string | null = invoice.convertedFromId;
  let maxGrandTotalMu: number | null = null;

  for (let depth = 0; depth < 10 && currentId; depth += 1) {
    if (visited.has(currentId)) break;
    visited.add(currentId);

    const [row] = await executor
      .select({
        grandTotalMu: schema.invoices.grandTotalMu,
        convertedFromId: schema.invoices.convertedFromId,
        issuerSnapshot: schema.invoices.issuerSnapshot,
      })
      .from(schema.invoices)
      .where(
        and(
          eq(schema.invoices.organizationId, organizationId),
          eq(schema.invoices.id, currentId)
        )
      )
      .limit(1);

    if (!row) break;
    maxGrandTotalMu =
      maxGrandTotalMu === null
        ? row.grandTotalMu
        : Math.max(maxGrandTotalMu, row.grandTotalMu);

    const parentPd = row.issuerSnapshot?.progressDraw as
      | (schema.ProgressDrawMeta & { sourceQuoteGrandTotalMu?: unknown })
      | undefined;
    if (
      parentPd &&
      typeof parentPd.sourceQuoteGrandTotalMu === 'number' &&
      Number.isFinite(parentPd.sourceQuoteGrandTotalMu) &&
      parentPd.sourceQuoteGrandTotalMu > 0
    ) {
      maxGrandTotalMu = Math.max(
        maxGrandTotalMu,
        Math.round(parentPd.sourceQuoteGrandTotalMu)
      );
    }

    currentId = parentPd?.sourceQuoteId || row.convertedFromId || null;
  }

  return maxGrandTotalMu;
}

export async function getInvoiceMaterialEditorUserIds(
  executor: DbOrTx,
  organizationId: string,
  invoiceId: string
): Promise<Set<string>> {
  const rows = await executor
    .select({
      action: schema.auditLogs.action,
      actorUserId: schema.auditLogs.actorUserId,
      diffJson: schema.auditLogs.diffJson,
    })
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.organizationId, organizationId),
        eq(schema.auditLogs.entityType, 'invoice'),
        eq(schema.auditLogs.entityId, invoiceId),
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
    )
    .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id));

  const editors = new Set<string>();
  for (const row of rows) {
    if (!isNonMaterialStatusOrPaymentAuditRow(row)) {
      if (row.actorUserId) {
        editors.add(row.actorUserId);
      }
      if (row.diffJson && typeof row.diffJson === 'object' && !Array.isArray(row.diffJson)) {
        const diff = row.diffJson as Record<string, unknown>;
        if (typeof diff.originalAuthorUserId === 'string' && diff.originalAuthorUserId.trim()) {
          editors.add(diff.originalAuthorUserId.trim());
        }
        if (
          typeof diff.sourceQuoteAuthorUserId === 'string' &&
          diff.sourceQuoteAuthorUserId.trim()
        ) {
          editors.add(diff.sourceQuoteAuthorUserId.trim());
        }
      }
    }
  }

  // Also attribute source quote creator for converted / progress-draw invoices (non-Change Order)
  const [invRow] = await executor
    .select({
      convertedFromId: schema.invoices.convertedFromId,
      issuerSnapshot: schema.invoices.issuerSnapshot,
      createdAt: schema.invoices.createdAt,
    })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, organizationId),
        eq(schema.invoices.id, invoiceId)
      )
    )
    .limit(1);
  if (invRow?.convertedFromId && invRow.issuerSnapshot?.isChangeOrder !== true) {
    const [sourceRow, sourceAuditRows] = await Promise.all([
      executor
        .select({ createdByUserId: schema.invoices.createdByUserId })
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, organizationId),
            eq(schema.invoices.id, invRow.convertedFromId)
          )
        )
        .limit(1)
        .then((res) => res[0]),
      executor
        .select({
          action: schema.auditLogs.action,
          actorUserId: schema.auditLogs.actorUserId,
          diffJson: schema.auditLogs.diffJson,
        })
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.organizationId, organizationId),
            eq(schema.auditLogs.entityType, 'invoice'),
            eq(schema.auditLogs.entityId, invRow.convertedFromId),
            lte(schema.auditLogs.createdAt, invRow.createdAt),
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
    if (sourceRow?.createdByUserId) {
      editors.add(sourceRow.createdByUserId);
    }
    for (const row of sourceAuditRows) {
      if (!isNonMaterialStatusOrPaymentAuditRow(row)) {
        if (row.actorUserId) {
          editors.add(row.actorUserId);
        }
        if (row.diffJson && typeof row.diffJson === 'object' && !Array.isArray(row.diffJson)) {
          const diff = row.diffJson as Record<string, unknown>;
          if (typeof diff.originalAuthorUserId === 'string' && diff.originalAuthorUserId.trim()) {
            editors.add(diff.originalAuthorUserId.trim());
          }
          if (
            typeof diff.sourceQuoteAuthorUserId === 'string' &&
            diff.sourceQuoteAuthorUserId.trim()
          ) {
            editors.add(diff.sourceQuoteAuthorUserId.trim());
          }
        }
      }
    }
  }

  return editors;
}

export async function getLatestInvoiceEditorUserId(
  executor: DbOrTx,
  organizationId: string,
  invoiceId: string
): Promise<string | null> {
  const rows = await executor
    .select({
      action: schema.auditLogs.action,
      actorUserId: schema.auditLogs.actorUserId,
      diffJson: schema.auditLogs.diffJson,
    })
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.organizationId, organizationId),
        eq(schema.auditLogs.entityType, 'invoice'),
        eq(schema.auditLogs.entityId, invoiceId),
        inArray(schema.auditLogs.action, [
          'invoice.created',
          'invoice.updated',
          'autopilot.draft_approved',
          'estimate.converted',
          'estimate.progress_draw_created',
        ])
      )
    )
    .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id));

  for (const row of rows) {
    if (!isNonMaterialStatusOrPaymentAuditRow(row)) {
      if (row.actorUserId) {
        return row.actorUserId;
      }
      if (row.diffJson && typeof row.diffJson === 'object' && !Array.isArray(row.diffJson)) {
        const diff = row.diffJson as Record<string, unknown>;
        if (typeof diff.originalAuthorUserId === 'string' && diff.originalAuthorUserId.trim()) {
          return diff.originalAuthorUserId.trim();
        }
      }
      return null;
    }
  }
  return null;
}

export function checkDualApprovalForSend(params: {
  policy: DualApprovalPolicy;
  invoice: ApprovalFingerprintInvoice & {
    createdByUserId?: string | null;
    currencyCode?: string | null;
    status?: string | null;
  };
  defaultCurrencyCode?: string | null;
  lineItems: readonly ApprovalFingerprintLineItem[];
  latestApproval: InvoiceApprovalSummary | null | undefined;
  lastEditorUserId?: string | null;
  materialEditorUserIds?: readonly string[] | ReadonlySet<string>;
  sourceQuoteGrandTotalMu?: number | null;
}): { ok: true } | { ok: false; reason: string } {
  const pd = params.invoice.issuerSnapshot?.progressDraw as
    | (schema.ProgressDrawMeta & { sourceQuoteGrandTotalMu?: unknown })
    | undefined;
  const effectiveSourceQuoteTotalMu =
    params.sourceQuoteGrandTotalMu ??
    (typeof pd?.sourceQuoteGrandTotalMu === 'number' &&
    Number.isFinite(pd.sourceQuoteGrandTotalMu)
      ? pd.sourceQuoteGrandTotalMu
      : null);

  if (
    !requiresDualApproval(
      params.policy,
      params.invoice.grandTotalMu,
      params.invoice.issuerSnapshot?.documentType,
      params.invoice.currencyCode,
      params.defaultCurrencyCode,
      effectiveSourceQuoteTotalMu
    )
  ) {
    return { ok: true };
  }

  if (!isInvoiceApprovalValid(params.latestApproval, params.invoice, params.lineItems)) {
    return {
      ok: false,
      reason:
        'This invoice meets your Dual Approval threshold and needs an up-to-date teammate approval before sending.',
    };
  }

  if (params.policy.requireDifferentApprover) {
    const approverId = params.latestApproval?.approvedByUserId;
    const effectiveLastEditorUserId =
      params.lastEditorUserId !== undefined
        ? params.lastEditorUserId
        : params.latestApproval?.lastEditorUserId;
    const isMaterialEditor = Boolean(
      approverId &&
        ((params.materialEditorUserIds &&
          (Array.isArray(params.materialEditorUserIds)
            ? params.materialEditorUserIds.includes(approverId)
            : (params.materialEditorUserIds as ReadonlySet<string>).has(approverId))) ||
          params.latestApproval?.materialEditorUserIds?.includes(approverId))
    );
    if (
      approverId &&
      ((params.invoice.createdByUserId && approverId === params.invoice.createdByUserId) ||
        (effectiveLastEditorUserId && approverId === effectiveLastEditorUserId) ||
        isMaterialEditor)
    ) {
      return {
        ok: false,
        reason:
          'Dual approval requires a different team member than the person who created or last edited this invoice.',
      };
    }
  }

  return { ok: true };
}
