import { calculateInvoiceTotals } from '../calculations';
import type { LineItem } from '../types';
import type { IssuerSnapshot, ProgressDrawMeta } from './db/schema';
import {
  fromMinorUnits,
  resolveEffectiveTaxRatePercent,
  toMinorUnits,
  bpsToPercent,
} from './money';
import { scaleRoundedMu } from './payments';

export interface ProgressDrawSourceQuote {
  id: string;
  invoiceNumber: string;
  projectTitle: string;
  currencyCode: string;
  currencySymbol: string;
  subtotalMu: number;
  discountTotalMu: number;
  taxableSubtotalMu: number;
  taxTotalMu: number;
  shippingFeeMu: number;
  grandTotalMu: number;
  taxRateBps: number;
  taxRatePpm?: number | null;
  taxMode?: 'exclusive' | 'inclusive' | string | null;
  withholdingRateBps?: number | null;
  issuerSnapshot: IssuerSnapshot | null;
}

export interface ProgressDrawLinkedInvoice {
  id: string;
  invoiceNumber: string;
  status: string;
  issueDate: string;
  voidedAt: Date | null;
  subtotalMu: number;
  discountTotalMu: number;
  taxableSubtotalMu: number;
  shippingFeeMu: number;
  grandTotalMu: number;
  issuerSnapshot: IssuerSnapshot | null;
}

export interface ProgressDrawItemSummary {
  invoiceId: string;
  invoiceNumber: string;
  status: string;
  issueDate: string;
  drawIndex: number;
  percentBps: number;
  label?: string;
  grandTotalMu: number;
}

export interface ProgressDrawSummary {
  sourceQuoteId: string;
  sourceQuoteNumber: string;
  projectTitle: string;
  currencyCode: string;
  currencySymbol: string;
  quoteTotalMu: number;
  billedTotalMu: number;
  remainingTotalMu: number;
  billedPercentBps: number;
  remainingPercentBps: number;
  fullyConverted: boolean;
  draws: ProgressDrawItemSummary[];
}

export function computeProgressDrawSummary(
  sourceQuote: ProgressDrawSourceQuote,
  linkedInvoices: readonly ProgressDrawLinkedInvoice[]
): ProgressDrawSummary {
  const active = linkedInvoices.filter(
    (inv) =>
      !inv.voidedAt &&
      inv.status !== 'Cancelled' &&
      inv.issuerSnapshot?.isChangeOrder !== true
  );
  const fullyConverted = active.some((inv) => !inv.issuerSnapshot?.progressDraw);

  const draws: ProgressDrawItemSummary[] = active
    .filter((inv): inv is ProgressDrawLinkedInvoice & { issuerSnapshot: IssuerSnapshot & { progressDraw: ProgressDrawMeta } } =>
      Boolean(inv.issuerSnapshot?.progressDraw)
    )
    .map((inv) => ({
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      status: inv.status,
      issueDate: inv.issueDate,
      drawIndex: inv.issuerSnapshot.progressDraw.drawIndex,
      percentBps: inv.issuerSnapshot.progressDraw.percentBps,
      ...(inv.issuerSnapshot.progressDraw.label
        ? { label: inv.issuerSnapshot.progressDraw.label }
        : {}),
      grandTotalMu: inv.grandTotalMu,
    }))
    .sort((a, b) => a.drawIndex - b.drawIndex || a.issueDate.localeCompare(b.issueDate));

  const billedPercentBps = draws.reduce((sum, d) => sum + Math.max(0, d.percentBps), 0);
  const billedTotalMu = draws.reduce((sum, d) => sum + Math.max(0, d.grandTotalMu), 0);
  const remainingPercentBps = fullyConverted ? 0 : Math.max(0, 10_000 - billedPercentBps);
  const remainingTotalMu =
    fullyConverted || remainingPercentBps === 0
      ? 0
      : Math.max(0, sourceQuote.grandTotalMu - billedTotalMu);

  return {
    sourceQuoteId: sourceQuote.id,
    sourceQuoteNumber: sourceQuote.invoiceNumber,
    projectTitle: sourceQuote.projectTitle,
    currencyCode: sourceQuote.currencyCode.trim() || 'USD',
    currencySymbol: sourceQuote.currencySymbol || '$',
    quoteTotalMu: sourceQuote.grandTotalMu,
    billedTotalMu,
    remainingTotalMu,
    billedPercentBps,
    remainingPercentBps,
    fullyConverted,
    draws,
  };
}

function formatPercentLabel(percentBps: number): string {
  return (percentBps / 100)
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1');
}

export interface PriorDrawAmounts {
  percentBps: number;
  subtotalMu: number;
  discountTotalMu: number;
  taxableSubtotalMu: number;
  taxTotalMu?: number;
  shippingFeeMu: number;
  grandTotalMu?: number;
}

export interface ComputedProgressDraw {
  lineItems: LineItem[];
  shippingFeeMu: number;
  subtotalMu: number;
  taxableSubtotalMu: number;
  taxTotalMu: number;
  grandTotalMu: number;
}

export function computeProgressDrawLineItems(params: {
  sourceQuote: ProgressDrawSourceQuote;
  priorDraws: readonly PriorDrawAmounts[];
  requestedPercentBps: number;
  drawIndex: number;
  label?: string;
}): ComputedProgressDraw {
  const { sourceQuote, priorDraws, requestedPercentBps, drawIndex, label } = params;
  const billedPercentBps = priorDraws.reduce((s, d) => s + Math.max(0, d.percentBps), 0);
  const remainingPercentBps = Math.max(0, 10_000 - billedPercentBps);

  if (
    !Number.isSafeInteger(requestedPercentBps) ||
    requestedPercentBps < 1 ||
    requestedPercentBps > remainingPercentBps
  ) {
    throw new RangeError(
      `Requested draw (${formatPercentLabel(requestedPercentBps)}%) exceeds remaining balance (${formatPercentLabel(remainingPercentBps)}%).`
    );
  }

  const currencyCode = sourceQuote.currencyCode.trim() || 'USD';
  const isInclusive = sourceQuote.taxMode === 'inclusive';
  const effectiveTaxRatePpm =
    typeof sourceQuote.taxRatePpm === 'number' &&
    Number.isSafeInteger(sourceQuote.taxRatePpm) &&
    sourceQuote.taxRatePpm >= 0
      ? sourceQuote.taxRatePpm
      : sourceQuote.taxRateBps * 100;
  const effectiveTaxRate = resolveEffectiveTaxRatePercent(
    sourceQuote.taxRateBps,
    sourceQuote.taxRatePpm
  );
  const snap = sourceQuote.issuerSnapshot;
  const isTaxExempt =
    snap?.reverseCharge === true || snap?.smallBusinessExempt === true;
  const secondaryRate = isTaxExempt ? 0 : Math.max(0, snap?.secondaryTaxRate ?? 0);
  const primaryRate = isTaxExempt ? 0 : effectiveTaxRate;
  const totalInclusiveRatePct = primaryRate + secondaryRate;
  const totalInclusiveRatePpm = Math.max(
    0,
    (isTaxExempt ? 0 : effectiveTaxRatePpm) + Math.round(secondaryRate * 10_000)
  );

  const sourceNetSubtotalMu = Math.max(0, sourceQuote.subtotalMu - sourceQuote.discountTotalMu);
  let rawSourceTaxableGrossMu = Math.max(0, sourceQuote.taxableSubtotalMu);
  if (isInclusive && rawSourceTaxableGrossMu > 0) {
    if (secondaryRate > 0) {
      const combinedTaxMu = scaleRoundedMu(
        sourceQuote.taxableSubtotalMu,
        totalInclusiveRatePpm,
        1_000_000
      );
      rawSourceTaxableGrossMu = sourceQuote.taxableSubtotalMu + combinedTaxMu;
      // Eliminate 1-mu rounding mismatch when 100% of net subtotal reconstructs the exact taxable net
      if (sourceNetSubtotalMu - rawSourceTaxableGrossMu === 1) {
        const netIfAllTaxable =
          sourceNetSubtotalMu -
          Math.round(sourceNetSubtotalMu - sourceNetSubtotalMu / (1 + totalInclusiveRatePct / 100));
        if (netIfAllTaxable === sourceQuote.taxableSubtotalMu) {
          rawSourceTaxableGrossMu = sourceNetSubtotalMu;
        }
      }
    } else {
      rawSourceTaxableGrossMu = sourceQuote.taxableSubtotalMu + Math.max(0, sourceQuote.taxTotalMu);
    }
  }
  const sourceTaxableMu = Math.min(sourceNetSubtotalMu, rawSourceTaxableGrossMu);
  const sourceNonTaxableMu = Math.max(0, sourceNetSubtotalMu - sourceTaxableMu);
  const sourceShippingMu = Math.max(0, sourceQuote.shippingFeeMu);

  const getPriorTaxableGrossMu = (d: PriorDrawAmounts) => {
    const net = Math.max(0, d.subtotalMu - d.discountTotalMu);
    let taxableGross = Math.max(0, d.taxableSubtotalMu);
    if (isInclusive && taxableGross > 0) {
      if (secondaryRate > 0) {
        taxableGross += scaleRoundedMu(taxableGross, totalInclusiveRatePpm, 1_000_000);
        if (net - taxableGross === 1) {
          const netIfAllTaxable =
            net - Math.round(net - net / (1 + totalInclusiveRatePct / 100));
          if (netIfAllTaxable === d.taxableSubtotalMu) {
            taxableGross = net;
          }
        }
      } else if (typeof d.taxTotalMu === 'number' && Number.isFinite(d.taxTotalMu)) {
        taxableGross += Math.max(0, d.taxTotalMu);
      } else if (totalInclusiveRatePct > 0) {
        taxableGross = scaleRoundedMu(
          taxableGross,
          1_000_000 + totalInclusiveRatePpm,
          1_000_000
        );
      }
    }
    return Math.min(net, taxableGross);
  };
  const priorTaxableMu = priorDraws.reduce((s, d) => s + getPriorTaxableGrossMu(d), 0);
  const priorNonTaxableMu = priorDraws.reduce((s, d) => {
    const net = Math.max(0, d.subtotalMu - d.discountTotalMu);
    const tax = getPriorTaxableGrossMu(d);
    return s + Math.max(0, net - tax);
  }, 0);
  const priorShippingMu = priorDraws.reduce((s, d) => s + Math.max(0, d.shippingFeeMu), 0);

  const remainingTaxableMu = Math.max(0, sourceTaxableMu - priorTaxableMu);
  const remainingNonTaxableMu = Math.max(0, sourceNonTaxableMu - priorNonTaxableMu);
  const remainingShippingMu = Math.max(0, sourceShippingMu - priorShippingMu);

  const isFinalDraw = requestedPercentBps === remainingPercentBps;
  let drawTaxableMu: number;
  let drawNonTaxableMu: number;
  let drawShippingMu: number;

  if (isFinalDraw) {
    drawTaxableMu = remainingTaxableMu;
    drawNonTaxableMu = remainingNonTaxableMu;
    drawShippingMu = remainingShippingMu;
  } else {
    drawTaxableMu = Math.min(
      remainingTaxableMu,
      scaleRoundedMu(sourceTaxableMu, requestedPercentBps, 10_000)
    );
    drawNonTaxableMu = Math.min(
      remainingNonTaxableMu,
      scaleRoundedMu(sourceNonTaxableMu, requestedPercentBps, 10_000)
    );
    drawShippingMu = Math.min(
      remainingShippingMu,
      scaleRoundedMu(sourceShippingMu, requestedPercentBps, 10_000)
    );
  }

  const pctStr = formatPercentLabel(requestedPercentBps);
  const suffix = label?.trim() ? ` — ${label.trim()}` : '';
  const baseDesc = `Progress Draw #${drawIndex} (${pctStr}% of ${sourceQuote.invoiceNumber})${suffix}`;

  const buildComputed = (taxableMu: number, nonTaxableMu: number, shippingMu: number): ComputedProgressDraw => {
    const lineItems: LineItem[] = [];
    if (taxableMu > 0) {
      lineItems.push({
        id: `draw_${drawIndex}_tax`,
        description: nonTaxableMu > 0 ? `${baseDesc} (Taxable)` : baseDesc,
        quantity: 1,
        unitType: 'flat',
        unitPrice: fromMinorUnits(taxableMu, currencyCode),
        discount: 0,
        taxable: true,
      });
    }
    if (nonTaxableMu > 0) {
      lineItems.push({
        id: `draw_${drawIndex}_nontax`,
        description: taxableMu > 0 ? `${baseDesc} (Non-taxable)` : baseDesc,
        quantity: 1,
        unitType: 'flat',
        unitPrice: fromMinorUnits(nonTaxableMu, currencyCode),
        discount: 0,
        taxable: false,
      });
    }
    if (lineItems.length === 0) {
      lineItems.push({
        id: `draw_${drawIndex}_flat`,
        description: baseDesc,
        quantity: 1,
        unitType: 'flat',
        unitPrice: 0,
        discount: 0,
        taxable: false,
      });
    }

    const totals = calculateInvoiceTotals(
      lineItems,
      'flat',
      0,
      effectiveTaxRate,
      fromMinorUnits(shippingMu, currencyCode),
      0,
      'Draft',
      currencyCode,
      {
        reverseCharge: snap?.reverseCharge,
        smallBusinessExempt: snap?.smallBusinessExempt,
        secondaryTaxRate: snap?.secondaryTaxRate,
        taxInclusive: isInclusive,
        withholdingTaxRate: bpsToPercent(sourceQuote.withholdingRateBps ?? 0),
        ratePpm: effectiveTaxRatePpm,
      }
    );

    return {
      lineItems,
      shippingFeeMu: shippingMu,
      subtotalMu: toMinorUnits(totals.subtotal, currencyCode),
      taxableSubtotalMu: toMinorUnits(totals.taxableSubtotal, currencyCode),
      taxTotalMu: toMinorUnits(totals.taxTotal, currencyCode),
      grandTotalMu: toMinorUnits(totals.grandTotal, currencyCode),
    };
  };

  let computed = buildComputed(drawTaxableMu, drawNonTaxableMu, drawShippingMu);

  const hasPriorGrandTotals = priorDraws.some((d) => typeof d.grandTotalMu === 'number');
  if (hasPriorGrandTotals && sourceQuote.grandTotalMu > 0) {
    const priorBilledTotalMu = priorDraws.reduce(
      (s, d) => s + Math.max(0, d.grandTotalMu ?? 0),
      0
    );
    const remainingTotalMu = Math.max(0, sourceQuote.grandTotalMu - priorBilledTotalMu);
    if (computed.grandTotalMu > remainingTotalMu) {
      let excessMu = computed.grandTotalMu - remainingTotalMu;
      if (drawNonTaxableMu > 0) {
        const cut = Math.min(drawNonTaxableMu, excessMu);
        drawNonTaxableMu -= cut;
        computed = buildComputed(drawTaxableMu, drawNonTaxableMu, drawShippingMu);
        excessMu = Math.max(0, computed.grandTotalMu - remainingTotalMu);
      }
      if (excessMu > 0 && drawShippingMu > 0) {
        const cut = Math.min(drawShippingMu, excessMu);
        drawShippingMu -= cut;
        computed = buildComputed(drawTaxableMu, drawNonTaxableMu, drawShippingMu);
        excessMu = Math.max(0, computed.grandTotalMu - remainingTotalMu);
      }
      if (excessMu > 0 && drawTaxableMu > 0) {
        let lo = 0;
        let hi = drawTaxableMu;
        let bestComputed = buildComputed(0, drawNonTaxableMu, drawShippingMu);
        if (bestComputed.grandTotalMu <= remainingTotalMu) {
          let bestTaxableMu = 0;
          while (lo <= hi) {
            const mid = Number((BigInt(lo) + BigInt(hi)) / 2n);
            const candidate = buildComputed(mid, drawNonTaxableMu, drawShippingMu);
            if (candidate.grandTotalMu <= remainingTotalMu) {
              bestTaxableMu = mid;
              bestComputed = candidate;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          drawTaxableMu = bestTaxableMu;
        }
        computed = bestComputed;
      }
    }
  }

  return computed;
}
