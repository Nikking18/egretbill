import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLIENT_ANNUAL_SUMMARY_CSV_HEADERS,
  QUARTERLY_TAX_CSV_HEADERS,
  TAX_RATE_BREAKDOWN_CSV_HEADERS,
  UTF8_BOM,
  serializeClientAnnualSummaryToCsv,
  serializeQuarterlyTaxToCsv,
  serializeTaxRateBreakdownToCsv,
} from '../csvExport';
import { renderTaxSummaryPdf } from '../pdf/render';
import * as schema from '../server/db/schema';
import {
  CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD,
  IRS_1099_NEC_THRESHOLD_2026,
  IRS_1099_NEC_THRESHOLD_PRE_2026,
  buildWorkspaceTaxSummary,
  getIrs1099NecThresholdUsd,
} from '../server/taxSummary';
import { TAX_RATE_PRESETS } from '../taxRatePresets';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

describe('North America Annual Tax Prep Center (US Schedule C/1099 & Canada T2125/GST-HST)', () => {
  let dbHandle: TestDbHandle | null = null;

  beforeEach(async () => {
    dbHandle = await createTestDb();
  });

  afterEach(async () => {
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('includes US and Canadian sales tax presets with exact ppm precision', () => {
    const byId = new Map(TAX_RATE_PRESETS.map((p) => [p.id, p]));
    expect(byId.get('us-ca-sales')).toMatchObject({ regionCode: 'US-CA', ratePercent: 7.25, rateBps: 725, ratePpm: 72_500 });
    expect(byId.get('us-tx-sales')).toMatchObject({ regionCode: 'US-TX', ratePercent: 6.25, rateBps: 625, ratePpm: 62_500 });
    expect(byId.get('us-ny-state')).toMatchObject({ regionCode: 'US-NY', ratePercent: 4, rateBps: 400, ratePpm: 40_000 });
    expect(byId.get('us-nyc-combined')).toMatchObject({ regionCode: 'US-NYC', ratePercent: 8.875, rateBps: 888, ratePpm: 88_750 });
    expect(byId.get('us-fl-sales')).toMatchObject({ regionCode: 'US-FL', ratePercent: 6, rateBps: 600, ratePpm: 60_000 });
    expect(byId.get('us-wa-sales')).toMatchObject({ regionCode: 'US-WA', ratePercent: 6.5, rateBps: 650, ratePpm: 65_000 });
    expect(byId.get('us-il-sales')).toMatchObject({ regionCode: 'US-IL', ratePercent: 6.25, rateBps: 625, ratePpm: 62_500 });
    expect(byId.get('ca-bc-pst')).toMatchObject({ regionCode: 'CA-BC', ratePercent: 7, rateBps: 700, ratePpm: 70_000, taxType: 'secondary' });
    expect(byId.get('ca-ns-hst')).toMatchObject({ regionCode: 'CA-NS', ratePercent: 15, rateBps: 1500, ratePpm: 150_000 });
  });

  it('attributes cross-year payments to paidAt year (cash basis), buckets Q1-Q4, flags $600+ 1099-NEC clients, isolates orgs, and produces readiness checks', async () => {
    const orgA = await seedWorkspace(dbHandle!.db, { email: 'na-tax-a@test.local', plan: 'pro' });
    const orgB = await seedWorkspace(dbHandle!.db, { email: 'na-tax-b@test.local', plan: 'pro' });

    await dbHandle!.db
      .update(schema.businessProfiles)
      .set({
        name: 'Alder Creek Studio LLC',
        ownerName: 'Jordan Lee',
        email: 'billing@aldercreek.test',
        taxId: '12-3456789',
        address: '200 Congress Ave, Austin, TX',
      })
      .where(eq(schema.businessProfiles.organizationId, orgA.organization.id));

    // Invoice issued in Dec 2025, PAID in Jan 2026 -> must count in 2026 CASH BASIS (Q1), NOT 2026 accrual billed!
    const [inv2025Paid2026] = await dbHandle!.db
      .insert(schema.invoices)
      .values({
        organizationId: orgA.organization.id,
        invoiceNumber: 'INV-2025-99',
        publicToken: 'tok_2025_99_crossyear',
        status: 'Paid',
        issueDate: '2025-12-28',
        dueDate: '2026-01-12',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Maple Digital', email: 'ap@maple.test', taxId: '98-7654321', address: '1 Bay St' },
        subtotalMu: 100_000, // $1,000
        discountTotalMu: 0,
        taxableSubtotalMu: 100_000,
        taxTotalMu: 0,
        grandTotalMu: 100_000,
        amountPaidMu: 100_000,
        balanceDueMu: 0,
      })
      .returning();

    await dbHandle!.db.insert(schema.payments).values({
      organizationId: orgA.organization.id,
      invoiceId: inv2025Paid2026.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_cross_year_1',
      amountMu: 100_000,
      refundedMu: 0,
      currencyCode: 'USD',
      status: 'succeeded',
      paidAt: new Date('2026-01-08T15:00:00.000Z'),
    });

    // Small USD client ($450, under $600 1099-NEC threshold) billed & paid in Q2 2026
    const [invSmall] = await dbHandle!.db
      .insert(schema.invoices)
      .values({
        organizationId: orgA.organization.id,
        invoiceNumber: 'INV-2026-10',
        publicToken: 'tok_2026_10_small',
        status: 'Paid',
        issueDate: '2026-05-02',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Corner Bakery', email: 'owner@bakery.test', address: '10 Oak St' },
        subtotalMu: 45_000,
        discountTotalMu: 0,
        taxableSubtotalMu: 45_000,
        taxTotalMu: 0,
        grandTotalMu: 45_000,
        amountPaidMu: 45_000,
        balanceDueMu: 0,
      })
      .returning();

    await dbHandle!.db.insert(schema.payments).values({
      organizationId: orgA.organization.id,
      invoiceId: invSmall.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_small_2026',
      amountMu: 45_000,
      refundedMu: 0,
      currencyCode: 'USD',
      status: 'succeeded',
      paidAt: new Date('2026-05-05T12:00:00.000Z'),
    });

    // Draft invoice in 2026 -> excluded from totals, flagged in readinessChecks
    await dbHandle!.db.insert(schema.invoices).values({
      organizationId: orgA.organization.id,
      invoiceNumber: 'INV-2026-DRAFT',
      publicToken: 'tok_2026_draft_na',
      status: 'Draft',
      issueDate: '2026-08-01',
      currencyCode: 'USD',
      clientSnapshot: { name: 'Draft Client', address: '2 Pine St' },
      subtotalMu: 50_000,
      grandTotalMu: 50_000,
      balanceDueMu: 50_000,
    });

    // CAD invoice in Q3 2026 (multi-currency check!)
    await dbHandle!.db.insert(schema.invoices).values({
      organizationId: orgA.organization.id,
      invoiceNumber: 'INV-2026-CA1',
      publicToken: 'tok_2026_ca1_na',
      status: 'Sent',
      issueDate: '2026-07-14',
      currencyCode: 'CAD',
      clientSnapshot: { name: 'Northwind Canada', email: 'ap@northwind.test', address: '500 King St W, Toronto, ON' },
      taxRateBps: 500,
      subtotalMu: 200_000,
      taxableSubtotalMu: 200_000,
      taxTotalMu: 10_000,
      grandTotalMu: 210_000,
      balanceDueMu: 210_000,
    });

    // Org B noise (must never leak!)
    const [invOrgB] = await dbHandle!.db
      .insert(schema.invoices)
      .values({
        organizationId: orgB.organization.id,
        invoiceNumber: 'INV-ORGB-999',
        publicToken: 'tok_orgb_999_na',
        status: 'Paid',
        issueDate: '2026-02-01',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Secret OrgB Client', address: '99 Private Ln' },
        subtotalMu: 900_000,
        grandTotalMu: 900_000,
        amountPaidMu: 900_000,
        balanceDueMu: 0,
      })
      .returning();

    await dbHandle!.db.insert(schema.payments).values({
      organizationId: orgB.organization.id,
      invoiceId: invOrgB.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_orgb_999',
      amountMu: 900_000,
      currencyCode: 'USD',
      status: 'succeeded',
      paidAt: new Date('2026-02-02T12:00:00.000Z'),
    });

    // Voided invoice payment must NOT count in cash basis!
    const [invVoided] = await dbHandle!.db
      .insert(schema.invoices)
      .values({
        organizationId: orgA.organization.id,
        invoiceNumber: 'INV-2026-VOID',
        publicToken: 'tok_2026_void_na',
        status: 'Cancelled',
        voidedAt: new Date('2026-03-01T12:00:00.000Z'),
        issueDate: '2026-02-10',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Voided Client', address: '5 Zero St' },
        subtotalMu: 75_000,
        grandTotalMu: 75_000,
      })
      .returning();

    await dbHandle!.db.insert(schema.payments).values({
      organizationId: orgA.organization.id,
      invoiceId: invVoided.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_voided_skip',
      amountMu: 75_000,
      currencyCode: 'USD',
      status: 'succeeded',
      paidAt: new Date('2026-02-12T12:00:00.000Z'),
    });

    const summary = await buildWorkspaceTaxSummary(dbHandle!.db, orgA.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });

    expect(summary.businessProfileSummary.name).toBe('Alder Creek Studio LLC');
    expect(summary.businessProfileSummary.taxId).toBe('12-3456789');

    const usd = summary.byCurrency.USD;
    expect(usd).toBeDefined();
    // Accrual 2026 only sees INV-2026-10 ($450)
    expect(usd.grossSales).toBe(450);
    // Cash basis 2026 sees Dec 2025 invoice paid Jan 2026 ($1,000) + INV-2026-10 ($450) = $1,450 (voided skipped, OrgB skipped!)
    expect(usd.cashBasisCollected).toBe(1450);
    expect(usd.cashBasisPaymentCount).toBe(2);

    const q1 = usd.quarterlyBreakdown.find((q) => q.quarter === 'Q1')!;
    const q2 = usd.quarterlyBreakdown.find((q) => q.quarter === 'Q2')!;
    expect(q1.cashCollected).toBe(1000);
    expect(q1.billedGross).toBe(0);
    expect(q2.cashCollected).toBe(450);
    expect(q2.billedGross).toBe(450);

    const maple = usd.clientSummaries.find((c) => c.clientName === 'Maple Digital')!;
    const bakery = usd.clientSummaries.find((c) => c.clientName === 'Corner Bakery')!;
    expect(getIrs1099NecThresholdUsd(2025)).toBe(IRS_1099_NEC_THRESHOLD_PRE_2026);
    expect(getIrs1099NecThresholdUsd(2026)).toBe(IRS_1099_NEC_THRESHOLD_2026);
    expect(usd.threshold1099Usd).toBe(2000);
    expect(maple.cashCollected).toBe(1000);
    expect(maple.meets1099Threshold).toBe(false);
    expect(bakery.cashCollected).toBe(450);
    expect(bakery.meets1099Threshold).toBe(false);
    expect(usd.clientSummaries.some((c) => c.clientName.includes('OrgB'))).toBe(false);

    // Readiness checks
    const checkMap = new Map(summary.readinessChecks.map((c) => [c.id, c]));
    expect(checkMap.get('business_name')?.status).toBe('pass');
    expect(checkMap.get('business_tax_id')?.status).toBe('pass');
    expect(checkMap.get('drafts_in_period')?.status).toBe('warn');
    expect(checkMap.get('unpaid_invoices')?.status).toBe('info');
    expect(checkMap.get('multi_currency_fx')?.status).toBe('info');

    // Render printable PDF for both US & Canada profiles
    const pdfUs = await renderTaxSummaryPdf(summary, 'us', '2026-12-28T10:00:00.000Z');
    const pdfCa = await renderTaxSummaryPdf(summary, 'ca', '2026-12-28T10:00:00.000Z');
    expect(pdfUs.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfUs.byteLength).toBeGreaterThan(1500);
    expect(pdfCa.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(pdfCa.byteLength).toBeGreaterThan(1500);
  });

  it('serializes client annual, quarterly, and tax-rate CSVs with UTF-8 BOM and OWASP formula neutralization', () => {
    const clientCsv = serializeClientAnnualSummaryToCsv('2026', [
      {
        currencyCode: 'USD',
        clientName: '=EVIL()',
        clientCompany: '+Bad Co',
        clientEmail: 'a@b.test',
        clientTaxId: '12-3456789',
        invoiceCount: 3,
        paidCount: 2,
        billedNet: 1200,
        billedGross: 1290,
        taxCollected: 90,
        cashCollected: 850,
        meets1099Threshold: true,
      },
    ]);
    expect(clientCsv.startsWith(UTF8_BOM)).toBe(true);
    expect(clientCsv.slice(1).split('\r\n')[0]).toBe(
      CLIENT_ANNUAL_SUMMARY_CSV_HEADERS.map((h) => (h.includes(',') ? `"${h}"` : h)).join(',')
    );
    expect(clientCsv).toContain("'=EVIL()");
    expect(clientCsv).toContain("'+Bad Co");
    expect(clientCsv).toContain('Yes');

    const qCsv = serializeQuarterlyTaxToCsv('2026', [
      {
        currencyCode: 'CAD',
        quarter: 'Q1',
        label: 'Q1 (Jan–Mar)',
        startDate: '2026-01-01',
        endDate: '2026-03-31',
        invoiceCount: 2,
        billedNet: 1000,
        billedGross: 1130,
        taxCollected: 130,
        cashCollected: 1130,
      },
    ]);
    expect(qCsv.startsWith(UTF8_BOM)).toBe(true);
    expect(qCsv.slice(1).split('\r\n')[0]).toBe(QUARTERLY_TAX_CSV_HEADERS.join(','));
    expect(qCsv).toContain('1130.00');

    const rCsv = serializeTaxRateBreakdownToCsv('2026', [
      {
        currencyCode: 'USD',
        label: '8.875%',
        invoiceCount: 4,
        taxable: 4000,
        tax: 355,
      },
    ]);
    expect(rCsv.startsWith(UTF8_BOM)).toBe(true);
    expect(rCsv.slice(1).split('\r\n')[0]).toBe(TAX_RATE_BREAKDOWN_CSV_HEADERS.join(','));
    expect(rCsv).toContain('355.00');
  });

  it('enforces 2026 $2,000 IRS 1099-NEC threshold (while preserving $600 for 2025) and flags CRA $30,000 CAD single-quarter & rolling 4-quarter GST/HST cliffs', async () => {
    const org = await seedWorkspace(dbHandle!.db, { email: 'na-cliff@test.local', plan: 'pro' });

    // 2025 invoice paid in 2025 ($700): meets 2025 $600 threshold, NOT 2026 $2,000
    const [inv2025] = await dbHandle!.db
      .insert(schema.invoices)
      .values({
        organizationId: org.organization.id,
        invoiceNumber: 'INV-2025-700',
        publicToken: 'tok_2025_700_cliff',
        status: 'Paid',
        issueDate: '2025-04-10',
        currencyCode: 'USD',
        clientSnapshot: { name: 'Legacy 2025 Client', address: '1 Main' },
        subtotalMu: 70_000,
        grandTotalMu: 70_000,
        amountPaidMu: 70_000,
        balanceDueMu: 0,
      })
      .returning();
    await dbHandle!.db.insert(schema.payments).values({
      organizationId: org.organization.id,
      invoiceId: inv2025.id,
      direction: 'inbound',
      provider: 'manual',
      idempotencyKey: 'pay_2025_700',
      amountMu: 70_000,
      currencyCode: 'USD',
      status: 'succeeded',
      paidAt: new Date('2025-04-12T12:00:00.000Z'),
    });

    // 2026 USD clients: $1,999 (false) and $2,000 (true)
    const [inv1999, inv2000] = await dbHandle!.db
      .insert(schema.invoices)
      .values([
        {
          organizationId: org.organization.id,
          invoiceNumber: 'INV-2026-1999',
          publicToken: 'tok_2026_1999_cliff',
          status: 'Paid',
          issueDate: '2026-03-01',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Just Below Client', address: '2 Main' },
          subtotalMu: 199_900,
          grandTotalMu: 199_900,
          amountPaidMu: 199_900,
          balanceDueMu: 0,
        },
        {
          organizationId: org.organization.id,
          invoiceNumber: 'INV-2026-2000',
          publicToken: 'tok_2026_2000_cliff',
          status: 'Paid',
          issueDate: '2026-03-02',
          currencyCode: 'USD',
          clientSnapshot: { name: 'Exact Threshold Client', address: '3 Main' },
          subtotalMu: 200_000,
          grandTotalMu: 200_000,
          amountPaidMu: 200_000,
          balanceDueMu: 0,
        },
      ])
      .returning();
    await dbHandle!.db.insert(schema.payments).values([
      {
        organizationId: org.organization.id,
        invoiceId: inv1999.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_1999',
        amountMu: 199_900,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-03-05T12:00:00.000Z'),
      },
      {
        organizationId: org.organization.id,
        invoiceId: inv2000.id,
        direction: 'inbound',
        provider: 'manual',
        idempotencyKey: 'pay_2000',
        amountMu: 200_000,
        currencyCode: 'USD',
        status: 'succeeded',
        paidAt: new Date('2026-03-05T12:00:00.000Z'),
      },
      // Outbound vendor payment ($2,500) tracked toward 2026 1099-NEC issuance
      {
        organizationId: org.organization.id,
        invoiceId: null,
        direction: 'outbound',
        provider: 'manual',
        idempotencyKey: 'vendor_out_2500',
        amountMu: 250_000,
        currencyCode: 'USD',
        reference: 'Acme Subcontractor',
        status: 'succeeded',
        paidAt: new Date('2026-06-01T12:00:00.000Z'),
      },
    ]);

    const summary2025 = await buildWorkspaceTaxSummary(dbHandle!.db, org.organization.id, {
      taxYear: 2025,
      regime: 'calendar',
    });
    expect(summary2025.byCurrency.USD.threshold1099Usd).toBe(600);
    expect(summary2025.byCurrency.USD.clientSummaries[0].meets1099Threshold).toBe(true);

    const summary2026 = await buildWorkspaceTaxSummary(dbHandle!.db, org.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });
    expect(summary2026.byCurrency.USD.threshold1099Usd).toBe(2000);
    expect(
      summary2026.byCurrency.USD.clientSummaries.find((c) => c.clientName === 'Just Below Client')
        ?.meets1099Threshold
    ).toBe(false);
    expect(
      summary2026.byCurrency.USD.clientSummaries.find((c) => c.clientName === 'Exact Threshold Client')
        ?.meets1099Threshold
    ).toBe(true);
    expect(summary2026.byCurrency.USD.vendorOutbound1099Count).toBe(1);
    expect(summary2026.byCurrency.USD.vendorOutboundTotal).toBe(2500);

    // Canada rolling 4-quarter cliff spanning 2025 Q3 -> 2026 Q2 ($9k + $9k + $8k + $8k = $34k > $30k CAD, single Q max $9k)
    const orgRoll = await seedWorkspace(dbHandle!.db, { email: 'ca-roll@test.local', plan: 'pro' });
    await dbHandle!.db.insert(schema.invoices).values([
      {
        organizationId: orgRoll.organization.id,
        invoiceNumber: 'CA-25Q3',
        publicToken: 'tok_ca_25q3_roll',
        status: 'Sent',
        issueDate: '2025-08-15',
        currencyCode: 'CAD',
        clientSnapshot: { name: 'CA Roll Client', address: 'Toronto' },
        subtotalMu: 900_000,
        grandTotalMu: 900_000,
        balanceDueMu: 900_000,
      },
      {
        organizationId: orgRoll.organization.id,
        invoiceNumber: 'CA-25Q4',
        publicToken: 'tok_ca_25q4_roll',
        status: 'Sent',
        issueDate: '2025-11-15',
        currencyCode: 'CAD',
        clientSnapshot: { name: 'CA Roll Client', address: 'Toronto' },
        subtotalMu: 900_000,
        grandTotalMu: 900_000,
        balanceDueMu: 900_000,
      },
      {
        organizationId: orgRoll.organization.id,
        invoiceNumber: 'CA-26Q1',
        publicToken: 'tok_ca_26q1_roll',
        status: 'Sent',
        issueDate: '2026-02-15',
        currencyCode: 'CAD',
        clientSnapshot: { name: 'CA Roll Client', address: 'Toronto' },
        subtotalMu: 800_000,
        grandTotalMu: 800_000,
        balanceDueMu: 800_000,
      },
      {
        organizationId: orgRoll.organization.id,
        invoiceNumber: 'CA-26Q2',
        publicToken: 'tok_ca_26q2_roll',
        status: 'Sent',
        issueDate: '2026-05-15',
        currencyCode: 'CAD',
        clientSnapshot: { name: 'CA Roll Client', address: 'Toronto' },
        subtotalMu: 800_000,
        grandTotalMu: 800_000,
        balanceDueMu: 800_000,
      },
    ]);

    const rollSummary = await buildWorkspaceTaxSummary(dbHandle!.db, orgRoll.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });
    expect(rollSummary.craGstCliff?.thresholdCad).toBe(CA_GST_SMALL_SUPPLIER_THRESHOLD_CAD);
    expect(rollSummary.craGstCliff?.singleQuarterExceeded).toBe(false);
    expect(rollSummary.craGstCliff?.rollingFourQuartersMaxCad).toBe(34_000);
    expect(rollSummary.craGstCliff?.rollingFourQuartersExceeded).toBe(true);
    expect(rollSummary.craGstCliff?.status).toBe('exceeded');
    expect(rollSummary.readinessChecks.some((c) => c.id === 'ca_gst_rolling_4q_cliff')).toBe(true);

    // Canada single-quarter cliff ($31k CAD in 2026 Q2)
    const orgSingle = await seedWorkspace(dbHandle!.db, { email: 'ca-single@test.local', plan: 'pro' });
    await dbHandle!.db.insert(schema.invoices).values({
      organizationId: orgSingle.organization.id,
      invoiceNumber: 'CA-26Q2-BIG',
      publicToken: 'tok_ca_26q2_big',
      status: 'Sent',
      issueDate: '2026-05-20',
      currencyCode: 'CAD',
      clientSnapshot: { name: 'CA Big Client', address: 'Vancouver' },
      subtotalMu: 3_100_000,
      grandTotalMu: 3_100_000,
      balanceDueMu: 3_100_000,
    });
    const singleSummary = await buildWorkspaceTaxSummary(dbHandle!.db, orgSingle.organization.id, {
      taxYear: 2026,
      regime: 'calendar',
    });
    expect(singleSummary.craGstCliff?.singleQuarterMaxCad).toBe(31_000);
    expect(singleSummary.craGstCliff?.singleQuarterExceeded).toBe(true);
    expect(singleSummary.craGstCliff?.status).toBe('exceeded');
    expect(singleSummary.readinessChecks.some((c) => c.id === 'ca_gst_single_quarter_cliff')).toBe(
      true
    );
  });
});
