import { and, desc, eq, inArray } from 'drizzle-orm';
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
  defaultCurrencyCode?: string | null
): boolean {
  if (
    policy.enabled !== true ||
    grandTotalMu <= 0 ||
    policy.thresholdMu < 0 ||
    (documentType ?? 'invoice') !== 'invoice'
  ) {
    return false;
  }
  const thresholdCur = (policy.currencyCode || defaultCurrencyCode || 'USD')
    .trim()
    .toUpperCase();
  if (invoiceCurrencyCode) {
    const invCur = invoiceCurrencyCode.trim().toUpperCase();
    if (invCur !== thresholdCur) {
      return false;
    }
  }
  const normalizedThresholdMu = toMinorUnits(
    fromMinorUnits(policy.thresholdMu, thresholdCur),
    thresholdCur
  );
  return grandTotalMu >= normalizedThresholdMu;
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
        inArray(schema.auditLogs.action, ['invoice.created', 'invoice.updated'])
      )
    )
    .orderBy(desc(schema.auditLogs.createdAt), desc(schema.auditLogs.id));

  for (const row of rows) {
    if (!isNonMaterialStatusOrPaymentAuditRow(row)) {
      return row.actorUserId ?? null;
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
}): { ok: true } | { ok: false; reason: string } {
  if (
    !requiresDualApproval(
      params.policy,
      params.invoice.grandTotalMu,
      params.invoice.issuerSnapshot?.documentType,
      params.invoice.currencyCode,
      params.defaultCurrencyCode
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
    if (
      approverId &&
      ((params.invoice.createdByUserId && approverId === params.invoice.createdByUserId) ||
        (effectiveLastEditorUserId && approverId === effectiveLastEditorUserId))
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
