import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as DRAFT_APPROVE_POST } from '../../app/api/v1/autopilot/drafts/[id]/approve/route';
import { GET as PACK_GET } from '../../app/api/v1/exports/pack/route';
import { POST as CHANGE_ORDER_POST } from '../../app/api/v1/invoices/[id]/change-order/route';
import {
  GET as PROGRESS_DRAW_GET,
  POST as PROGRESS_DRAW_POST,
} from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { evaluateXRechnungChecklist } from '../../components/XRechnungChecklistModal';
import { createBlankInvoice } from '../invoiceDefaults';
import { buildBookkeeperOverview } from '../server/bookkeeperOverview';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { computeDeductibleAmountMu } from '../server/expenses';
import { computeProgressDrawSummary } from '../server/progressDraws';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { LocalDevObjectStorage, setObjectStorageForTests } from '../server/storage';
import {
  MAX_EXPORT_ATTACHMENTS_BYTES,
  MAX_EXPORT_PACK_PDFS,
  buildQuarterRanges,
  buildWorkspaceTaxSummary,
  partitionExportAssets,
} from '../server/taxSummary';
import { parseStoreZipEntries } from '../server/zipWriter';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { BusinessProfile, Invoice } from '../types';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function mockOrgSession(
  handle: TestDbHandle,
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  plan: 'free' | 'pro' | 'business' = 'pro'
) {
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
    user: ws.user,
    organization: { ...ws.organization, plan },
    role: 'owner',
    effectivePlan: plan,
    scoped: withOrgScope(ws.organization.id, handle.db),
  } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);
}

function sampleInvoice(over: Partial<Invoice> = {}): Invoice {
  const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-2027-01', {
    withSampleItem: true,
    now: new Date(2027, 0, 15),
  });
  return {
    ...base,
    id: '550e8400-e29b-41d4-a716-446655440099',
    clientName: 'Berlin Tech GmbH',
    clientEmail: 'ap@berlintech.de',
    clientAddress: 'Friedrichstraße 10\n10117 Berlin\nGermany',
    poNumber: '04011000-12345-67',
    serviceDate: '2027-01-15',
    paymentInstructions: 'SEPA IBAN DE89 3704 0044 0532 0130 00 BIC COBADEFFXXX',
    currencyCode: 'EUR',
    currencySymbol: '€',
    status: 'Sent',
    ...over,
  };
}

function sampleProfile(over: Partial<BusinessProfile> = {}): BusinessProfile {
  return {
    ...DEFAULT_BUSINESS_PROFILE,
    name: 'Muster Engineering GmbH',
    ownerName: 'Lena Weber',
    email: 'billing@muster-eng.de',
    address: 'Torstraße 42\n10119 Berlin\nGermany',
    taxId: 'DE123456789',
    defaultCurrency: 'EUR',
    defaultCurrencySymbol: '€',
    ...over,
  };
}

function assertDisjointPartitionUnion(
  parts: ReturnType<typeof partitionExportAssets>,
  expectedInvoiceIds: string[],
  expectedAttachmentIds: string[],
  expectedReceiptIds: string[]
) {
  const seenInv = new Set<string>();
  const seenAtt = new Set<string>();
  const seenRec = new Set<string>();

  for (const part of parts) {
    for (const id of part.invoiceIds) {
      expect(seenInv.has(id)).toBe(false);
      seenInv.add(id);
    }
    for (const id of part.attachmentIds) {
      expect(seenAtt.has(id)).toBe(false);
      seenAtt.add(id);
    }
    for (const id of part.receiptIds) {
      expect(seenRec.has(id)).toBe(false);
      seenRec.add(id);
    }
  }

  expect(seenInv.size).toBe(expectedInvoiceIds.length);
  expect(seenAtt.size).toBe(expectedAttachmentIds.length);
  expect(seenRec.size).toBe(expectedReceiptIds.length);
  for (const id of expectedInvoiceIds) expect(seenInv.has(id)).toBe(true);
  for (const id of expectedAttachmentIds) expect(seenAtt.has(id)).toBe(true);
  for (const id of expectedReceiptIds) expect(seenRec.has(id)).toBe(true);
}

describe('Gate 2 Challenger Probes (Shard 2: Boundaries, Partitioning, Tax Math, XRechnung & Change Orders)', () => {
  let handle: TestDbHandle;
  let storageDir: string;

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    handle = await createTestDb();
    storageDir = await mkdtemp(path.join(os.tmpdir(), 'eb-challenger-s2-'));
    setObjectStorageForTests(new LocalDevObjectStorage(storageDir));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setObjectStorageForTests(null);
    await handle.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  describe('1. partitionExportAssets, buildQuarterRanges & GET /api/v1/exports/pack?part=N', () => {
    it('100 vs 101 invoice cliff: 100 invoices -> 1 part; 101 invoices -> 2 parts (disjoint union)', () => {
      const inv100 = Array.from({ length: 100 }, (_, i) => ({
        id: `inv-${i + 1}`,
        issueDate: '2026-06-01',
        attachments: [],
      }));
      const parts100 = partitionExportAssets({ invoices: inv100, receipts: [] });
      expect(parts100).toHaveLength(1);
      expect(parts100[0].invoiceCount).toBe(MAX_EXPORT_PACK_PDFS);
      assertDisjointPartitionUnion(
        parts100,
        inv100.map((i) => i.id),
        [],
        []
      );

      const inv101 = [
        ...inv100,
        { id: 'inv-101', issueDate: '2026-06-02', attachments: [] },
      ];
      const parts101 = partitionExportAssets({ invoices: inv101, receipts: [] });
      expect(parts101).toHaveLength(2);
      expect(parts101[0].invoiceCount).toBe(100);
      expect(parts101[1].invoiceCount).toBe(1);
      assertDisjointPartitionUnion(
        parts101,
        inv101.map((i) => i.id),
        [],
        []
      );
    });

    it('20 invoices + >25 MB standalone receipts + single oversized >25 MB attachment/receipt maintain exact disjoint union', () => {
      const mb = 1024 * 1024;
      const invoices20 = Array.from({ length: 20 }, (_, i) => ({
        id: `inv-${i + 1}`,
        issueDate: '2026-03-01',
        attachments: i === 0 ? [{ id: 'att-huge', sizeBytes: MAX_EXPORT_ATTACHMENTS_BYTES + 1 }] : [],
      }));
      const receipts = [
        { id: 'rec-1', expenseDate: '2026-03-05', sizeBytes: 10 * mb },
        { id: 'rec-2', expenseDate: '2026-03-06', sizeBytes: 10 * mb },
        { id: 'rec-3', expenseDate: '2026-03-07', sizeBytes: 10 * mb },
        { id: 'rec-huge', expenseDate: '2026-03-08', sizeBytes: MAX_EXPORT_ATTACHMENTS_BYTES + 1 },
      ];

      const parts = partitionExportAssets({ invoices: invoices20, receipts });
      expect(parts.length).toBeGreaterThanOrEqual(4);
      assertDisjointPartitionUnion(
        parts,
        invoices20.map((i) => i.id),
        ['att-huge'],
        receipts.map((r) => r.id)
      );

      // Every non-oversized part stays <= 100 invoices and <= 25 MB
      for (const p of parts) {
        expect(p.invoiceCount).toBeLessThanOrEqual(MAX_EXPORT_PACK_PDFS);
        if (p.oversizedItemCount === 0) {
          expect(p.attachmentBytes).toBeLessThanOrEqual(MAX_EXPORT_ATTACHMENTS_BYTES);
        } else {
          expect(p.oversizedItemCount).toBe(1);
          expect(p.attachmentCount + p.receiptCount).toBe(1);
        }
      }

      // Exact 25 MB boundary does NOT mark oversized
      const exact25Mb = partitionExportAssets({
        invoices: [],
        receipts: [{ id: 'rec-exact', expenseDate: '2026-03-09', sizeBytes: MAX_EXPORT_ATTACHMENTS_BYTES }],
      });
      expect(exact25Mb).toHaveLength(1);
      expect(exact25Mb[0].oversizedItemCount).toBe(0);
      expect(exact25Mb[0].attachmentBytes).toBe(MAX_EXPORT_ATTACHMENTS_BYTES);
    });

    it('buildQuarterRanges supports UK, AU, and NZ fiscal quarter regimes across year boundaries', () => {
      const uk = buildQuarterRanges({
        mode: 'tax_year',
        taxYear: 2026,
        regime: 'uk',
        startDate: '2026-04-06',
        endDate: '2027-04-05',
        label: '2026/27',
      });
      expect(uk.map((q) => [q.quarter, q.startDate, q.endDate])).toEqual([
        ['Q1', '2026-04-06', '2026-07-05'],
        ['Q2', '2026-07-06', '2026-10-05'],
        ['Q3', '2026-10-06', '2027-01-05'],
        ['Q4', '2027-01-06', '2027-04-05'],
      ]);

      const au = buildQuarterRanges({
        mode: 'tax_year',
        taxYear: 2026,
        regime: 'au',
        startDate: '2026-07-01',
        endDate: '2027-06-30',
        label: 'FY 2026/27',
      });
      expect(au.map((q) => [q.quarter, q.startDate, q.endDate])).toEqual([
        ['Q1', '2026-07-01', '2026-09-30'],
        ['Q2', '2026-10-01', '2026-12-31'],
        ['Q3', '2027-01-01', '2027-03-31'],
        ['Q4', '2027-04-01', '2027-06-30'],
      ]);

      const nz = buildQuarterRanges({
        mode: 'tax_year',
        taxYear: 2026,
        regime: 'nz',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        label: 'NZ 2026/27',
      });
      expect(nz.map((q) => [q.quarter, q.startDate, q.endDate])).toEqual([
        ['Q1', '2026-04-01', '2026-06-30'],
        ['Q2', '2026-07-01', '2026-09-30'],
        ['Q3', '2026-10-01', '2026-12-31'],
        ['Q4', '2027-01-01', '2027-03-31'],
      ]);
    });

    it('GET /api/v1/exports/pack?part=N rejects invalid part params (0, -1, abc, 1.5, totalParts+1) and emits disjoint ZIP parts for 20 invoices + >25 MB receipts', async () => {
      const ws = await seedWorkspace(handle.db, { email: 'pack-probe@test.local', plan: 'pro' });
      mockOrgSession(handle, ws, 'pro');

      const storage = new LocalDevObjectStorage(storageDir);
      setObjectStorageForTests(storage);

      // Seed 20 invoices in AU FY 2026/27 (2026-07-01 .. 2027-06-30)
      const invValues = Array.from({ length: 20 }, (_, i) => ({
        organizationId: ws.organization.id,
        invoiceNumber: `INV-AU-${String(i + 1).padStart(2, '0')}`,
        publicToken: `tok_au_${i + 1}_probe`,
        status: 'Sent' as const,
        issueDate: i < 10 ? '2026-08-10' : '2027-02-10', // Q1 & Q3 in AU
        currencyCode: 'AUD',
        currencySymbol: 'A$',
        clientSnapshot: { name: 'Sydney Client', address: '' },
        subtotalMu: 10_000,
        grandTotalMu: 10_000,
        balanceDueMu: 10_000,
      }));
      await handle.db.insert(schema.invoices).values(invValues);

      // Seed 3 standalone expense receipts of 10 MB each (30 MB > 25 MB)
      const mb = 1024 * 1024;
      const buf10Mb = Buffer.alloc(10 * mb, 0x52);
      for (let r = 1; r <= 3; r += 1) {
        const key = `orgs/${ws.organization.id}/rec-${r}.pdf`;
        await storage.put(key, buf10Mb);
        await handle.db.insert(schema.expenses).values({
          organizationId: ws.organization.id,
          expenseDate: `2027-04-0${r}`, // AU Q4 (Apr-Jun 2027)
          vendor: `Receipt Vendor ${r}`,
          category: 'Office & Equipment',
          currencyCode: 'AUD',
          amountMu: 10_000,
          taxMu: 0,
          receiptStorageKey: key,
          receiptFileName: `receipt-${r}.pdf`,
          receiptContentType: 'application/pdf',
          receiptSizeBytes: buf10Mb.byteLength,
        });
      }

      const auSummary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
        taxYear: 2026,
        regime: 'au',
      });
      expect(auSummary.exportVolume.invoicePdfCount).toBe(20);
      expect(auSummary.exportVolume.attachmentBytes).toBe(30 * mb);
      expect(auSummary.exportVolume.exceedsLimits).toBe(true);
      expect(auSummary.exportVolume.suggestedParts).toHaveLength(2);
      expect(auSummary.exportVolume.quarters.map((q) => ({ q: q.quarter, inv: q.invoiceCount, bytes: q.attachmentBytes }))).toEqual([
        { q: 'Q1', inv: 10, bytes: 0 },
        { q: 'Q2', inv: 0, bytes: 0 },
        { q: 'Q3', inv: 10, bytes: 0 },
        { q: 'Q4', inv: 0, bytes: 30 * mb },
      ]);

      // Invalid part query validation -> 400 validation_error
      for (const badPart of ['0', '-1', 'abc', '1.5', '3']) {
        const res = await PACK_GET(
          new Request(`http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=au&part=${badPart}`)
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: string };
        expect(body.error).toBe('validation_error');
      }

      // Download Part 1 and Part 2 -> verify every invoice PDF and receipt is in exactly 1 part
      const [p1Res, p2Res] = await Promise.all([
        PACK_GET(new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=au&part=1')),
        PACK_GET(new Request('http://localhost:3000/api/v1/exports/pack?taxYear=2026&regime=au&part=2')),
      ]);
      expect(p1Res.status).toBe(200);
      expect(p2Res.status).toBe(200);

      const p1Entries = parseStoreZipEntries(Buffer.from(await p1Res.arrayBuffer()));
      const p2Entries = parseStoreZipEntries(Buffer.from(await p2Res.arrayBuffer()));

      const p1Assets = p1Entries
        .map((e) => e.name)
        .filter((n) => n.startsWith('invoices/') || n.startsWith('receipts/'));
      const p2Assets = p2Entries
        .map((e) => e.name)
        .filter((n) => n.startsWith('invoices/') || n.startsWith('receipts/'));

      // Disjoint
      for (const name of p1Assets) {
        expect(p2Assets).not.toContain(name);
      }
      // Full union = 20 invoice PDFs + 3 receipts = 23 asset files
      const union = new Set([...p1Assets, ...p2Assets]);
      expect(union.size).toBe(23);
      expect(Array.from(union).filter((n) => n.startsWith('invoices/'))).toHaveLength(20);
      expect(Array.from(union).filter((n) => n.startsWith('receipts/'))).toHaveLength(3);
    });
  });

  describe('2. buildWorkspaceTaxSummary & computeDeductibleAmountMu (R2 & R3 Boundaries)', () => {
    it('computeDeductibleAmountMu handles odd-cent 50_meals rounding, zero, negative, yes, and no', () => {
      expect(computeDeductibleAmountMu(1, '50_meals')).toBe(1); // $0.01 -> $0.01
      expect(computeDeductibleAmountMu(101, '50_meals')).toBe(51); // $1.01 -> $0.51
      expect(computeDeductibleAmountMu(99, '50_meals')).toBe(50); // $0.99 -> $0.50
      expect(computeDeductibleAmountMu(100, '50_meals')).toBe(50); // $1.00 -> $0.50
      expect(computeDeductibleAmountMu(0, '50_meals')).toBe(0);
      expect(computeDeductibleAmountMu(-500, '50_meals')).toBe(0);
      expect(computeDeductibleAmountMu(101, 'yes')).toBe(101);
      expect(computeDeductibleAmountMu(101, 'no')).toBe(0);
    });

    it('0 invoices + outbound contractor expenses, vendor normalization ("Acme LLC" vs "  acme llc "), $1,999.99 vs $2,000.00 cliff, and payments+expenses combination', async () => {
      const ws = await seedWorkspace(handle.db, { email: 'tax-boundary@test.local', plan: 'pro' });
      mockOrgSession(handle, ws, 'pro');

      const currentYear = new Date().getUTCFullYear();
      const targetYear = Math.max(2026, currentYear);

      // 0 invoices seeded!
      // Vendor A ("Acme LLC" via outbound payment $1,200 + "  acme llc " via contractor expense $800) => $2,000.00 exact (meets 1099-NEC!)
      // Vendor B ("Below Cliff LLC": outbound payment $1,000 + contractor expense $999.99) => $1,999.99 (1 cent below $2,000 cliff!)
      // Vendor B also has a NON-contractor expense ($500) + a failed outbound payment ($5,000) that MUST NOT count toward 1099-NEC
      await handle.db.insert(schema.payments).values([
        {
          organizationId: ws.organization.id,
          direction: 'outbound',
          provider: 'manual',
          idempotencyKey: 'out_acme_1',
          amountMu: 150_000,
          refundedMu: 30_000, // net $1,200.00
          currencyCode: 'USD',
          reference: 'Acme LLC',
          status: 'succeeded',
          paidAt: new Date(`${targetYear}-02-10T12:00:00.000Z`),
        },
        {
          organizationId: ws.organization.id,
          direction: 'outbound',
          provider: 'manual',
          idempotencyKey: 'out_below_1',
          amountMu: 100_000, // $1,000.00
          refundedMu: 0,
          currencyCode: 'USD',
          reference: 'Below Cliff LLC',
          status: 'succeeded',
          paidAt: new Date(`${targetYear}-02-11T12:00:00.000Z`),
        },
        {
          organizationId: ws.organization.id,
          direction: 'outbound',
          provider: 'manual',
          idempotencyKey: 'out_below_failed',
          amountMu: 500_000,
          refundedMu: 0,
          currencyCode: 'USD',
          reference: 'Below Cliff LLC',
          status: 'failed',
          paidAt: new Date(`${targetYear}-02-12T12:00:00.000Z`),
        },
      ]);

      await handle.db.insert(schema.expenses).values([
        {
          organizationId: ws.organization.id,
          expenseDate: `${targetYear}-03-15`,
          vendor: '  acme llc ',
          category: 'Contractors & Freelancers',
          currencyCode: 'USD',
          amountMu: 80_000, // +$800.00 => $2,000.00 exact
          taxMu: 0,
          isContractorPayment: true,
          deductibility: 'yes',
        },
        {
          organizationId: ws.organization.id,
          expenseDate: `${targetYear}-03-16`,
          vendor: '  below cliff llc  ',
          category: 'Contractors & Freelancers',
          currencyCode: 'USD',
          amountMu: 99_999, // +$999.99 => $1,999.99 (1 cent under cliff!)
          taxMu: 0,
          isContractorPayment: true,
          deductibility: 'yes',
        },
        {
          organizationId: ws.organization.id,
          expenseDate: `${targetYear}-03-17`,
          vendor: 'Below Cliff LLC',
          category: 'Office & Equipment',
          currencyCode: 'USD',
          amountMu: 50_000, // NOT a contractor payment
          taxMu: 0,
          isContractorPayment: false,
          deductibility: 'no',
        },
        {
          organizationId: ws.organization.id,
          expenseDate: `${targetYear}-03-18`,
          vendor: 'Bistro Odd Cent',
          category: 'Travel & Meals',
          currencyCode: 'USD',
          amountMu: 101, // $1.01 at 50_meals -> $0.51 deductible (51 mu)
          taxMu: 0,
          isContractorPayment: false,
          deductibility: '50_meals',
        },
      ]);

      const summary = await buildWorkspaceTaxSummary(handle.db, ws.organization.id, {
        taxYear: targetYear,
        regime: 'calendar',
      });

      expect(summary.matchingInvoiceIds).toHaveLength(0);
      const usd = summary.byCurrency.USD;
      expect(usd).toBeDefined();
      expect(usd.invoiceCount).toBe(0);
      expect(usd.threshold1099Usd).toBe(2000);
      expect(usd.vendorOutboundTotalMu).toBe(399_999); // $2,000.00 + $1,999.99
      expect(usd.vendorOutbound1099Count).toBe(1);
      expect(usd.vendorOutboundSummaries).toEqual([
        {
          vendorKey: 'acme llc',
          vendorName: 'Acme LLC',
          paymentCount: 2,
          totalPaidMu: 200_000,
          totalPaid: 2000,
          meets1099Threshold: true,
        },
        {
          vendorKey: 'below cliff llc',
          vendorName: 'Below Cliff LLC',
          paymentCount: 2,
          totalPaidMu: 199_999,
          totalPaid: 1999.99,
          meets1099Threshold: false,
        },
      ]);

      // Deductible expenses: $800.00 (yes) + $999.99 (yes) + $0 (no) + $0.51 (50_meals on $1.01) = $1,800.50 (180_050 mu)
      expect(usd.expenseSummary?.deductibleTotalMu).toBe(180_050);
      expect(usd.expenseSummary?.contractorTotalMu).toBe(179_999);
      expect(usd.expenseSummary?.contractorCount).toBe(2);

      // Bookkeeper overview agrees with 1099-NEC cliff count (1 vendor >= $2,000)
      const overview = await buildBookkeeperOverview(handle.db, {
        userId: ws.user.id,
        activeOrganizationId: ws.organization.id,
        now: new Date(`${targetYear}-06-01T12:00:00.000Z`),
      });
      expect(overview.workspaces[0].usd1099VendorCount).toBe(1);
    });
  });

  describe('3. evaluateXRechnungChecklist & Change Order Progress-Draw Isolation (R1 & R7b)', () => {
    it('evaluateXRechnungChecklist catches malformed IBAN, missing serviceDate, and secondaryTaxRate > 0 (BR-S-08)', () => {
      // Malformed IBAN (too short / missing country prefix)
      const badIbanReport = evaluateXRechnungChecklist(
        sampleInvoice({ paymentInstructions: 'IBAN DE89 1234' }),
        sampleProfile()
      );
      expect(badIbanReport.allPassed).toBe(false);
      expect(badIbanReport.ibanDetected).toBeNull();
      expect(badIbanReport.checks[2].passed).toBe(false);
      expect(badIbanReport.checks[2].details.join(' ')).toContain('IBAN');

      // Missing or invalid serviceDate
      const missingDateReport = evaluateXRechnungChecklist(
        sampleInvoice({ serviceDate: '' }),
        sampleProfile()
      );
      expect(missingDateReport.allPassed).toBe(false);
      expect(missingDateReport.checks[2].passed).toBe(false);
      expect(missingDateReport.checks[2].details.join(' ')).toContain('BT-72');

      const badFormatDateReport = evaluateXRechnungChecklist(
        sampleInvoice({ serviceDate: '15-01-2027' }),
        sampleProfile()
      );
      expect(badFormatDateReport.checks[2].passed).toBe(false);

      // secondaryTaxRate > 0 triggers BR-S-08 warning even when IBAN and serviceDate are valid
      const secondaryTaxReport = evaluateXRechnungChecklist(
        sampleInvoice({ secondaryTaxRate: 0.01 }),
        sampleProfile()
      );
      expect(secondaryTaxReport.allPassed).toBe(false);
      expect(secondaryTaxReport.hasSecondaryTaxWarning).toBe(true);
      expect(secondaryTaxReport.ibanDetected).toBe('DE89370400440532013000');
      expect(secondaryTaxReport.checks[2].passed).toBe(false);
      expect(secondaryTaxReport.checks[2].details.join(' ')).toContain('BR-S-08');

      // Valid short IBAN (Norway 15-char) + secondaryTaxRate = 0 passes
      const norwayValid = evaluateXRechnungChecklist(
        sampleInvoice({
          paymentInstructions: 'sepa iban no93 8601 1117 947',
          secondaryTaxRate: 0,
        }),
        sampleProfile()
      );
      expect(norwayValid.allPassed).toBe(true);
      expect(norwayValid.ibanDetected).toBe('NO9386011117947');
    });

    it('creating and approving a Change Order on a Quote with prior Progress Draws leaves computeProgressDrawSummary percentages and remaining draws untouched', async () => {
      const ws = await seedWorkspace(handle.db, { email: 'co-draw@test.local', plan: 'pro' });
      mockOrgSession(handle, ws, 'pro');

      const [quote] = await handle.db
        .insert(schema.invoices)
        .values({
          organizationId: ws.organization.id,
          createdByUserId: ws.user.id,
          invoiceNumber: 'QTE-500',
          publicToken: 'tok_qte_500_co_probe',
          status: 'Sent',
          issueDate: '2027-01-05',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Harbor Builders', email: 'ap@harbor.test', address: '' },
          issuerSnapshot: {
            name: 'Northstar',
            ownerName: 'Samira',
            email: 'owner@northstar.test',
            phone: '',
            website: '',
            address: '',
            documentType: 'quote',
          },
          subtotalMu: 100_000, // $1,000.00
          taxableSubtotalMu: 100_000,
          grandTotalMu: 100_000,
          balanceDueMu: 100_000,
        })
        .returning();

      // Create Draw #1 (30%) and Draw #2 (40%) -> 70% billed, 30% remaining
      const d1 = await PROGRESS_DRAW_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, 'POST', {
          percent: 30,
          label: 'Mobilization',
        }),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(d1.status).toBe(201);

      const d2 = await PROGRESS_DRAW_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, 'POST', {
          percent: 40,
          label: 'Rough-in',
        }),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(d2.status).toBe(201);

      const beforeCoRes = await PROGRESS_DRAW_GET(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, 'GET'),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(beforeCoRes.status).toBe(200);
      const beforeSummary = (await beforeCoRes.json()) as {
        billedPercentBps: number;
        remainingPercentBps: number;
        billedTotalMu: number;
        remainingTotalMu: number;
        fullyConverted: boolean;
        draws: unknown[];
      };
      expect(beforeSummary).toMatchObject({
        billedPercentBps: 7000,
        remainingPercentBps: 3000,
        billedTotalMu: 70_000,
        remainingTotalMu: 30_000,
        fullyConverted: false,
      });
      expect(beforeSummary.draws).toHaveLength(2);

      // Create Change Order draft on the Quote
      const coRes = await CHANGE_ORDER_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/change-order`, 'POST', {
          scopeText: 'Add 2 waterproof deck outlets for $450.00',
          allowDeterministicFallback: true,
        }),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(coRes.status).toBe(201);
      const coJson = (await coRes.json()) as { draft: { id: string; sourceInvoiceId: string } };
      expect(coJson.draft.sourceInvoiceId).toBe(quote.id);

      // Approve Change Order draft -> creates linked invoice with isChangeOrder: true
      const approveRes = await DRAFT_APPROVE_POST(
        jsonReq(
          `http://localhost:3000/api/v1/autopilot/drafts/${coJson.draft.id}/approve`,
          'POST',
          { queueSendWithCancelWindow: false }
        ),
        { params: Promise.resolve({ id: coJson.draft.id }) }
      );
      expect(approveRes.status).toBe(201);
      const approveJson = (await approveRes.json()) as {
        invoice: { id: string; convertedFromId: string | null };
      };
      expect(approveJson.invoice.convertedFromId).toBe(quote.id);

      const [coInvRow] = await handle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.id, approveJson.invoice.id))
        .limit(1);
      expect(coInvRow?.issuerSnapshot?.isChangeOrder).toBe(true);

      // Re-query progress draw summary via both API and pure helper -> percentages untouched!
      const afterCoRes = await PROGRESS_DRAW_GET(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, 'GET'),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(afterCoRes.status).toBe(200);
      const afterSummary = (await afterCoRes.json()) as typeof beforeSummary;
      expect(afterSummary).toEqual(beforeSummary);

      const linkedRows = await handle.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.convertedFromId, quote.id));
      expect(linkedRows).toHaveLength(3); // 2 draws + 1 change order
      const directSummary = computeProgressDrawSummary(quote, linkedRows);
      expect(directSummary.billedPercentBps).toBe(7000);
      expect(directSummary.remainingPercentBps).toBe(3000);
      expect(directSummary.fullyConverted).toBe(false);
      expect(directSummary.draws).toHaveLength(2);

      // Remaining 30% Progress Draw #3 still succeeds after the Change Order
      const d3 = await PROGRESS_DRAW_POST(
        jsonReq(`http://localhost:3000/api/v1/invoices/${quote.id}/progress-draw`, 'POST', {
          percent: 30,
          label: 'Final Completion',
        }),
        { params: Promise.resolve({ id: quote.id }) }
      );
      expect(d3.status).toBe(201);
      const d3Json = (await d3.json()) as {
        summary: { billedPercentBps: number; remainingPercentBps: number; billedTotalMu: number };
      };
      expect(d3Json.summary.billedPercentBps).toBe(10_000);
      expect(d3Json.summary.remainingPercentBps).toBe(0);
      expect(d3Json.summary.billedTotalMu).toBe(100_000);
    });
  });
});
