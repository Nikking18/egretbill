import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import {
  DELETE as INVOICE_DELETE,
  GET as INVOICE_GET,
  PATCH as INVOICE_PATCH,
  PUT as INVOICE_PUT,
} from '../../app/api/v1/invoices/[id]/route';
import { POST as APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { POST as CREDITS_POST } from '../../app/api/v1/invoices/[id]/credits/route';
import { POST as PAYMENTS_POST } from '../../app/api/v1/invoices/[id]/payments/route';
import { POST as SHARE_EVENT_POST } from '../../app/api/v1/invoices/[id]/share-event/route';
import { POST as BATCH_POST } from '../../app/api/v1/invoices/batch/route';
import { POST as TAX_RATES_POST } from '../../app/api/v1/tax-rates/route';
import { PUT as TAX_RATE_PUT } from '../../app/api/v1/tax-rates/[id]/route';
import { validateXRechnungXml } from '../../scripts/validate-xrechnung.mjs';
import { calculateInvoiceTotals, calculateLineItemTotal } from '../calculations';
import { sanitizeBackupPayload } from '../invoiceDefaults';
import * as schema from '../server/db/schema';
import { withOrgScope } from '../server/db/orgScope';
import { mergeDualApprovalMetadata } from '../server/dualApproval';
import * as emailMod from '../server/email';
import { validateInvoiceStatusAndPayment } from '../server/invoiceStatus';
import { applyLateFeeToInvoice, mergeLateFeeMetadata } from '../server/lateFees';
import { isProfileCustomized, runMigrationImport } from '../server/migration';
import { toMinorUnits } from '../server/money';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import { InvoiceWriteSchema, MigrationImportSchema } from '../server/schemas';
import { encodeInvoiceWrite } from '../server/serializers';
import * as sessionMod from '../server/session';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { BusinessProfile, Invoice } from '../types';
import { buildXRechnungXml } from '../xrechnung';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

// Valid 1x1 transparent PNG
const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function baseInvoiceInput(overrides: Record<string, unknown> = {}) {
  return {
    invoiceNumber: 'INV-M1-001',
    date: '2026-06-15',
    dueDate: '2026-06-30',
    paymentTerms: 'Net 15 Days',
    status: 'Draft',
    clientName: 'QA Client',
    clientEmail: 'client@qa.test',
    clientAddress: '100 Main St',
    currencyCode: 'USD',
    currencySymbol: '$',
    lineItems: [
      {
        description: 'Consulting',
        quantity: 1,
        unitType: 'flat',
        unitPrice: 1000,
        discount: 0,
        taxable: true,
      },
    ],
    invoiceDiscountType: 'flat',
    invoiceDiscountValue: 0,
    taxRate: 0,
    shippingFee: 0,
    amountPaid: 0,
    notes: '',
    paymentInstructions: '',
    paymentLink: '',
    terms: '',
    ...overrides,
  };
}

describe('QA Sweep M1 Fixes', () => {
  let handle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it('V01-01: prefers taxRate over stale taxRatePpm in encodeInvoiceWrite & PUT /api/v1/invoices/[id]', async () => {
    const parsed = InvoiceWriteSchema.parse(
      baseInvoiceInput({ taxRate: 5, taxRatePpm: 99_750 })
    );
    const encoded = encodeInvoiceWrite(parsed, {
      defaultProfile: null,
      verifiedClientId: null,
    });
    expect(encoded.invoiceValues.taxRatePpm).toBe(50_000);
    expect(encoded.invoiceValues.taxRateBps).toBe(500);
    expect(encoded.invoiceValues.taxTotalMu).toBe(5_000);

    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v01-01@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-PPM-EDIT',
        taxRate: 9.975,
        taxRatePpm: 99_750,
      }))
    );
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { invoice: Invoice }).invoice;
    expect(created.taxRatePpm).toBe(99_750);

    // Simulate Builder edit where caller sets taxRate: 5 while carrying stale taxRatePpm
    const putRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-PPM-EDIT',
        taxRate: 5,
        taxRatePpm: created.taxRatePpm,
      })),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(putRes.status).toBe(200);
    const updated = ((await putRes.json()) as { invoice: Invoice }).invoice;
    expect(updated.taxRate).toBe(5);
    expect(updated.taxRatePpm).toBe(50_000);
    expect(updated.taxTotal).toBe(50);
  });

  it('V01-02: PUT /api/v1/tax-rates/[id] persists calculationMode updates', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v01-02@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const createRes = await TAX_RATES_POST(
      jsonReq('http://localhost:3000/api/v1/tax-rates', 'POST', {
        name: 'UK VAT',
        regionCode: 'GB',
        ratePercent: 20,
        taxType: 'standard',
        calculationMode: 'inclusive',
      })
    );
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { taxRate: { id: string; calculationMode: string } }).taxRate;
    expect(created.calculationMode).toBe('inclusive');

    const putRes = await TAX_RATE_PUT(
      jsonReq(`http://localhost:3000/api/v1/tax-rates/${created.id}`, 'PUT', {
        calculationMode: 'withholding',
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(putRes.status).toBe(200);
    const updated = ((await putRes.json()) as { taxRate: { calculationMode: string } }).taxRate;
    expect(updated.calculationMode).toBe('withholding');
  });

  it('V01-03 & V01-04: guards non-finite taxes, normalizes -0 in toMinorUnits, and aligns sub-minor line item rounding', () => {
    const infPrimary = calculateInvoiceTotals(
      [{ id: '1', description: 'Item', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true }],
      'flat',
      0,
      Infinity,
      0,
      0,
      'Draft',
      'USD',
      { taxInclusive: true, secondaryTaxRate: 0 }
    );
    expect(infPrimary.taxTotal).toBe(0);
    expect(infPrimary.secondaryTaxTotal).toBe(0);
    expect(infPrimary.grandTotal).toBe(100);

    const infSecondary = calculateInvoiceTotals(
      [{ id: '1', description: 'Item', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true }],
      'flat',
      0,
      10,
      0,
      0,
      'Draft',
      'USD',
      { taxInclusive: true, secondaryTaxRate: Infinity }
    );
    expect(infSecondary.secondaryTaxTotal).toBe(0);
    expect(infSecondary.taxTotal).toBe(9.09);

    expect(Object.is(toMinorUnits(-0, 'USD'), 0)).toBe(true);
    expect(Object.is(toMinorUnits(-0, 'JPY'), 0)).toBe(true);

    // Pre-save vs post-reload parity on sub-minor unitPrice
    expect(
      calculateLineItemTotal(
        { id: '1', description: 'Work', quantity: 3, unitType: 'hour', unitPrice: 10.005, discount: 0, taxable: true },
        'USD'
      )
    ).toBe(30.03);
    expect(
      calculateLineItemTotal(
        { id: '1', description: 'Work', quantity: 3, unitType: 'hour', unitPrice: 10.5, discount: 0, taxable: true },
        'JPY'
      )
    ).toBe(33);
  });

  it('V02-02: treats untouched Acme profile with trailing slash on website as non-customized', async () => {
    expect(
      isProfileCustomized({
        ...DEFAULT_BUSINESS_PROFILE,
        website: 'https://acmeservices.example/',
      })
    ).toBe(false);

    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v02-02@test.local', plan: 'free' });
    const parsed = MigrationImportSchema.parse({
      source: 'browser_migration',
      chunkIndex: 0,
      businessProfile: { ...DEFAULT_BUSINESS_PROFILE },
      clients: [],
      items: [],
      invoices: [],
    });
    const res = await runMigrationImport(ws, parsed);
    expect(res.imported.profile).toBe(false);
  });

  it('V03-02 & V03-03: XRechnung handles taxMode=inclusive cleanly and falls back to code 30 when SEPA lacks IBAN', () => {
    const profile: BusinessProfile = {
      ...DEFAULT_BUSINESS_PROFILE,
      name: 'Muster GmbH',
      ownerName: 'Max Mustermann',
      email: 'billing@muster.example',
      phone: '+49 30 123456',
      address: 'Friedrichstrasse 1\n10117 Berlin, Germany',
      taxId: 'DE123456789',
      defaultCurrency: 'EUR',
      defaultCurrencySymbol: '€',
      defaultInvoiceLanguage: 'de',
    };

    const inclusiveInv: Invoice = {
      id: 'xr-inc-1',
      invoiceNumber: 'RE-INC-1',
      date: '2026-12-23',
      dueDate: '2027-01-06',
      paymentTerms: 'Net 14 Days',
      status: 'Sent',
      clientName: 'Beispiel AG',
      clientAddress: 'Musterweg 12\n20095 Hamburg, Germany',
      currencyCode: 'EUR',
      currencySymbol: '€',
      lineItems: [
        { id: '1', description: 'Consulting', quantity: 1, unitType: 'flat', unitPrice: 119, discount: 0, taxable: true },
      ],
      invoiceDiscountType: 'flat',
      invoiceDiscountValue: 0,
      taxRate: 19,
      taxMode: 'inclusive',
      shippingFee: 0,
      amountPaid: 0,
      notes: '',
      paymentInstructions: 'Please pay via SEPA bank transfer.',
      terms: '',
      subtotal: 119,
      discountTotal: 0,
      taxableSubtotal: 100,
      taxTotal: 19,
      grandTotal: 119,
      balanceDue: 119,
      createdAt: '2026-12-23T00:00:00Z',
      updatedAt: '2026-12-23T00:00:00Z',
    };

    const xml = buildXRechnungXml(inclusiveInv, profile);
    expect(xml).toContain('<cbc:TaxExclusiveAmount currencyID="EUR">100.00</cbc:TaxExclusiveAmount>');
    expect(xml).toContain('<cbc:TaxAmount currencyID="EUR">19.00</cbc:TaxAmount>');
    expect(xml).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">119.00</cbc:TaxInclusiveAmount>');
    expect(xml).toContain('<cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>');
    const validation = validateXRechnungXml(xml);
    expect(validation.ok, JSON.stringify(validation.findings)).toBe(true);
  });

  it('V03-04: JSON Backup sanitize + migration preserves agreements, e-signatures, and lateFeeOptOut', async () => {
    const rawBackup = {
      version: '1.1.0',
      exportedAt: '2026-12-20T10:00:00.000Z',
      invoices: [
        {
          id: 'quote-bkp-1',
          invoiceNumber: 'QTE-BKP-1',
          documentType: 'quote',
          date: '2026-12-01',
          dueDate: '2026-12-15',
          status: 'Sent',
          clientName: 'Signed Client',
          clientAddress: '1 Oak St',
          currencyCode: 'USD',
          lineItems: [{ description: 'Design', quantity: 1, unitType: 'flat', unitPrice: 500, discount: 0, taxable: false }],
          taxRate: 0,
          shippingFee: 0,
          amountPaid: 0,
          lateFeeOptOut: true,
          agreementTitle: 'Master Scope',
          agreementBody: 'Client agrees to milestone terms.',
          agreementAcceptedAt: '2026-12-02T12:00:00.000Z',
          estimateApprovedAt: '2026-12-02T12:00:00.000Z',
          estimateApprovedBy: 'Alice Signer',
          estimateSignatureType: 'drawn',
          estimateSignatureData: TINY_PNG_DATA_URI,
          estimateSignerTitle: 'VP Ops',
        },
      ],
    };

    const sanitized = sanitizeBackupPayload(rawBackup);
    expect(sanitized.sanitized.invoices).toHaveLength(1);
    const sanInv = sanitized.sanitized.invoices[0];
    expect(sanInv.lateFeeOptOut).toBe(true);
    expect(sanInv.agreementTitle).toBe('Master Scope');
    expect(sanInv.agreementBody).toBe('Client agrees to milestone terms.');
    expect(sanInv.agreementAcceptedAt).toBe('2026-12-02T12:00:00.000Z');
    expect(sanInv.estimateApprovedBy).toBe('Alice Signer');
    expect(sanInv.estimateSignatureType).toBe('drawn');
    expect(sanInv.estimateSignatureData).toBe(TINY_PNG_DATA_URI);
    expect(sanInv.estimateSignerTitle).toBe('VP Ops');

    // Unsafe SVG signature is stripped
    const xssBackup = sanitizeBackupPayload({
      ...rawBackup,
      invoices: [
        {
          ...rawBackup.invoices[0],
          estimateSignatureData: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        },
      ],
    });
    expect(xssBackup.sanitized.invoices[0].estimateSignatureData).toBeUndefined();

    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v03-04@test.local', plan: 'pro' });
    const importPayload = MigrationImportSchema.parse({
      source: 'json_backup',
      chunkIndex: 0,
      invoices: sanitized.sanitized.invoices,
    });
    const res = await runMigrationImport(ws, importPayload);
    expect(res.imported.invoices).toBe(1);

    const [row] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.organizationId, ws.organization.id));
    expect(row.issuerSnapshot?.lateFeeOptOut).toBe(true);
    expect(row.issuerSnapshot?.agreementTitle).toBe('Master Scope');
    expect(row.issuerSnapshot?.agreementBody).toBe('Client agrees to milestone terms.');
    expect(row.issuerSnapshot?.agreementAcceptedAt).toBe('2026-12-02T12:00:00.000Z');
    expect(row.estimateApprovedBy).toBe('Alice Signer');
    expect(row.estimateSignatureType).toBe('drawn');
    expect(row.estimateSignatureData).toMatch(/^data:image\/png;base64,/);
    expect(row.estimateSignerTitle).toBe('VP Ops');
  });

  it('V06-01 & V06-02: editing agreementTitle/Body or price on approved quote invalidates signature & agreementAcceptedAt', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v06@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'QTE-AGR-1',
        documentType: 'quote',
        agreementTitle: 'Scope v1',
        agreementBody: 'Original terms.',
      }))
    );
    const created = ((await createRes.json()) as { invoice: Invoice }).invoice;

    await handle.db
      .update(schema.invoices)
      .set({
        status: 'Sent',
        estimateApprovedAt: new Date('2026-06-16T10:00:00Z'),
        estimateApprovedBy: 'Buyer Bob',
        estimateSignatureType: 'typed',
        estimateSignatureData: 'Buyer Bob',
        issuerSnapshot: {
          name: 'Co',
          ownerName: '',
          email: '',
          phone: '',
          website: '',
          address: '',
          documentType: 'quote',
          agreementTitle: 'Scope v1',
          agreementBody: 'Original terms.',
          agreementAcceptedAt: '2026-06-16T10:00:00.000Z',
        },
      })
      .where(eq(schema.invoices.id, created.id));

    const putRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'QTE-AGR-1',
        status: 'Sent',
        documentType: 'quote',
        agreementTitle: 'Scope v1',
        agreementBody: 'Rewritten contract terms!',
      })),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(putRes.status).toBe(200);
    const updated = ((await putRes.json()) as { invoice: Invoice }).invoice;
    expect(updated.estimateApprovedAt).toBeNull();
    expect(updated.estimateApprovedBy).toBeNull();
    expect(updated.agreementAcceptedAt).toBeUndefined();
  });

  it('V07-02 & V07-03: skips flat late-fee snapshot on JPY/mismatched currency, preserves discount on late fee PUT, and clears deleted late-fee snapshot', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v07@test.local', plan: 'pro' });

    const meta = mergeLateFeeMetadata(ws.organization.metadata, {
      enabled: true,
      mode: 'flat',
      value: 2500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: meta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ws,
      organization: orgUpdated,
      scoped: withOrgScope(ws.organization.id, handle.db),
    });

    // EUR and JPY invoices must NOT snapshot USD flat late fee
    const eurRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-EUR-LF',
        currencyCode: 'EUR',
        currencySymbol: '€',
        terms: 'Net 14.',
      }))
    );
    const eurInv = ((await eurRes.json()) as { invoice: Invoice }).invoice;
    expect(eurInv.lateFeeRule).toBeUndefined();
    expect(eurInv.terms).toBe('Net 14.');

    const jpyRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-JPY-LF',
        currencyCode: 'JPY',
        currencySymbol: '¥',
        terms: 'Net 14.',
      }))
    );
    const jpyInv = ((await jpyRes.json()) as { invoice: Invoice }).invoice;
    expect(jpyInv.lateFeeRule).toBeUndefined();
    expect(jpyInv.terms).toBe('Net 14.');

    // USD invoice with 10% discount + 10% tax + applied late fee line item
    const usdRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-USD-LF',
        status: 'Sent',
        currencyCode: 'USD',
        lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true }],
        invoiceDiscountType: 'percent',
        invoiceDiscountValue: 10,
        taxRate: 10,
      }))
    );
    const usdInv = ((await usdRes.json()) as { invoice: Invoice }).invoice;
    expect(usdInv.grandTotal).toBe(99);

    // Simulate late-fee line item insertion & snapshot
    const [lfLine] = await handle.db
      .insert(schema.invoiceLineItems)
      .values({
        organizationId: ws.organization.id,
        invoiceId: usdInv.id,
        position: 1,
        description: 'Late fee (7+ days overdue)',
        quantityMilli: 1000,
        unitType: 'item',
        unitPriceMu: 2500,
        discountMu: 0,
        taxable: false,
      })
      .returning();

    const [existingRow] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, usdInv.id));

    await handle.db
      .update(schema.invoices)
      .set({
        subtotalMu: 12500,
        grandTotalMu: 12400,
        balanceDueMu: 12400,
        issuerSnapshot: {
          ...(existingRow.issuerSnapshot ?? {
            name: '',
            ownerName: '',
            email: '',
            phone: '',
            website: '',
            address: '',
          }),
          lateFeeAppliedAt: '2026-07-15T12:00:00.000Z',
          lateFeeLineItemId: lfLine.id,
          lateFeeAmountMu: 2500,
        },
      })
      .where(eq(schema.invoices.id, usdInv.id));

    // Re-saving via PUT keeps discountTotal at $10 (NOT $12.50!) and grandTotal at $124
    const putKeepRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-USD-LF',
        status: 'Sent',
        lineItems: [
          { id: usdInv.lineItems[0].id, description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true },
          { id: lfLine.id, description: 'Late fee (7+ days overdue)', quantity: 1, unitType: 'item', unitPrice: 25, discount: 0, taxable: false },
        ],
        invoiceDiscountType: 'percent',
        invoiceDiscountValue: 10,
        taxRate: 10,
      })),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(putKeepRes.status).toBe(200);
    const kept = ((await putKeepRes.json()) as { invoice: Invoice }).invoice;
    expect(kept.discountTotal).toBe(10);
    expect(kept.taxTotal).toBe(9);
    expect(kept.grandTotal).toBe(124);

    // Deleting the late-fee line item clears lateFeeAppliedAt / lateFeeLineItemId / lateFeeAmountMu
    const putDelRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${usdInv.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-USD-LF',
        status: 'Sent',
        lineItems: [
          { id: usdInv.lineItems[0].id, description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: true },
        ],
        invoiceDiscountType: 'percent',
        invoiceDiscountValue: 10,
        taxRate: 10,
      })),
      { params: Promise.resolve({ id: usdInv.id }) }
    );
    expect(putDelRes.status).toBe(200);
    const deletedLf = ((await putDelRes.json()) as { invoice: Invoice }).invoice;
    expect(deletedLf.grandTotal).toBe(99);
    expect(deletedLf.lateFeeAppliedAt).toBeUndefined();
    expect(deletedLf.lateFeeAmount).toBeUndefined();
  });

  it('V08-04: DELETE /api/v1/invoices/[id] blocks deleting a Draft invoice that has payments or credit notes', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'v08-04@test.local', plan: 'pro' });
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ws);

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-DRAFT-LEDGER',
      }))
    );
    const created = ((await createRes.json()) as { invoice: Invoice }).invoice;

    await handle.db.insert(schema.payments).values({
      organizationId: ws.organization.id,
      invoiceId: created.id,
      idempotencyKey: 'pay-draft-1',
      amountMu: 20_000,
      currencyCode: 'USD',
      status: 'succeeded',
    });

    const delRes = await INVOICE_DELETE(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'DELETE'),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(delRes.status).toBe(409);

    const getRes = await INVOICE_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${created.id}`),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(getRes.status).toBe(200);
  });

  it('V11-03, V14-01, V14-03: enforces Dual Approval across share-event, batch send, and CAD approve', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'owner@dual.test', plan: 'business' });

    // Set CAD default profile + dual approval without explicit policy currencyCode
    const [profileRow] = await handle.db
      .select()
      .from(schema.businessProfiles)
      .where(eq(schema.businessProfiles.organizationId, ws.organization.id));
    if (profileRow) {
      await handle.db
        .update(schema.businessProfiles)
        .set({ defaultCurrency: 'CAD', defaultCurrencySymbol: 'CA$', emailVerified: true })
        .where(eq(schema.businessProfiles.id, profileRow.id));
    }

    const daMeta = mergeDualApprovalMetadata(ws.organization.metadata, {
      enabled: true,
      thresholdMu: 100_000, // CA$1,000.00
      requireDifferentApprover: true,
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: daMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));

    const ownerCtx = {
      ...ws,
      organization: orgUpdated,
      scoped: withOrgScope(ws.organization.id, handle.db),
    };

    // Add teammate approver
    const [approverUser] = await handle.db
      .insert(schema.user)
      .values({
        id: 'usr_approver_m1',
        name: 'Teammate Approver',
        email: 'approver@dual.test',
        emailVerified: true,
      })
      .returning();
    await handle.db.insert(schema.member).values({
      id: 'mem_approver_m1',
      organizationId: ws.organization.id,
      userId: approverUser.id,
      role: 'approver',
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ownerCtx);
    vi.spyOn(emailMod, 'sendInvoiceEmail').mockResolvedValue({ id: 'resend-msg-1' });

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-DA-CAD',
        currencyCode: 'CAD',
        currencySymbol: 'CA$',
        lineItems: [{ description: 'Big Project', quantity: 1, unitType: 'flat', unitPrice: 2000, discount: 0, taxable: false }],
      }))
    );
    const inv = ((await createRes.json()) as { invoice: Invoice }).invoice;

    // V14-03: creator self-approval on CAD invoice blocked (403)
    const selfApproveRes = await APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/approve`, 'POST', {}),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(selfApproveRes.status).toBe(403);

    // V11-03: share-event blocked (403) before teammate approval
    const blockedShareRes = await SHARE_EVENT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/share-event`, 'POST', {
        channel: 'link',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(blockedShareRes.status).toBe(403);

    // V14-01: batch send fails unapproved invoice with dual_approval_required
    const blockedBatchRes = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'send',
        invoiceIds: [inv.id],
      })
    );
    expect(blockedBatchRes.status).toBe(200);
    const blockedBatch = (await blockedBatchRes.json()) as {
      succeeded: string[];
      failed: Array<{ id: string; reason: string }>;
    };
    expect(blockedBatch.succeeded).toEqual([]);
    expect(blockedBatch.failed).toEqual([{ id: inv.id, reason: 'dual_approval_required' }]);

    // Teammate approves -> share-event & batch send now succeed
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ownerCtx,
      user: {
        id: approverUser.id,
        email: approverUser.email,
        emailVerified: true,
        name: approverUser.name,
        image: null,
        trialClaimedAt: null,
      },
      role: 'approver',
    });
    const approveRes = await APPROVE_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/approve`, 'POST', {
        note: 'Approved',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(approveRes.status).toBe(200);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(ownerCtx);
    const shareOk = await SHARE_EVENT_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${inv.id}/share-event`, 'POST', {
        channel: 'link',
      }),
      { params: Promise.resolve({ id: inv.id }) }
    );
    expect(shareOk.status).toBe(200);

    const batchOk = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'send',
        invoiceIds: [inv.id],
      })
    );
    expect(batchOk.status).toBe(200);
    const batchOkBody = (await batchOk.json()) as { succeeded: string[]; failed: unknown[] };
    expect(batchOkBody.succeeded).toEqual([inv.id]);
    expect(batchOkBody.failed).toEqual([]);
  });

  it('V20-1: rejects control characters and CRLF line breaks in InvoiceWriteSchema.invoiceNumber', () => {
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ invoiceNumber: 'INV-1\r\nBcc: evil@test.com' }))
        .success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ invoiceNumber: 'INV-1\nHeader: x' })).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ invoiceNumber: 'INV-1\tTab' })).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ invoiceNumber: 'INV-1\u0000Nul' })).success
    ).toBe(false);
    expect(
      InvoiceWriteSchema.safeParse(baseInvoiceInput({ invoiceNumber: 'INV-2026-001' })).success
    ).toBe(true);
  });

  it('Gate 2 Probe 1A: preserves active late fee exclusion from withholding across validateInvoiceStatusAndPayment, PUT, and PATCH', async () => {
    // Unit check: $100 subtotal + 10% withholding ($10) + $25 active late fee => $115 net payable
    const validated = validateInvoiceStatusAndPayment({
      currentStatus: 'Overdue',
      requestedStatus: 'Overdue',
      grandTotalMu: 12_500,
      withholdingRateBps: 1000,
      activeLateFeeMu: 2500,
      currentAmountPaidMu: 0,
    });
    expect(validated.balanceDueMu).toBe(11_500);

    const validatedPaid = validateInvoiceStatusAndPayment({
      currentStatus: 'Overdue',
      requestedStatus: 'Paid',
      grandTotalMu: 12_500,
      withholdingRateBps: 1000,
      activeLateFeeMu: 2500,
      currentAmountPaidMu: 0,
      requestedAmountPaidMu: 11_500,
    });
    expect(validatedPaid.status).toBe('Paid');
    expect(validatedPaid.amountPaidMu).toBe(11_500);
    expect(validatedPaid.balanceDueMu).toBe(0);

    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'g2-probe1a@test.local', plan: 'pro' });
    const lfMeta = mergeLateFeeMetadata(ws.organization.metadata, {
      enabled: true,
      mode: 'flat',
      value: 2500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: lfMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ws,
      organization: orgUpdated,
      scoped: withOrgScope(ws.organization.id, handle.db),
    });

    const createRes = await INVOICES_POST(
      jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
        invoiceNumber: 'INV-G2-1A',
        status: 'Sent',
        date: '2026-06-01',
        dueDate: '2026-06-10',
        withholdingRateBps: 1000,
        lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: false }],
      }))
    );
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { invoice: Invoice }).invoice;
    expect(created.netPayable).toBe(90);

    const applied = await applyLateFeeToInvoice(
      handle.db,
      ws.organization.id,
      created.id,
      new Date('2026-06-20T12:00:00Z')
    );
    expect(applied).toMatchObject({ applied: true, feeMu: 2500 });

    const getRes = await INVOICE_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${created.id}`),
      { params: Promise.resolve({ id: created.id }) }
    );
    const afterFee = ((await getRes.json()) as { invoice: Invoice }).invoice;
    expect(afterFee.netPayable).toBe(115);
    expect(afterFee.balanceDue).toBe(115);

    // PATCH without ledger rows must preserve $115 balanceDue
    const patchRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PATCH', {
        status: 'Overdue',
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(patchRes.status).toBe(200);
    const patched = ((await patchRes.json()) as { invoice: Invoice }).invoice;
    expect(patched.balanceDue).toBe(115);

    // PUT preserving late-fee line item must preserve $115 balanceDue
    const putRes = await INVOICE_PUT(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PUT', baseInvoiceInput({
        invoiceNumber: 'INV-G2-1A',
        status: 'Overdue',
        date: '2026-06-01',
        dueDate: '2026-06-10',
        withholdingRateBps: 1000,
        lineItems: afterFee.lineItems.map((li) => ({
          id: li.id,
          description: li.description,
          quantity: li.quantity,
          unitType: li.unitType,
          unitPrice: li.unitPrice,
          discount: li.discount,
          taxable: li.taxable,
        })),
        notes: 'Updated note',
      })),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(putRes.status).toBe(200);
    const putBody = ((await putRes.json()) as { invoice: Invoice }).invoice;
    expect(putBody.balanceDue).toBe(115);
    expect(putBody.netPayable).toBe(115);

    // PATCH status='Paid' settles exact $115
    const patchPaidRes = await INVOICE_PATCH(
      jsonReq(`http://localhost:3000/api/v1/invoices/${created.id}`, 'PATCH', {
        status: 'Paid',
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    expect(patchPaidRes.status).toBe(200);
    const patchPaid = ((await patchPaidRes.json()) as { invoice: Invoice }).invoice;
    expect(patchPaid.status).toBe('Paid');
    expect(patchPaid.amountPaid).toBe(115);
    expect(patchPaid.balanceDue).toBe(0);
  });

  it('Gate 2 Probe 1B: settles full payment ($115), credit note, and batch mark_paid cleanly on withholding + active late fee', async () => {
    handle = await createTestDb();
    const ws = await seedWorkspace(handle.db, { email: 'g2-probe1b@test.local', plan: 'pro' });
    const lfMeta = mergeLateFeeMetadata(ws.organization.metadata, {
      enabled: true,
      mode: 'flat',
      value: 2500,
      graceDays: 7,
      label: 'Late fee',
      currencyCode: 'USD',
    });
    await handle.db
      .update(schema.organization)
      .set({ metadata: lfMeta })
      .where(eq(schema.organization.id, ws.organization.id));

    const [orgUpdated] = await handle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, ws.organization.id));

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
      ...ws,
      organization: orgUpdated,
      scoped: withOrgScope(ws.organization.id, handle.db),
    });

    const makeWithholdingInv = async (num: string) => {
      const res = await INVOICES_POST(
        jsonReq('http://localhost:3000/api/v1/invoices', 'POST', baseInvoiceInput({
          invoiceNumber: num,
          status: 'Sent',
          date: '2026-06-01',
          dueDate: '2026-06-10',
          withholdingRateBps: 1000,
          lineItems: [{ description: 'Work', quantity: 1, unitType: 'flat', unitPrice: 100, discount: 0, taxable: false }],
        }))
      );
      const inv = ((await res.json()) as { invoice: Invoice }).invoice;
      const app = await applyLateFeeToInvoice(
        handle!.db,
        ws.organization.id,
        inv.id,
        new Date('2026-06-20T12:00:00Z')
      );
      expect(app).toMatchObject({ applied: true, feeMu: 2500 });
      return inv.id;
    };

    // 1. Full $115 payment via POST /payments returns 201 and settles balanceDue to 0
    const payInvId = await makeWithholdingInv('INV-G2-PAY');
    const payRes = await PAYMENTS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${payInvId}/payments`, 'POST', {
        amount: 115,
        method: 'bank_transfer',
        sendReceipt: false,
      }),
      { params: Promise.resolve({ id: payInvId }) }
    );
    expect(payRes.status).toBe(201);
    const payBody = (await payRes.json()) as { invoice: Invoice };
    expect(payBody.invoice.status).toBe('Paid');
    expect(payBody.invoice.amountPaid).toBe(115);
    expect(payBody.invoice.balanceDue).toBe(0);

    // 2. Full $115 credit note via POST /credits returns 201 and settles balanceDue to 0
    const cnInvId = await makeWithholdingInv('INV-G2-CN');
    const cnRes = await CREDITS_POST(
      jsonReq(`http://localhost:3000/api/v1/invoices/${cnInvId}/credits`, 'POST', {
        amount: 115,
        reason: 'Goodwill write-off',
      }),
      { params: Promise.resolve({ id: cnInvId }) }
    );
    expect(cnRes.status).toBe(201);
    const cnBody = (await cnRes.json()) as { invoice: Invoice };
    expect(cnBody.invoice.status).toBe('Paid');
    expect(cnBody.invoice.amountPaid).toBe(115);
    expect(cnBody.invoice.balanceDue).toBe(0);

    // 3. Batch mark_paid settles exact $115
    const batchInvId = await makeWithholdingInv('INV-G2-BATCH');
    const batchRes = await BATCH_POST(
      jsonReq('http://localhost:3000/api/v1/invoices/batch', 'POST', {
        action: 'mark_paid',
        invoiceIds: [batchInvId],
      })
    );
    expect(batchRes.status).toBe(200);
    const batchGet = await INVOICE_GET(
      new Request(`http://localhost:3000/api/v1/invoices/${batchInvId}`),
      { params: Promise.resolve({ id: batchInvId }) }
    );
    const batchInv = ((await batchGet.json()) as { invoice: Invoice }).invoice;
    expect(batchInv.status).toBe('Paid');
    expect(batchInv.amountPaid).toBe(115);
    expect(batchInv.balanceDue).toBe(0);
  });
});
