import { and, asc, eq, gte, inArray, lte, notLike } from 'drizzle-orm';
import {
  serializeClientAnnualSummaryToCsv,
  serializeClientsToCsv,
  serializeCreditNotesToCsv,
  serializeExpensesByCategoryToCsv,
  serializeExpensesToCsv,
  serializeInvoicesCsvByFormat,
  serializePaymentsToCsv,
  serializeQuarterlyTaxToCsv,
  serializeTaxRateBreakdownToCsv,
  serializeTaxSummaryToCsv,
  type CsvExportFormat,
} from '../../../../../lib/csvExport';
import { getEntitlements } from '../../../../../lib/entitlements';
import { policyFor, renderInvoicePdf, renderTaxSummaryPdf } from '../../../../../lib/pdf/render';
import { writeAuditLog } from '../../../../../lib/server/audit';
import { ensureDbReady } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  handleApiError,
} from '../../../../../lib/server/http';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { loadOrgLogoDataUri } from '../../../../../lib/server/logo';
import { safeFileName } from '../../../../../lib/server/renderRequest';
import {
  applyIssuerSnapshot,
  serializeClient,
  serializeInvoice,
  serializeProfile,
} from '../../../../../lib/server/serializers';
import { requireOrgContext } from '../../../../../lib/server/session';
import { getObjectStorage } from '../../../../../lib/server/storage';
import {
  buildWorkspaceTaxSummary,
  MAX_EXPORT_ATTACHMENTS_BYTES,
  MAX_EXPORT_PACK_ENTRIES,
  MAX_EXPORT_PACK_PDFS,
  MAX_EXPORT_SCAN_ROWS,
  partitionExportAssets,
  resolveTaxPeriodFilter,
} from '../../../../../lib/server/taxSummary';
import {
  createStoreZip,
  sanitizeZipEntryName,
  sanitizeZipSegment,
  type ZipEntryInput,
} from '../../../../../lib/server/zipWriter';
import { serializeCreditNote, serializePayment } from '../../../../../lib/server/payments';
import { serializeExpense } from '../../../../../lib/server/expenses';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Hard per-request cap to prevent serverless memory/timeout spikes on large workspaces. */
const EXPORT_QUERY_ID_CHUNK = 500;
const MAX_EXPORT_LINE_ITEMS = 250_000;
const MAX_ZIP_ENTRIES_SAFE_BOUND = 65_000;

function parseOptionalPartParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new ApiError(400, 'validation_error', 'part must be a positive integer.');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ApiError(400, 'validation_error', 'part must be a positive integer.');
  }
  return parsed;
}

async function queryByIdChunks<T>(
  ids: readonly string[],
  fetcher: (chunkIds: string[]) => Promise<T[]>
): Promise<T[]> {
  if (ids.length === 0) return [];
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += EXPORT_QUERY_ID_CHUNK) {
    const chunk = ids.slice(i, i + EXPORT_QUERY_ID_CHUNK);
    const rows = await fetcher(chunk);
    for (const r of rows) out.push(r);
  }
  return out;
}

function parseCsvFormat(raw: string | null): CsvExportFormat {
  const val = (raw || 'standard').trim().toLowerCase();
  if (val === 'standard' || val === 'qbo' || val === 'xero') return val;
  throw new ApiError(400, 'validation_error', 'csvFormat must be standard, qbo, or xero.');
}

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'invoice:read');
    assertPermission(ctx, 'client:read');
    if (ctx.effectivePlan !== 'pro' && ctx.effectivePlan !== 'business') {
      throw new ApiError(
        403,
        'plan_required',
        'Tax prep & accounting export packs require a Pro or Business plan.'
      );
    }

    await enforceRateLimit({
      key: `export-pack:${ctx.organization.id}`,
      limit: 10,
      windowSeconds: 300,
      req,
    });

    const { searchParams } = new URL(req.url);
    const csvFormat = parseCsvFormat(searchParams.get('csvFormat'));
    const includeDrafts = searchParams.get('includeDrafts') === 'true';
    const requestedPart = parseOptionalPartParam(searchParams.get('part'));

    const period = resolveTaxPeriodFilter({
      taxYear: searchParams.get('taxYear'),
      regime: searchParams.get('regime'),
      from: searchParams.get('from'),
      to: searchParams.get('to'),
    });

    const db = await ensureDbReady();
    const conditions = [eq(schema.invoices.organizationId, ctx.organization.id)];
    if (period.startDate) {
      conditions.push(gte(schema.invoices.issueDate, period.startDate));
    }
    if (period.endDate) {
      conditions.push(lte(schema.invoices.issueDate, period.endDate));
    }

    const [rawInvRows, profileRow, clientRows] = await Promise.all([
      db
        .select({
          id: schema.invoices.id,
          organizationId: schema.invoices.organizationId,
          createdByUserId: schema.invoices.createdByUserId,
          businessProfileId: schema.invoices.businessProfileId,
          clientId: schema.invoices.clientId,
          externalLocalId: schema.invoices.externalLocalId,
          invoiceNumber: schema.invoices.invoiceNumber,
          publicToken: schema.invoices.publicToken,
          status: schema.invoices.status,
          issueDate: schema.invoices.issueDate,
          dueDate: schema.invoices.dueDate,
          paymentTerms: schema.invoices.paymentTerms,
          currencyCode: schema.invoices.currencyCode,
          currencySymbol: schema.invoices.currencySymbol,
          templateStyle: schema.invoices.templateStyle,
          invoiceLanguage: schema.invoices.invoiceLanguage,
          clientSnapshot: schema.invoices.clientSnapshot,
          issuerSnapshot: schema.invoices.issuerSnapshot,
          projectTitle: schema.invoices.projectTitle,
          poNumber: schema.invoices.poNumber,
          discountType: schema.invoices.discountType,
          discountValue: schema.invoices.discountValue,
          taxRateBps: schema.invoices.taxRateBps,
          taxRatePpm: schema.invoices.taxRatePpm,
          shippingFeeMu: schema.invoices.shippingFeeMu,
          subtotalMu: schema.invoices.subtotalMu,
          discountTotalMu: schema.invoices.discountTotalMu,
          taxableSubtotalMu: schema.invoices.taxableSubtotalMu,
          taxTotalMu: schema.invoices.taxTotalMu,
          grandTotalMu: schema.invoices.grandTotalMu,
          amountPaidMu: schema.invoices.amountPaidMu,
          balanceDueMu: schema.invoices.balanceDueMu,
          notes: schema.invoices.notes,
          paymentInstructions: schema.invoices.paymentInstructions,
          terms: schema.invoices.terms,
          paymentLink: schema.invoices.paymentLink,
          sentAt: schema.invoices.sentAt,
          cachedPdfStorageKey: schema.invoices.cachedPdfStorageKey,
          pdfContentHash: schema.invoices.pdfContentHash,
          lastViewedAt: schema.invoices.lastViewedAt,
          voidedAt: schema.invoices.voidedAt,
          voidReason: schema.invoices.voidReason,
          depositRequiredMu: schema.invoices.depositRequiredMu,
          estimateApprovedAt: schema.invoices.estimateApprovedAt,
          estimateApprovedBy: schema.invoices.estimateApprovedBy,
          convertedFromId: schema.invoices.convertedFromId,
          reminderEnabled: schema.invoices.reminderEnabled,
          taxMode: schema.invoices.taxMode,
          withholdingRateBps: schema.invoices.withholdingRateBps,
          createdAt: schema.invoices.createdAt,
          updatedAt: schema.invoices.updatedAt,
        })
        .from(schema.invoices)
        .where(and(...conditions))
        .orderBy(
          asc(schema.invoices.issueDate),
          asc(schema.invoices.createdAt),
          asc(schema.invoices.id)
        )
        .limit(MAX_EXPORT_SCAN_ROWS),
      ctx.scoped.getDefaultProfile(),
      (async () => {
        const allClients: Awaited<ReturnType<typeof ctx.scoped.listClients>> = [];
        const pageSize = 1000;
        const maxClients = 10_000;
        for (let offset = 0; offset < maxClients; offset += pageSize) {
          const batch = await ctx.scoped.listClients({ limit: pageSize, offset });
          allClients.push(...batch);
          if (batch.length < pageSize) break;
        }
        return allClients;
      })(),
    ]);

    const excludedInvIds = new Set<string>();
    const filteredRows = rawInvRows.filter((inv) => {
      const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
      if (
        inv.voidedAt ||
        inv.status === 'Cancelled' ||
        docType === 'quote' ||
        docType === 'estimate'
      ) {
        excludedInvIds.add(inv.id);
        return false;
      }
      if (!includeDrafts && inv.status === 'Draft') return false;
      return true;
    });
    // Release excluded/quote/estimate rows immediately before heavy summary/line-item queries.
    rawInvRows.length = 0;
    const invoiceIds = filteredRows.map((i) => i.id);

    const taxSummary = await buildWorkspaceTaxSummary(db, ctx.organization.id, {
      taxYear: searchParams.get('taxYear'),
      regime: searchParams.get('regime'),
      from: searchParams.get('from'),
      to: searchParams.get('to'),
      includeDrafts,
    });

    const payConditions = [
      eq(schema.payments.organizationId, ctx.organization.id),
      eq(schema.payments.direction, 'inbound'),
      eq(schema.payments.status, 'succeeded'),
      notLike(schema.payments.idempotencyKey, 'deposit_carryover:%'),
    ];
    if (period.startDate) {
      payConditions.push(
        gte(schema.payments.paidAt, new Date(`${period.startDate}T00:00:00.000Z`))
      );
    }
    if (period.endDate) {
      payConditions.push(
        lte(schema.payments.paidAt, new Date(`${period.endDate}T23:59:59.999Z`))
      );
    }

    const expConditions = [eq(schema.expenses.organizationId, ctx.organization.id)];
    if (period.startDate) {
      expConditions.push(gte(schema.expenses.expenseDate, period.startDate));
    }
    if (period.endDate) {
      expConditions.push(lte(schema.expenses.expenseDate, period.endDate));
    }

    const [attachmentRows, paymentRows, creditRows, expenseRows] = await Promise.all([
      queryByIdChunks(invoiceIds, (chunkIds) =>
        db
          .select()
          .from(schema.invoiceAttachments)
          .where(
            and(
              eq(schema.invoiceAttachments.organizationId, ctx.organization.id),
              inArray(schema.invoiceAttachments.invoiceId, chunkIds)
            )
          )
          .orderBy(asc(schema.invoiceAttachments.createdAt), asc(schema.invoiceAttachments.id))
      ),
      db
        .select()
        .from(schema.payments)
        .where(and(...payConditions))
        .orderBy(asc(schema.payments.paidAt))
        .limit(MAX_EXPORT_SCAN_ROWS),
      queryByIdChunks(invoiceIds, (chunkIds) =>
        db
          .select()
          .from(schema.creditNotes)
          .where(
            and(
              eq(schema.creditNotes.organizationId, ctx.organization.id),
              inArray(schema.creditNotes.invoiceId, chunkIds)
            )
          )
          .orderBy(asc(schema.creditNotes.createdAt))
      ),
      db
        .select()
        .from(schema.expenses)
        .where(and(...expConditions))
        .orderBy(
          asc(schema.expenses.expenseDate),
          asc(schema.expenses.createdAt),
          asc(schema.expenses.id)
        )
        .limit(MAX_EXPORT_SCAN_ROWS),
    ]);

    const attachmentsByInvId = new Map<string, Array<{ id: string; sizeBytes: number }>>();
    for (const att of attachmentRows) {
      const list = attachmentsByInvId.get(att.invoiceId) ?? [];
      list.push({ id: att.id, sizeBytes: Math.max(0, att.sizeBytes) });
      attachmentsByInvId.set(att.invoiceId, list);
    }

    const partitionParts = partitionExportAssets({
      invoices: filteredRows.map((inv) => ({
        id: inv.id,
        issueDate: inv.issueDate,
        attachments: attachmentsByInvId.get(inv.id) ?? [],
      })),
      receipts: expenseRows
        .filter((exp) => Boolean(exp.receiptStorageKey))
        .map((exp) => ({
          id: exp.id,
          expenseDate: exp.expenseDate,
          sizeBytes: Math.max(0, exp.receiptSizeBytes ?? 0),
        })),
    });

    const totalParts = partitionParts.length;
    if (requestedPart !== null && requestedPart > totalParts) {
      throw new ApiError(
        400,
        'validation_error',
        `part must be between 1 and ${totalParts} for this export period.`
      );
    }
    const activePart = requestedPart !== null ? partitionParts[requestedPart - 1] : null;
    // When ?part= is omitted, scope PDFs, attachments, and receipts cleanly to Part 1.
    const effectivePart = activePart ?? partitionParts[0];
    const partInvoiceIdSet = new Set(effectivePart.invoiceIds);

    const pdfTargetRows = filteredRows
      .filter((row) => partInvoiceIdSet.has(row.id))
      .slice(0, MAX_EXPORT_PACK_PDFS);
    const pdfTargetIds = pdfTargetRows.map((row) => row.id);
    const pdfTargetIdSet = new Set(pdfTargetIds);

    // 1a. Fetch line items for the selected part's PDFs unconditionally first so
    // emitted invoice PDFs always have 100% complete line items and accurate totals.
    const pdfLineRows = await queryByIdChunks(pdfTargetIds, (chunkIds) =>
      db
        .select()
        .from(schema.invoiceLineItems)
        .where(
          and(
            eq(schema.invoiceLineItems.organizationId, ctx.organization.id),
            inArray(schema.invoiceLineItems.invoiceId, chunkIds)
          )
        )
        .orderBy(asc(schema.invoiceLineItems.position))
    );
    const pdfLinesByInvoiceId = new Map<
      string,
      Array<typeof schema.invoiceLineItems.$inferSelect>
    >();
    for (const li of pdfLineRows) {
      const list = pdfLinesByInvoiceId.get(li.invoiceId) ?? [];
      list.push(li);
      pdfLinesByInvoiceId.set(li.invoiceId, list);
    }

    // 1b. Fetch remaining period-wide line items for CSV ledgers under MAX_EXPORT_LINE_ITEMS.
    const csvOnlyInvoiceIds = invoiceIds.filter((id) => !pdfTargetIdSet.has(id));
    let lineItemsTruncated = false;
    let remainingCsvLineBudget = Math.max(0, MAX_EXPORT_LINE_ITEMS - pdfLineRows.length);
    const csvExtraLinesByInv = new Map<
      string,
      Array<typeof schema.invoiceLineItems.$inferSelect>
    >();
    for (let i = 0; i < csvOnlyInvoiceIds.length; i += EXPORT_QUERY_ID_CHUNK) {
      const chunkIds = csvOnlyInvoiceIds.slice(i, i + EXPORT_QUERY_ID_CHUNK);
      if (remainingCsvLineBudget <= 0) {
        const probe = await db
          .select({ id: schema.invoiceLineItems.id })
          .from(schema.invoiceLineItems)
          .where(
            and(
              eq(schema.invoiceLineItems.organizationId, ctx.organization.id),
              inArray(schema.invoiceLineItems.invoiceId, chunkIds)
            )
          )
          .limit(1);
        if (probe.length > 0) {
          lineItemsTruncated = true;
          break;
        }
        continue;
      }
      const rows = await db
        .select()
        .from(schema.invoiceLineItems)
        .where(
          and(
            eq(schema.invoiceLineItems.organizationId, ctx.organization.id),
            inArray(schema.invoiceLineItems.invoiceId, chunkIds)
          )
        )
        .orderBy(
          asc(schema.invoiceLineItems.invoiceId),
          asc(schema.invoiceLineItems.position)
        )
        .limit(remainingCsvLineBudget + 1);
      if (rows.length > remainingCsvLineBudget) {
        lineItemsTruncated = true;
        const boundaryInvoiceId = rows[remainingCsvLineBudget].invoiceId;
        for (let k = 0; k < remainingCsvLineBudget; k += 1) {
          const li = rows[k];
          if (li.invoiceId === boundaryInvoiceId) continue;
          const list = csvExtraLinesByInv.get(li.invoiceId) ?? [];
          list.push(li);
          csvExtraLinesByInv.set(li.invoiceId, list);
        }
        csvExtraLinesByInv.delete(boundaryInvoiceId);
        remainingCsvLineBudget = 0;
        break;
      }
      for (const li of rows) {
        const list = csvExtraLinesByInv.get(li.invoiceId) ?? [];
        list.push(li);
        csvExtraLinesByInv.set(li.invoiceId, list);
      }
      remainingCsvLineBudget -= rows.length;
    }

    if (lineItemsTruncated && (csvFormat === 'qbo' || csvFormat === 'xero')) {
      throw new ApiError(
        413,
        'payload_too_large',
        'Export period contains too many invoice line items for a single accounting CSV. Narrow your date range (for example, Q1–Q4) and try again.'
      );
    }

    const invMetaById = new Map<string, { invoiceNumber: string; clientName: string }>();
    const serializedByInvId = new Map<string, ReturnType<typeof serializeInvoice>>();
    const serializedInvoices = filteredRows.map((row) => {
      invMetaById.set(row.id, {
        invoiceNumber: row.invoiceNumber,
        clientName: row.clientSnapshot?.name || '',
      });
      const lines =
        pdfLinesByInvoiceId.get(row.id) ?? csvExtraLinesByInv.get(row.id) ?? [];
      const serialized = serializeInvoice(row, lines);
      serializedByInvId.set(row.id, serialized);
      return serialized;
    });

    const baseProfile = serializeProfile(profileRow);
    const entitlements = getEntitlements(ctx.effectivePlan);
    const storage = getObjectStorage();

    if (entitlements.logoOnExport && profileRow?.logoStorageKey) {
      baseProfile.logoBase64 = await loadOrgLogoDataUri(profileRow.logoStorageKey);
    }

    const zipEntries: ZipEntryInput[] = [];
    const renderPolicy = policyFor(ctx.effectivePlan);
    const pdfTargets = pdfTargetRows.map((row) => ({
      row,
      inv: serializedByInvId.get(row.id)!,
    }));
    const partTruncated =
      !activePart && (totalParts > 1 || filteredRows.length > MAX_EXPORT_PACK_PDFS);
    const truncated = partTruncated || lineItemsTruncated;

    // 1. Render invoice PDFs (scoped to selected part or Part 1, capped at MAX_EXPORT_PACK_PDFS)
    for (const { row, inv } of pdfTargets) {
      const effectiveProfile = applyIssuerSnapshot(baseProfile, row.issuerSnapshot);
      const pdfBuf = await renderInvoicePdf(inv, effectiveProfile, renderPolicy);
      zipEntries.push({
        name: `invoices/${safeFileName(inv.invoiceNumber)}`,
        data: pdfBuf,
      });
    }

    // 2. Supporting file attachments (scoped to selected part / Part 1, 25 MB & entry cap guardrails)
    const partAttachmentIdSet = new Set(effectivePart.attachmentIds);
    const targetAttachments = attachmentRows.filter((att) => partAttachmentIdSet.has(att.id));
    let assetEntriesIncluded = pdfTargets.length;
    let attachmentBytesIncluded = 0;
    let attachmentsOmitted = 0;
    const omittedAssetReasons: string[] = [];
    for (let i = 0; i < targetAttachments.length; i += 1) {
      if (attachmentBytesIncluded >= MAX_EXPORT_ATTACHMENTS_BYTES) {
        const remaining = targetAttachments.length - i;
        attachmentsOmitted += remaining;
        omittedAssetReasons.push(
          `${remaining} remaining invoice attachment(s) omitted because the 25 MB per-ZIP budget was reached.`
        );
        break;
      }
      if (
        assetEntriesIncluded >= MAX_EXPORT_PACK_ENTRIES ||
        zipEntries.length >= MAX_ZIP_ENTRIES_SAFE_BOUND
      ) {
        const remaining = targetAttachments.length - i;
        attachmentsOmitted += remaining;
        omittedAssetReasons.push(
          `${remaining} remaining invoice attachment(s) omitted because the ${MAX_EXPORT_PACK_ENTRIES} per-ZIP entry cap was reached.`
        );
        break;
      }
      const att = targetAttachments[i];
      if (att.sizeBytes > MAX_EXPORT_ATTACHMENTS_BYTES) {
        attachmentsOmitted += 1;
        omittedAssetReasons.push(
          `Invoice attachment "${att.fileName}" (${(att.sizeBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the 25 MB per-ZIP limit.`
        );
        continue;
      }
      if (attachmentBytesIncluded + att.sizeBytes > MAX_EXPORT_ATTACHMENTS_BYTES) {
        attachmentsOmitted += 1;
        omittedAssetReasons.push(
          `Invoice attachment "${att.fileName}" exceeded the remaining 25 MB per-ZIP budget.`
        );
        continue;
      }
      try {
        const stored = await storage.get(att.storageKey);
        if (!stored) continue;
        if (stored.body.byteLength > MAX_EXPORT_ATTACHMENTS_BYTES) {
          attachmentsOmitted += 1;
          omittedAssetReasons.push(
            `Invoice attachment "${att.fileName}" (${(stored.body.byteLength / (1024 * 1024)).toFixed(1)} MB) exceeds the 25 MB per-ZIP limit.`
          );
          continue;
        }
        if (
          attachmentBytesIncluded + stored.body.byteLength >
          MAX_EXPORT_ATTACHMENTS_BYTES
        ) {
          attachmentsOmitted += 1;
          omittedAssetReasons.push(
            `Invoice attachment "${att.fileName}" exceeded the remaining 25 MB per-ZIP budget.`
          );
          continue;
        }
        attachmentBytesIncluded += stored.body.byteLength;
        assetEntriesIncluded += 1;
        const invNum = sanitizeZipSegment(
          invMetaById.get(att.invoiceId)?.invoiceNumber || att.invoiceId,
          att.invoiceId
        );
        const safeAttName = sanitizeZipSegment(att.fileName, 'attachment.bin');
        zipEntries.push({
          name: `attachments/${invNum}/${safeAttName}`,
          data: stored.body,
        });
      } catch {
        attachmentsOmitted += 1;
        omittedAssetReasons.push(`Invoice attachment "${att.fileName}" could not be read from storage.`);
      }
    }

    // 3. Reports & Accounting CSV Ledgers (+ North America CPA Tax Summary PDF)
    const taxSummaryCsv = serializeTaxSummaryToCsv(
      period,
      Object.values(taxSummary.byCurrency)
    );
    zipEntries.push({
      name: 'reports/tax-summary.csv',
      data: taxSummaryCsv,
    });

    const rawProfile = (searchParams.get('profile') || 'us').trim().toLowerCase();
    const filingProfile = rawProfile === 'ca' ? 'ca' : 'us';

    const clientAnnualRows = Object.values(taxSummary.byCurrency).flatMap((cur) =>
      cur.clientSummaries.map((c) => ({
        currencyCode: cur.currencyCode,
        clientName: c.clientName,
        clientCompany: c.clientCompany,
        clientEmail: c.clientEmail,
        clientTaxId: c.clientTaxId,
        invoiceCount: c.invoiceCount,
        paidCount: c.paidCount,
        billedNet: c.billedNet,
        billedGross: c.billedGross,
        taxCollected: c.taxCollected,
        cashCollected: c.cashCollected,
        meets1099Threshold: c.meets1099Threshold,
      }))
    );
    zipEntries.push({
      name: 'reports/client-annual-summary.csv',
      data: serializeClientAnnualSummaryToCsv(period.label, clientAnnualRows),
    });

    const quarterlyRows = Object.values(taxSummary.byCurrency).flatMap((cur) =>
      cur.quarterlyBreakdown.map((q) => ({
        currencyCode: cur.currencyCode,
        quarter: q.quarter,
        label: q.label,
        startDate: q.startDate,
        endDate: q.endDate,
        invoiceCount: q.invoiceCount,
        billedNet: q.billedNet,
        billedGross: q.billedGross,
        taxCollected: q.taxCollected,
        cashCollected: q.cashCollected,
      }))
    );
    zipEntries.push({
      name: 'reports/quarterly-breakdown.csv',
      data: serializeQuarterlyTaxToCsv(period.label, quarterlyRows),
    });

    const rateRows = Object.values(taxSummary.byCurrency).flatMap((cur) =>
      cur.rateBreakdown.map((r) => ({
        currencyCode: cur.currencyCode,
        label: r.label,
        invoiceCount: r.invoiceCount,
        taxable: r.taxable,
        tax: r.tax,
      }))
    );
    zipEntries.push({
      name: 'reports/tax-rate-breakdown.csv',
      data: serializeTaxRateBreakdownToCsv(period.label, rateRows),
    });

    const taxSummaryPdf = await renderTaxSummaryPdf(taxSummary, filingProfile);
    zipEntries.push({
      name: 'reports/tax-filing-summary.pdf',
      data: taxSummaryPdf,
    });

    const invoicesCsv = serializeInvoicesCsvByFormat(
      serializedInvoices,
      csvFormat,
      baseProfile
    );
    zipEntries.push({
      name: `ledgers/invoices-${csvFormat}.csv`,
      data: invoicesCsv,
    });

    const missingPayInvIds = Array.from(
      new Set(
        paymentRows
          .map((p) => p.invoiceId)
          .filter((id): id is string => Boolean(id))
          .filter((id) => !invMetaById.has(id) && !excludedInvIds.has(id))
      )
    );
    const payInvMetaById = new Map(invMetaById);
    if (missingPayInvIds.length > 0) {
      const extraPayInvs = await queryByIdChunks(missingPayInvIds, (chunkIds) =>
        db
          .select({
            id: schema.invoices.id,
            invoiceNumber: schema.invoices.invoiceNumber,
            status: schema.invoices.status,
            voidedAt: schema.invoices.voidedAt,
            issuerSnapshot: schema.invoices.issuerSnapshot,
            clientSnapshot: schema.invoices.clientSnapshot,
          })
          .from(schema.invoices)
          .where(
            and(
              eq(schema.invoices.organizationId, ctx.organization.id),
              inArray(schema.invoices.id, chunkIds)
            )
          )
      );
      for (const inv of extraPayInvs) {
        const docType = inv.issuerSnapshot?.documentType ?? 'invoice';
        if (
          inv.voidedAt ||
          inv.status === 'Cancelled' ||
          docType === 'quote' ||
          docType === 'estimate'
        ) {
          excludedInvIds.add(inv.id);
          continue;
        }
        payInvMetaById.set(inv.id, {
          invoiceNumber: inv.invoiceNumber,
          clientName: inv.clientSnapshot?.name || '',
        });
      }
    }

    const eligiblePaymentRows = paymentRows.filter(
      (p) => !p.invoiceId || !excludedInvIds.has(p.invoiceId)
    );

    const paymentsCsv = serializePaymentsToCsv(
      eligiblePaymentRows.map((p) => {
        const sp = serializePayment(p);
        const meta = p.invoiceId ? payInvMetaById.get(p.invoiceId) : undefined;
        return {
          ...sp,
          invoiceNumber: meta?.invoiceNumber || '',
          clientName: meta?.clientName || '',
        };
      })
    );
    zipEntries.push({
      name: 'ledgers/payments.csv',
      data: paymentsCsv,
    });

    const clientNameById = new Map(clientRows.map((c) => [c.id, c.name]));
    const creditsCsv = serializeCreditNotesToCsv(
      creditRows.map((cn) => {
        const sc = serializeCreditNote(cn);
        const invMeta = cn.invoiceId ? invMetaById.get(cn.invoiceId) : undefined;
        return {
          ...sc,
          invoiceNumber: invMeta?.invoiceNumber || '',
          clientName: invMeta?.clientName || (cn.clientId ? clientNameById.get(cn.clientId) || '' : ''),
        };
      })
    );
    zipEntries.push({
      name: 'ledgers/credit-notes.csv',
      data: creditsCsv,
    });

    const clientsCsv = serializeClientsToCsv(clientRows.map(serializeClient));
    zipEntries.push({
      name: 'ledgers/clients.csv',
      data: clientsCsv,
    });

    // 4. Optional Simple Expense & Receipt Log (bundled when expenses exist in period)
    if (expenseRows.length > 0) {
      const missingExpInvIds = Array.from(
        new Set(
          expenseRows
            .map((exp) => exp.rebilledInvoiceId)
            .filter((id): id is string => Boolean(id))
            .filter((id) => !invMetaById.has(id))
        )
      );
      const expInvNumberById = new Map<string, string>();
      for (const [id, meta] of invMetaById) {
        expInvNumberById.set(id, meta.invoiceNumber);
      }
      if (missingExpInvIds.length > 0) {
        const extraExpInvs = await queryByIdChunks(missingExpInvIds, (chunkIds) =>
          db
            .select({
              id: schema.invoices.id,
              invoiceNumber: schema.invoices.invoiceNumber,
            })
            .from(schema.invoices)
            .where(
              and(
                eq(schema.invoices.organizationId, ctx.organization.id),
                inArray(schema.invoices.id, chunkIds)
              )
            )
        );
        for (const inv of extraExpInvs) {
          expInvNumberById.set(inv.id, inv.invoiceNumber);
        }
      }

      const serializedExpenses = expenseRows.map((exp) =>
        serializeExpense(
          exp,
          exp.clientId ? clientNameById.get(exp.clientId) ?? null : null,
          exp.rebilledInvoiceId ? expInvNumberById.get(exp.rebilledInvoiceId) ?? null : null
        )
      );
      zipEntries.push({
        name: 'expenses.csv',
        data: serializeExpensesToCsv(serializedExpenses),
      });
      zipEntries.push({
        name: 'expenses-by-category.csv',
        data: serializeExpensesByCategoryToCsv(serializedExpenses),
      });
      const partReceiptIdSet = new Set(effectivePart.receiptIds);
      const targetReceiptExpenses = expenseRows.filter((exp) => partReceiptIdSet.has(exp.id));

      for (let i = 0; i < targetReceiptExpenses.length; i += 1) {
        const exp = targetReceiptExpenses[i];
        if (!exp.receiptStorageKey) continue;
        if (attachmentBytesIncluded >= MAX_EXPORT_ATTACHMENTS_BYTES) {
          const remaining = targetReceiptExpenses
            .slice(i)
            .filter((r) => Boolean(r.receiptStorageKey)).length;
          if (remaining > 0) {
            attachmentsOmitted += remaining;
            omittedAssetReasons.push(
              `${remaining} remaining expense receipt(s) omitted because the 25 MB per-ZIP budget was reached.`
            );
          }
          break;
        }
        if (
          assetEntriesIncluded >= MAX_EXPORT_PACK_ENTRIES ||
          zipEntries.length >= MAX_ZIP_ENTRIES_SAFE_BOUND
        ) {
          const remaining = targetReceiptExpenses
            .slice(i)
            .filter((r) => Boolean(r.receiptStorageKey)).length;
          if (remaining > 0) {
            attachmentsOmitted += remaining;
            omittedAssetReasons.push(
              `${remaining} remaining expense receipt(s) omitted because the ${MAX_EXPORT_PACK_ENTRIES} per-ZIP entry cap was reached.`
            );
          }
          break;
        }
        const sizeHint = Math.max(0, exp.receiptSizeBytes ?? 0);
        const recLabel = exp.receiptFileName || `${exp.expenseDate}-${exp.vendor}`;
        if (sizeHint > MAX_EXPORT_ATTACHMENTS_BYTES) {
          attachmentsOmitted += 1;
          omittedAssetReasons.push(
            `Expense receipt "${recLabel}" (${(sizeHint / (1024 * 1024)).toFixed(1)} MB) exceeds the 25 MB per-ZIP limit.`
          );
          continue;
        }
        if (attachmentBytesIncluded + sizeHint > MAX_EXPORT_ATTACHMENTS_BYTES) {
          attachmentsOmitted += 1;
          omittedAssetReasons.push(
            `Expense receipt "${recLabel}" exceeded the remaining 25 MB per-ZIP budget.`
          );
          continue;
        }
        try {
          const stored = await storage.get(exp.receiptStorageKey);
          if (!stored) continue;
          if (stored.body.byteLength > MAX_EXPORT_ATTACHMENTS_BYTES) {
            attachmentsOmitted += 1;
            omittedAssetReasons.push(
              `Expense receipt "${recLabel}" (${(stored.body.byteLength / (1024 * 1024)).toFixed(1)} MB) exceeds the 25 MB per-ZIP limit.`
            );
            continue;
          }
          if (attachmentBytesIncluded + stored.body.byteLength > MAX_EXPORT_ATTACHMENTS_BYTES) {
            attachmentsOmitted += 1;
            omittedAssetReasons.push(
              `Expense receipt "${recLabel}" exceeded the remaining 25 MB per-ZIP budget.`
            );
            continue;
          }
          attachmentBytesIncluded += stored.body.byteLength;
          assetEntriesIncluded += 1;
          const ext =
            exp.receiptContentType === 'image/png'
              ? 'png'
              : exp.receiptContentType === 'image/jpeg'
                ? 'jpg'
                : exp.receiptContentType === 'image/webp'
                  ? 'webp'
                  : 'pdf';
          const safeVendor = sanitizeZipSegment(
            exp.vendor.trim().replace(/\s+/g, '-').slice(0, 32),
            'vendor'
          );
          const safeEntry = sanitizeZipEntryName(`${exp.expenseDate}-${safeVendor}-${exp.id.slice(0, 8)}.${ext}`);
          zipEntries.push({
            name: `receipts/${safeEntry}`,
            data: stored.body,
          });
        } catch {
          attachmentsOmitted += 1;
          omittedAssetReasons.push(`Expense receipt "${recLabel}" could not be read from storage.`);
        }
      }
    }

    if (activePart !== null || truncated || attachmentsOmitted > 0) {
      const noticeLines = [
        'EgretBill Tax-Period & Offboarding Export Summary',
        `Period: ${period.label} (${period.startDate || 'All Time'} to ${period.endDate || 'Present'})`,
        ...(activePart
          ? [
              `Export Part: Part ${activePart.part} of ${totalParts}`,
              `Part Invoice PDFs: ${pdfTargets.length}`,
              `Part Attachments: ${activePart.attachmentCount}`,
              `Part Expense Receipts: ${activePart.receiptCount}`,
            ]
          : []),
        `Invoices in CSV ledgers: ${filteredRows.length}`,
        `Invoice PDFs bundled: ${pdfTargets.length}`,
      ];
      if (partTruncated) {
        noticeLines.push(
          `Note: Unpartitioned export bundles Part 1 only (capped at ${MAX_EXPORT_PACK_PDFS} PDFs, 25 MB attachments/receipts, and ${MAX_EXPORT_PACK_ENTRIES} asset entries per ZIP) to prevent timeouts. Use ?part=1..${totalParts} or narrow the date range (from/to) to export remaining parts.`
        );
      }
      if (lineItemsTruncated) {
        noticeLines.push(
          `Note: Period-wide invoice CSV ledger line items exceeded the ${MAX_EXPORT_LINE_ITEMS.toLocaleString('en-US')} row limit and were truncated. Emitted invoice PDFs in this ZIP remain complete; narrow the date range (e.g., quarterly Q1-Q4 filter with from/to) for complete CSV line-item ledgers.`
        );
      }
      if (attachmentsOmitted > 0) {
        noticeLines.push(
          `Note: ${attachmentsOmitted} supporting attachment(s) exceeded the 25 MB per-ZIP cap or could not be read and were omitted:`
        );
        for (const reason of omittedAssetReasons) {
          noticeLines.push(`- ${reason}`);
        }
      }
      zipEntries.push({
        name: 'README_EXPORT_SUMMARY.txt',
        data: noticeLines.join('\r\n'),
      });
    }

    const zipBuffer = createStoreZip(zipEntries);

    await writeAuditLog({
      organizationId: ctx.organization.id,
      actorUserId: ctx.user.id,
      actorType: 'user',
      actorRole: ctx.role,
      action: 'export.pack_downloaded',
      entityType: 'organization',
      entityId: ctx.organization.id,
      diff: {
        period: period.label,
        startDate: period.startDate,
        endDate: period.endDate,
        csvFormat,
        invoiceCount: filteredRows.length,
        pdfCount: pdfTargets.length,
        truncated,
        ...(activePart ? { part: activePart.part, totalParts } : {}),
      },
      req,
    });

    const safePeriodSlug = (period.label || 'all')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();
    const partSlug = activePart ? `-part-${activePart.part}` : '';

    return new Response(new Uint8Array(zipBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="egretbill-export-pack-${safePeriodSlug || 'workspace'}${partSlug}.zip"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Export-Invoice-Count': String(filteredRows.length),
        'X-Export-Pdf-Count': String(pdfTargets.length),
        'X-Export-Truncated': truncated ? 'true' : 'false',
        'X-Export-Total-Parts': String(totalParts),
        ...(activePart ? { 'X-Export-Part': String(activePart.part) } : {}),
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
