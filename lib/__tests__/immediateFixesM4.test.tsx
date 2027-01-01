import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExpenseModal,
  ExpenseRowStatusBadges,
  ExpensesClient,
  buildExpenseSavePayload,
  resolveContractorCategorySuggestion,
  type ExpenseItem,
} from '../../components/ExpensesClient';
import {
  TaxPrepClient,
  TaxPrepContractorQuickLogModal,
  TaxPrepDeductibleExpensesCard,
  TaxPrepHighVolumeExportSplit,
  TaxPrepOutboundContractorsCard,
  formatExportBytes,
  isPlanRequired403Response,
  resolveContractorDefaultDate,
} from '../../components/TaxPrepClient';

const ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function sampleExpense(over: Partial<ExpenseItem> = {}): ExpenseItem {
  return {
    id: '550e8400-e29b-41d4-a716-446655440099',
    expenseDate: '2026-08-12',
    vendor: 'Studio Contractor LLC',
    category: 'Contractors & Freelancers',
    description: 'Design sprint',
    currencyCode: 'USD',
    amount: 2400,
    tax: 0,
    isBillable: false,
    isContractorPayment: true,
    deductibility: 'yes',
    deductibleAmount: 2400,
    clientId: null,
    clientName: null,
    rebilledInvoiceId: null,
    rebilledInvoiceNumber: null,
    hasReceipt: false,
    receiptFileName: null,
    ...over,
  };
}

describe('Immediate Fixes M4 — Expenses & Tax Prep UI (R2, R3, R7a)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('R2 & R3: ExpensesClient UI, contractor switch, deductibility toggle & rebilled locking', () => {
    it('resolveContractorCategorySuggestion auto-suggests Contractors & Freelancers only on new expenses with default categories', () => {
      expect(
        resolveContractorCategorySuggestion(true, false, 'Software & Subscriptions')
      ).toBe('Contractors & Freelancers');
      expect(resolveContractorCategorySuggestion(true, false, 'Other')).toBe(
        'Contractors & Freelancers'
      );
      // User already picked a custom category -> preserve it
      expect(resolveContractorCategorySuggestion(true, false, 'Marketing & Ads')).toBe(
        'Marketing & Ads'
      );
      // Editing existing expense -> preserve existing category
      expect(
        resolveContractorCategorySuggestion(true, true, 'Software & Subscriptions')
      ).toBe('Software & Subscriptions');
      // Toggling off -> leave unchanged
      expect(
        resolveContractorCategorySuggestion(false, false, 'Contractors & Freelancers')
      ).toBe('Contractors & Freelancers');
    });

    it('ExpenseModal renders Paid to a Contractor? (1099-NEC) switch and 3-button Tax-Deductible? toggle (Yes / 50% Meals / No)', () => {
      const html = renderToStaticMarkup(
        React.createElement(ExpenseModal, {
          open: true,
          editing: null,
          modalError: null,
          formDate: '2026-08-12',
          formVendor: 'Jordan Blake',
          formAmount: '500',
          formTax: '0',
          formCurrency: 'USD',
          formCategory: 'Contractors & Freelancers',
          formDescription: '',
          formBillable: false,
          formIsContractorPayment: true,
          formDeductibility: '50_meals',
          formClientId: '',
          formReceiptFile: null,
          clients: [{ id: 'cli_1', name: 'Acme Corp' }],
          saving: false,
          onClose: vi.fn(),
          onSubmit: vi.fn(),
          onChangeDate: vi.fn(),
          onChangeVendor: vi.fn(),
          onChangeAmount: vi.fn(),
          onChangeTax: vi.fn(),
          onChangeCurrency: vi.fn(),
          onChangeCategory: vi.fn(),
          onChangeDescription: vi.fn(),
          onChangeBillable: vi.fn(),
          onToggleContractor: vi.fn(),
          onChangeDeductibility: vi.fn(),
          onChangeClientId: vi.fn(),
          onChangeReceiptFile: vi.fn(),
        })
      );

      expect(html).toContain('role="dialog"');
      expect(html).toContain('Paid to a Contractor? (1099-NEC)');
      expect(html).toContain('role="switch"');
      expect(html).toContain('aria-checked="true"');
      expect(html).toContain('Tax-Deductible?');
      expect(html).toContain('>Yes</button>');
      expect(html).toContain('>50% Meals</button>');
      expect(html).toContain('>No</button>');
      expect(html).toContain('50% counted toward deductible expenses in Tax Prep.');
    });

    it('ExpenseModal locks financial/client/billable fields on rebilled expenses while keeping 1099-NEC and Tax-Deductible? editable, and buildExpenseSavePayload omits locked fields', () => {
      const rebilled = sampleExpense({
        isBillable: true,
        clientId: 'cli_1',
        clientName: 'Acme Corp',
        rebilledInvoiceId: '550e8400-e29b-41d4-a716-446655440055',
        rebilledInvoiceNumber: 'INV-0042',
      });

      const html = renderToStaticMarkup(
        React.createElement(ExpenseModal, {
          open: true,
          editing: rebilled,
          modalError: null,
          formDate: rebilled.expenseDate,
          formVendor: rebilled.vendor,
          formAmount: String(rebilled.amount),
          formTax: String(rebilled.tax),
          formCurrency: rebilled.currencyCode,
          formCategory: rebilled.category,
          formDescription: rebilled.description,
          formBillable: true,
          formIsContractorPayment: true,
          formDeductibility: 'no',
          formClientId: 'cli_1',
          formReceiptFile: null,
          clients: [{ id: 'cli_1', name: 'Acme Corp' }],
          saving: false,
          onClose: vi.fn(),
          onSubmit: vi.fn(),
          onChangeDate: vi.fn(),
          onChangeVendor: vi.fn(),
          onChangeAmount: vi.fn(),
          onChangeTax: vi.fn(),
          onChangeCurrency: vi.fn(),
          onChangeCategory: vi.fn(),
          onChangeDescription: vi.fn(),
          onChangeBillable: vi.fn(),
          onToggleContractor: vi.fn(),
          onChangeDeductibility: vi.fn(),
          onChangeClientId: vi.fn(),
          onChangeReceiptFile: vi.fn(),
        })
      );

      expect(html).toContain('Already rebilled to INV-0042');
      // Amount, tax, currency, billable checkbox, and client select are disabled
      expect(html).toMatch(/id="exp-amount"[^>]*disabled/);
      expect(html).toMatch(/id="exp-tax"[^>]*disabled/);
      expect(html).toMatch(/id="exp-currency"[^>]*disabled/);
      expect(html).toMatch(/aria-label="Assign client"[^>]*disabled/);
      // Contractor switch and Tax-Deductible? buttons remain enabled
      expect(html).not.toMatch(/id="exp-contractor"[^>]*disabled/);
      expect(html).not.toMatch(/>Yes<\/button>[^>]*disabled/);

      const rebilledPayload = buildExpenseSavePayload({
        isEditingRebilled: true,
        expenseDate: '2026-08-12',
        vendor: ' Studio Contractor LLC ',
        category: 'Contractors & Freelancers',
        description: ' Updated note ',
        currencyCode: 'USD',
        amount: 2400,
        tax: 0,
        isBillable: true,
        isContractorPayment: false,
        deductibility: '50_meals',
        clientId: 'cli_1',
      });
      expect(rebilledPayload).toEqual({
        expenseDate: '2026-08-12',
        vendor: 'Studio Contractor LLC',
        category: 'Contractors & Freelancers',
        description: 'Updated note',
        isContractorPayment: false,
        deductibility: '50_meals',
      });
      expect(rebilledPayload).not.toHaveProperty('amount');
      expect(rebilledPayload).not.toHaveProperty('currencyCode');
      expect(rebilledPayload).not.toHaveProperty('clientId');
    });

    it('ExpenseRowStatusBadges renders 1099-NEC, 50% Meals, and Non-deductible badges cleanly', () => {
      const contractorHtml = renderToStaticMarkup(
        React.createElement(ExpenseRowStatusBadges, {
          expense: { isContractorPayment: true, deductibility: 'yes' },
        })
      );
      expect(contractorHtml).toContain('1099-NEC');
      expect(contractorHtml).not.toContain('50% Meals');
      expect(contractorHtml).not.toContain('Non-deductible');

      const mealsHtml = renderToStaticMarkup(
        React.createElement(ExpenseRowStatusBadges, {
          expense: { isContractorPayment: false, deductibility: '50_meals' },
        })
      );
      expect(mealsHtml).toContain('50% Meals');
      expect(mealsHtml).not.toContain('1099-NEC');

      const nonDeductHtml = renderToStaticMarkup(
        React.createElement(ExpenseRowStatusBadges, {
          expense: { isContractorPayment: true, deductibility: 'no' },
        })
      );
      expect(nonDeductHtml).toContain('1099-NEC');
      expect(nonDeductHtml).toContain('Non-deductible');
    });

    it('ExpensesClient supports /expenses?new=contractor preset and renders logged-out SSR cleanly', () => {
      const expSrc = readRepoFile('components/ExpensesClient.tsx');
      expect(expSrc).toContain("params.get('new') === 'contractor'");
      expect(expSrc).toContain("setFormCategory('Contractors & Freelancers')");
      expect(expSrc).toContain('setFormIsContractorPayment(true)');
      expect(expSrc).toContain("contractorPreset ? 'Contractors & Freelancers' : DEFAULT_EXPENSE_CATEGORY");
      expect(expSrc).toContain('setFormIsContractorPayment(contractorPreset)');

      const ssrHtml = renderToStaticMarkup(React.createElement(ExpensesClient));
      expect(ssrHtml).toContain('Sign in to track Expenses');
    });
  });

  describe('R2, R3 & R7a: TaxPrepClient Quick-Log Contractor, Outbound 1099-NEC, Deductible Net & Export Split', () => {
    it('TaxPrepContractorQuickLogModal renders form fields, View all in Expenses link, and differentiates 403 plan_required from 403 forbidden', () => {
      expect(
        isPlanRequired403Response(403, { error: 'plan_required' })
      ).toBe(true);
      expect(
        isPlanRequired403Response(403, { code: 'plan_required' })
      ).toBe(true);
      expect(
        isPlanRequired403Response(403, { error: 'forbidden' })
      ).toBe(false);
      expect(isPlanRequired403Response(403, {})).toBe(false);
      expect(
        isPlanRequired403Response(500, { error: 'plan_required' })
      ).toBe(false);

      const taxSrc = readRepoFile('components/TaxPrepClient.tsx');
      expect(taxSrc).toContain("body?.error === 'plan_required' || body?.code === 'plan_required'");
      expect(taxSrc).not.toContain('!json.code');

      const planRequiredHtml = renderToStaticMarkup(
        React.createElement(TaxPrepContractorQuickLogModal, {
          open: true,
          contractorDate: '2026-09-01',
          contractorVendor: 'Maya Design',
          contractorAmount: '2500',
          contractorCurrency: 'USD',
          contractorNotes: 'Q3 UX work',
          contractorSaving: false,
          contractorError: 'Logging contractor payments requires a Pro or Business plan.',
          contractorPlanRequired: true,
          onClose: vi.fn(),
          onSubmit: vi.fn(),
          onChangeDate: vi.fn(),
          onChangeVendor: vi.fn(),
          onChangeAmount: vi.fn(),
          onChangeCurrency: vi.fn(),
          onChangeNotes: vi.fn(),
        })
      );

      expect(planRequiredHtml).toContain('role="dialog"');
      expect(planRequiredHtml).toContain('Log Contractor Payment (1099-NEC)');
      expect(planRequiredHtml).toContain('href="/pricing?plan=pro"');
      expect(planRequiredHtml).toContain('Upgrade to Pro');
      expect(planRequiredHtml).toContain('href="/expenses"');
      expect(planRequiredHtml).toContain('View all in Expenses →');

      const forbiddenHtml = renderToStaticMarkup(
        React.createElement(TaxPrepContractorQuickLogModal, {
          open: true,
          contractorDate: '2026-09-01',
          contractorVendor: 'Maya Design',
          contractorAmount: '2500',
          contractorCurrency: 'USD',
          contractorNotes: 'Q3 UX work',
          contractorSaving: false,
          contractorError: 'Permission denied',
          contractorPlanRequired: false,
          onClose: vi.fn(),
          onSubmit: vi.fn(),
          onChangeDate: vi.fn(),
          onChangeVendor: vi.fn(),
          onChangeAmount: vi.fn(),
          onChangeCurrency: vi.fn(),
          onChangeNotes: vi.fn(),
        })
      );

      expect(forbiddenHtml).toContain('Permission denied');
      expect(forbiddenHtml).not.toContain('Upgrade to Pro');
      expect(forbiddenHtml).not.toContain('/pricing?plan=pro');
    });

    it('TaxPrepOutboundContractorsCard renders vendor breakdown rows with $2,000+ 1099-NEC badge and Log Contractor Payment trigger', () => {
      const html = renderToStaticMarkup(
        React.createElement(TaxPrepOutboundContractorsCard, {
          currencyCode: 'USD',
          threshold1099Label: '$2,000',
          onOpenQuickLog: vi.fn(),
          vendors: [
            {
              vendorKey: 'nova dev llc',
              vendorName: 'Nova Dev LLC',
              paymentCount: 3,
              totalPaid: 2500,
              meets1099Threshold: true,
            },
            {
              vendorKey: 'alex studio',
              vendorName: 'Alex Studio',
              paymentCount: 1,
              totalPaid: 650,
              meets1099Threshold: false,
            },
          ],
        })
      );

      expect(html).toContain('Outbound Contractor Payments (USD)');
      expect(html).toContain('Nova Dev LLC');
      expect(html).toContain('$2,000+ 1099-NEC');
      expect(html).toContain('Alex Studio');
      expect(html).toContain('Under $2,000');
      expect(html).toContain('Log Contractor Payment');
      expect(html).toContain('href="/expenses"');

      const emptyHtml = renderToStaticMarkup(
        React.createElement(TaxPrepOutboundContractorsCard, {
          currencyCode: 'USD',
          threshold1099Label: '$2,000',
          onOpenQuickLog: vi.fn(),
          vendors: [],
        })
      );
      expect(emptyHtml).toBe('');
    });

    it('TaxPrepDeductibleExpensesCard uses deductibleTotal for Estimated Net Income and displays gross logged subtitle when partial/non-deductible adjustments exist', () => {
      const adjustedHtml = renderToStaticMarkup(
        React.createElement(TaxPrepDeductibleExpensesCard, {
          currencyCode: 'USD',
          recognizedIncome: 10_000,
          basis: 'cash',
          expenseSummary: {
            currencyCode: 'USD',
            count: 3,
            total: 3000,
            deductibleTotal: 1500,
            tax: 0,
            receiptCount: 2,
          },
        })
      );

      expect(adjustedHtml).toContain('Deductible Expenses (USD)');
      expect(adjustedHtml).toContain('$1,500.00');
      expect(adjustedHtml).toContain('Gross logged: $3,000.00');
      expect(adjustedHtml).toContain('$8,500.00'); // 10,000 - 1,500
      expect(adjustedHtml).toContain('Cash collected minus expenses');

      const fullHtml = renderToStaticMarkup(
        React.createElement(TaxPrepDeductibleExpensesCard, {
          currencyCode: 'USD',
          recognizedIncome: 5000,
          basis: 'accrual',
          expenseSummary: {
            currencyCode: 'USD',
            count: 1,
            total: 1000,
            deductibleTotal: 1000,
            tax: 0,
            receiptCount: 0,
          },
        })
      );
      expect(fullHtml).toContain('$1,000.00');
      expect(fullHtml).toContain('$4,000.00');
      expect(fullHtml).not.toContain('Gross logged:');
      expect(fullHtml).toContain('Accrual income minus expenses');
    });

    it('TaxPrepHighVolumeExportSplit appears only when exceedsLimits is true and links Q1-Q4 (from/to) and Part 1/Part 2 (&part=N)', () => {
      expect(formatExportBytes(0)).toBe('0 MB');
      expect(formatExportBytes(512 * 1024)).toBe('0.5 MB');
      expect(formatExportBytes(26 * 1024 * 1024)).toBe('26.0 MB');

      const hiddenHtml = renderToStaticMarkup(
        React.createElement(TaxPrepHighVolumeExportSplit, {
          csvFormat: 'standard',
          filingProfile: 'us',
          zipHref: '/api/v1/exports/pack?taxYear=2026&regime=calendar&csvFormat=standard&profile=us',
          exportVolume: {
            invoicePdfCount: 12,
            attachmentBytes: 1024 * 1024,
            exceedsLimits: false,
            quarters: [],
            suggestedParts: [],
          },
        })
      );
      expect(hiddenHtml).toBe('');

      const mb = 1024 * 1024;
      const splitHtml = renderToStaticMarkup(
        React.createElement(TaxPrepHighVolumeExportSplit, {
          csvFormat: 'qbo',
          filingProfile: 'us',
          zipHref: '/api/v1/exports/pack?taxYear=2026&regime=calendar&csvFormat=qbo&profile=us',
          exportVolume: {
            invoicePdfCount: 125,
            attachmentBytes: 28 * mb,
            exceedsLimits: true,
            quarters: [
              { quarter: 'Q1', label: 'Q1 (Jan–Mar)', startDate: '2026-01-01', endDate: '2026-03-31', invoiceCount: 40, attachmentBytes: 10 * mb },
              { quarter: 'Q2', label: 'Q2 (Apr–Jun)', startDate: '2026-04-01', endDate: '2026-06-30', invoiceCount: 35, attachmentBytes: 8 * mb },
              { quarter: 'Q3', label: 'Q3 (Jul–Sep)', startDate: '2026-07-01', endDate: '2026-09-30', invoiceCount: 30, attachmentBytes: 6 * mb },
              { quarter: 'Q4', label: 'Q4 (Oct–Dec)', startDate: '2026-10-01', endDate: '2026-12-31', invoiceCount: 20, attachmentBytes: 4 * mb },
            ],
            suggestedParts: [
              { part: 1, label: 'Part 1', invoiceCount: 100, attachmentCount: 5, receiptCount: 2, attachmentBytes: 20 * mb, oversizedItemCount: 0 },
              { part: 2, label: 'Part 2', invoiceCount: 25, attachmentCount: 2, receiptCount: 3, attachmentBytes: 8 * mb, oversizedItemCount: 0 },
            ],
          },
        })
      );

      expect(splitHtml).toContain('High-Volume Export Split (Q1–Q4 &amp; Part 1 / Part 2)');
      expect(splitHtml).toContain('125 invoice PDFs');
      expect(splitHtml).toContain('28.0 MB');
      expect(splitHtml).toContain(
        '/api/v1/exports/pack?from=2026-01-01&amp;to=2026-03-31&amp;csvFormat=qbo&amp;profile=us'
      );
      expect(splitHtml).toContain(
        '/api/v1/exports/pack?from=2026-10-01&amp;to=2026-12-31&amp;csvFormat=qbo&amp;profile=us'
      );
      expect(splitHtml).toContain(
        '/api/v1/exports/pack?taxYear=2026&amp;regime=calendar&amp;csvFormat=qbo&amp;profile=us&amp;part=1'
      );
      expect(splitHtml).toContain(
        '/api/v1/exports/pack?taxYear=2026&amp;regime=calendar&amp;csvFormat=qbo&amp;profile=us&amp;part=2'
      );
      expect(splitHtml).toContain('40 PDFs · 10.0 MB');
      expect(splitHtml).toContain('100 PDFs · 20.0 MB');
    });

    it('resolveContractorDefaultDate returns today when inside [periodStart, periodEnd] and falls back to periodStart for out-of-range UK/AU/NZ fiscal periods', () => {
      // Inside UK 2026/27 fiscal period (2026-04-06 .. 2027-04-05)
      expect(
        resolveContractorDefaultDate({
          today: '2026-08-15',
          periodStart: '2026-04-06',
          periodEnd: '2027-04-05',
          taxYear: 2026,
          taxRegime: 'uk',
        })
      ).toBe('2026-08-15');

      // Early Jan 2026 is BEFORE UK 2026/27 start (2026-04-06) — taxYear-01-15 would be out of range!
      expect(
        resolveContractorDefaultDate({
          today: '2026-01-15',
          periodStart: '2026-04-06',
          periodEnd: '2027-04-05',
          taxYear: 2026,
          taxRegime: 'uk',
        })
      ).toBe('2026-04-06');

      // Out-of-range prior AU fiscal period (2025-07-01 .. 2026-06-30) when today is 2027-01-01
      expect(
        resolveContractorDefaultDate({
          today: '2027-01-01',
          periodStart: '2025-07-01',
          periodEnd: '2026-06-30',
          taxYear: 2025,
          taxRegime: 'au',
        })
      ).toBe('2025-07-01');

      // Fallback bounds when summary period hasn't loaded yet (NZ 2025: 2025-04-01 .. 2026-03-31)
      expect(
        resolveContractorDefaultDate({
          today: '2027-01-01',
          taxYear: 2025,
          taxRegime: 'nz',
        })
      ).toBe('2025-04-01');
    });

    it('TaxPrepClient wires quick-log POST /api/v1/expenses -> loadSummary(), preserves statutory 2026 rule, uses dynamic empty-state year button, and renders logged-out SSR cleanly', () => {
      const taxSrc = readRepoFile('components/TaxPrepClient.tsx');
      expect(taxSrc).toContain("isContractorPayment: true");
      expect(taxSrc).toContain("category: 'Contractors & Freelancers'");
      expect(taxSrc).toContain("deductibility: 'yes'");
      expect(taxSrc).toContain('loadSummary()');
      expect(taxSrc).toContain('View {maxSelectableYear - 1} Tax Year');
      expect(taxSrc).not.toContain('View 2026 Tax Year');
      expect(taxSrc).toContain('taxYear <= 2025 ? 600 : 2000');

      const ssrHtml = renderToStaticMarkup(React.createElement(TaxPrepClient));
      expect(ssrHtml).toContain('Sign in to open Tax Prep Center');
    });
  });
});
