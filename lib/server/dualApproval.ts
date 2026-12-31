import { fromMinorUnits, toMinorUnits } from './money';
import {
  isInvoiceApprovalValid,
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

export function checkDualApprovalForSend(params: {
  policy: DualApprovalPolicy;
  invoice: ApprovalFingerprintInvoice & {
    createdByUserId?: string | null;
    currencyCode?: string | null;
  };
  defaultCurrencyCode?: string | null;
  lineItems: readonly ApprovalFingerprintLineItem[];
  latestApproval: InvoiceApprovalSummary | null | undefined;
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

  if (
    params.policy.requireDifferentApprover &&
    params.invoice.createdByUserId &&
    params.latestApproval?.approvedByUserId === params.invoice.createdByUserId
  ) {
    return {
      ok: false,
      reason:
        'Dual approval requires a different team member than the person who created this invoice.',
    };
  }

  return { ok: true };
}
