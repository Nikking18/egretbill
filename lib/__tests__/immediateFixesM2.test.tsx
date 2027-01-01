import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeOrderModal } from '../../components/ChangeOrderModal';
import { InvoiceBuilder } from '../../components/InvoiceBuilder';
import { SavedInvoices } from '../../components/SavedInvoices';
import {
  XRechnungChecklistModal,
  evaluateXRechnungChecklist,
} from '../../components/XRechnungChecklistModal';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import type { WorkspacePlanInfo } from '../repo/types';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import type { BusinessProfile, Client, Invoice } from '../types';

const ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

const PRO_OWNER_PLAN: WorkspacePlanInfo = {
  mode: 'cloud',
  effectivePlan: 'pro',
  subscriptionStatus: 'active',
  isTrial: false,
  trialExpired: false,
  trialEndsAt: null,
  trialDaysLeft: 0,
  hasUsedTrial: true,
  orgId: 'org_1',
  orgName: 'Northstar Contracting',
  role: 'owner',
  isAdmin: true,
  seatsPurchased: 1,
  hasActiveSubscription: true,
  hasBillingCustomer: true,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
  workspaces: [
    {
      id: 'org_1',
      name: 'Northstar Contracting',
      type: 'personal',
      plan: 'pro',
      effectivePlan: 'pro',
      role: 'owner',
      seatsPurchased: 1,
    },
  ],
  cloudLimits: null,
  user: {
    id: 'usr_1',
    email: 'owner@northstar.test',
    name: 'Samira Patel',
    image: null,
  },
};

const VIEWER_PLAN: WorkspacePlanInfo = {
  ...PRO_OWNER_PLAN,
  role: 'viewer',
  isAdmin: false,
};

function sampleInvoice(over: Partial<Invoice> = {}): Invoice {
  const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-2026-01', {
    withSampleItem: true,
    now: new Date(2026, 11, 20),
  });
  return {
    ...base,
    id: '550e8400-e29b-41d4-a716-446655440010',
    clientName: 'Acme GmbH',
    clientEmail: 'billing@acme.de',
    clientAddress: 'Friedrichstraße 100\n10117 Berlin\nGermany',
    poNumber: '04011000-12345-67',
    serviceDate: '2026-12-20',
    paymentInstructions: 'SEPA IBAN DE89 3704 0044 0532 0130 00 BIC COBADEFFXXX',
    currencyCode: 'EUR',
    currencySymbol: '€',
    status: 'Sent',
    ...over,
  };
}

function sampleGermanProfile(over: Partial<BusinessProfile> = {}): BusinessProfile {
  return {
    ...DEFAULT_BUSINESS_PROFILE,
    name: 'Muster Studio GmbH',
    ownerName: 'Lena Weber',
    email: 'hello@muster.de',
    phone: '+49 30 1234567',
    address: 'Torstraße 42\n10119 Berlin\nGermany',
    taxId: 'DE123456789',
    defaultCurrency: 'EUR',
    defaultCurrencySymbol: '€',
    ...over,
  };
}

describe('Immediate Fixes M2 — R1 Change Orders & R7b XRechnung Pre-Check UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('R1: ChangeOrderModal & Add Change Order entry points', () => {
    it('ChangeOrderModal renders nothing when closed and shows source doc #number, client, currency, and scope textarea when open', () => {
      const source = sampleInvoice({
        invoiceNumber: 'QTE-404',
        documentType: 'quote',
        clientName: 'Harbor Builders',
        currencyCode: 'CAD',
        currencySymbol: 'CA$',
      });

      const closedHtml = renderToStaticMarkup(
        React.createElement(ChangeOrderModal, {
          open: false,
          onClose: vi.fn(),
          sourceDoc: source,
          onApproved: vi.fn(),
        })
      );
      expect(closedHtml).toBe('');

      const openHtml = renderToStaticMarkup(
        React.createElement(ChangeOrderModal, {
          open: true,
          onClose: vi.fn(),
          sourceDoc: source,
          onApproved: vi.fn(),
        })
      );

      expect(openHtml).toContain('role="dialog"');
      expect(openHtml).toContain('aria-modal="true"');
      expect(openHtml).toContain('Add Change Order');
      expect(openHtml).toContain('#QTE-404');
      expect(openHtml).toContain('Harbor Builders');
      expect(openHtml).toContain('CAD');
      expect(openHtml).toContain('minLength="5"');
      expect(openHtml).toContain('maxLength="6000"');
      expect(openHtml).toContain('Create Change Order Draft');
    });

    it('ChangeOrderModal source implements useDialogA11y, scroll lock, 403 plan_required upgrade link, Autopilot review link, and draft approval payload', () => {
      const src = readRepoFile('components/ChangeOrderModal.tsx');
      expect(src).toContain('useDialogA11y');
      expect(src).toContain("document.body.style.overflow = 'hidden'");
      expect(src).toContain('/api/v1/invoices/${encodeURIComponent(sourceDoc.id)}/change-order');
      expect(src).toContain("plan_required");
      expect(src).toContain('/pricing?plan=pro');
      expect(src).toContain('/autopilot?tab=drafts');
      expect(src).toContain('Review in Autopilot');
      expect(src).toContain('Approve as Draft Invoice');
      expect(src).toContain('/api/v1/autopilot/drafts/${encodeURIComponent(result.draft.id)}/approve');
      expect(src).toContain('queueSendWithCancelWindow: false');
      expect(src).toMatch(/useDialogA11y\(open,\s*handleSafeClose,\s*dialogRef\)/);
      expect(src).toMatch(/if\s*\(!submitting\s*&&\s*!approving\)\s*\{\s*onClose\(\);/);
    });

    it('SavedInvoices exposes a directly visible Add Change Order button on saved non-voided, non-Cancelled Quotes, Estimates, and Invoices (desktop & mobile) and hides it for invalid/read-only docs', () => {
      const quote = sampleInvoice({
        id: '550e8400-e29b-41d4-a716-446655440001',
        invoiceNumber: 'QTE-101',
        documentType: 'quote',
        status: 'Sent',
      });
      const estimate = sampleInvoice({
        id: '550e8400-e29b-41d4-a716-446655440002',
        invoiceNumber: 'EST-102',
        documentType: 'estimate',
        status: 'Draft',
      });
      const invoice = sampleInvoice({
        id: '550e8400-e29b-41d4-a716-446655440003',
        invoiceNumber: 'INV-103',
        documentType: 'invoice',
        status: 'Sent',
      });
      const cancelled = sampleInvoice({
        id: '550e8400-e29b-41d4-a716-446655440004',
        invoiceNumber: 'INV-104',
        documentType: 'invoice',
        status: 'Cancelled',
      });
      const voided = sampleInvoice({
        id: '550e8400-e29b-41d4-a716-446655440005',
        invoiceNumber: 'INV-105',
        documentType: 'invoice',
        status: 'Sent',
        voidedAt: '2026-12-21T00:00:00.000Z',
      });

      const html = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(SavedInvoices, {
            invoices: [quote, estimate, invoice, cancelled, voided],
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            mode: 'cloud',
            planInfo: PRO_OWNER_PLAN,
            onOpenInvoice: vi.fn(),
            onDuplicateInvoice: vi.fn(async () => ({})),
            onMarkAsPaid: vi.fn(async () => {}),
            onDeleteInvoice: vi.fn(async () => {}),
            onRefreshInvoices: vi.fn(async () => {}),
            onCreateNewClick: vi.fn(),
          })
        )
      );

      // 3 eligible docs × 2 viewports (desktop table + mobile card) = 6 exact buttons
      expect(html).toContain('aria-label="Add Change Order for QTE-101"');
      expect(html).toContain('aria-label="Add Change Order for EST-102"');
      expect(html).toContain('aria-label="Add Change Order for INV-103"');
      expect(html).not.toContain('aria-label="Add Change Order for INV-104"');
      expect(html).not.toContain('aria-label="Add Change Order for INV-105"');
      const renderedButtons = html.match(/<button\b[^>]*aria-label="Add Change Order for [^"]+"[^>]*>/g) ?? [];
      expect(renderedButtons).toHaveLength(6);

      // Read-only viewer should not see Add Change Order
      const viewerHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(SavedInvoices, {
            invoices: [quote, estimate, invoice],
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            mode: 'cloud',
            planInfo: VIEWER_PLAN,
            onOpenInvoice: vi.fn(),
            onDuplicateInvoice: vi.fn(async () => ({})),
            onMarkAsPaid: vi.fn(async () => {}),
            onDeleteInvoice: vi.fn(async () => {}),
            onCreateNewClick: vi.fn(),
          })
        )
      );
      expect(viewerHtml).not.toContain('Add Change Order');

      // Guest mode should not see Add Change Order
      const guestHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(SavedInvoices, {
            invoices: [quote],
            businessProfile: DEFAULT_BUSINESS_PROFILE,
            mode: 'guest',
            onOpenInvoice: vi.fn(),
            onDuplicateInvoice: vi.fn(async () => ({})),
            onMarkAsPaid: vi.fn(async () => {}),
            onDeleteInvoice: vi.fn(async () => {}),
            onCreateNewClick: vi.fn(),
          })
        )
      );
      expect(guestHtml).not.toContain('Add Change Order');

      const savedSrc = readRepoFile('components/SavedInvoices.tsx');
      expect(savedSrc).toContain('onRefreshInvoices?.()');
      expect(savedSrc).toContain('onOpenInvoice(createdInvoice)');
    });

    it('InvoiceBuilder renders Add Change Order in Receivables & Actions bar for saved cloud docs and hides it when Cancelled, voided, or guest', () => {
      const renderBuilder = (
        inv: Invoice,
        opts: { mode?: 'cloud' | 'guest'; planInfo?: WorkspacePlanInfo } = {}
      ) =>
        renderToStaticMarkup(
          React.createElement(
            LanguageProvider,
            null,
            React.createElement(InvoiceBuilder, {
              initialInvoice: inv,
              businessProfile: DEFAULT_BUSINESS_PROFILE,
              clients: [],
              items: [],
              mode: opts.mode ?? 'cloud',
              planInfo: opts.planInfo ?? PRO_OWNER_PLAN,
              onSaveInvoice: vi.fn(async (next: Invoice) => next),
              onSaveClient: vi.fn(async (c: Client) => c),
              onNewInvoice: vi.fn(),
            })
          )
        );

      const savedInvoiceHtml = renderBuilder(sampleInvoice({ documentType: 'invoice' }));
      expect(savedInvoiceHtml).toContain('Receivables &amp; Actions');
      expect(savedInvoiceHtml).toContain('Add Change Order');

      const savedQuoteHtml = renderBuilder(sampleInvoice({ documentType: 'quote' }));
      expect(savedQuoteHtml).toContain('Add Change Order');

      const cancelledHtml = renderBuilder(sampleInvoice({ status: 'Cancelled' }));
      expect(cancelledHtml).not.toContain('Add Change Order');

      const voidedHtml = renderBuilder(
        sampleInvoice({ voidedAt: '2026-12-22T00:00:00.000Z' })
      );
      expect(voidedHtml).not.toContain('Add Change Order');

      const viewerHtml = renderBuilder(sampleInvoice(), { planInfo: VIEWER_PLAN });
      expect(viewerHtml).not.toContain('Add Change Order');

      const guestHtml = renderBuilder(sampleInvoice({ id: 'local-1' }), { mode: 'guest' });
      expect(guestHtml).not.toContain('Add Change Order');

      const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
      expect(builderSrc).toContain('clearCloudWorkspaceCache()');
      expect(builderSrc).toContain("'/builder?edit=' + encodeURIComponent(createdInvoice.id)");
    });
  });

  describe('R7b: German XRechnung 3.0 Draft Pre-Check', () => {
    it('evaluateXRechnungChecklist passes all 3 checks when seller, buyer/Leitweg-ID, IBAN, serviceDate, and single-rate VAT are valid', () => {
      const report = evaluateXRechnungChecklist(sampleInvoice(), sampleGermanProfile());
      expect(report.allPassed).toBe(true);
      expect(report.passedCount).toBe(3);
      expect(report.ibanDetected).toBe('DE89370400440532013000');
      expect(report.hasSecondaryTaxWarning).toBe(false);
      expect(report.checks.every((c) => c.passed)).toBe(true);
    });

    it('evaluateXRechnungChecklist flags missing seller phone/email (BR-DE-6/7), Tax ID (BT-31), missing Leitweg-ID (BT-10), truncated/invalid IBAN / BT-72, and secondaryTaxRate > 0 (BR-S-08)', () => {
      const missingPhoneReport = evaluateXRechnungChecklist(
        sampleInvoice(),
        sampleGermanProfile({ phone: '' })
      );
      expect(missingPhoneReport.checks[0].passed).toBe(false);
      expect(missingPhoneReport.checks[0].details.join(' ')).toContain('phone');
      expect(missingPhoneReport.checks[0].details.join(' ')).toContain('BR-DE-6');

      const missingEmailReport = evaluateXRechnungChecklist(
        sampleInvoice(),
        sampleGermanProfile({ email: '' })
      );
      expect(missingEmailReport.checks[0].passed).toBe(false);
      expect(missingEmailReport.checks[0].details.join(' ')).toContain('email');
      expect(missingEmailReport.checks[0].details.join(' ')).toContain('BR-DE-7');

      const truncatedIbanReport = evaluateXRechnungChecklist(
        sampleInvoice({ paymentInstructions: 'SEPA IBAN DE89 3704 0044 0532' }),
        sampleGermanProfile()
      );
      expect(truncatedIbanReport.ibanDetected).toBeNull();
      expect(truncatedIbanReport.checks[2].passed).toBe(false);
      expect(truncatedIbanReport.checks[2].details.join(' ')).toContain('IBAN');

      const badChecksumIbanReport = evaluateXRechnungChecklist(
        sampleInvoice({ paymentInstructions: 'SEPA IBAN DE00 3704 0044 0532 0130 00' }),
        sampleGermanProfile()
      );
      expect(badChecksumIbanReport.ibanDetected).toBeNull();
      expect(badChecksumIbanReport.checks[2].passed).toBe(false);

      const report = evaluateXRechnungChecklist(
        sampleInvoice({
          clientAddress: '',
          poNumber: '',
          serviceDate: '',
          paymentInstructions: 'Pay via bank transfer',
          secondaryTaxRate: 9.975,
        }),
        sampleGermanProfile({ taxId: '', address: '', phone: '', email: '' })
      );

      expect(report.allPassed).toBe(false);
      expect(report.passedCount).toBe(0);
      expect(report.hasSecondaryTaxWarning).toBe(true);

      const [sellerCheck, buyerCheck, sepaCheck] = report.checks;
      expect(sellerCheck.passed).toBe(false);
      expect(sellerCheck.details.join(' ')).toContain('Tax ID');
      expect(sellerCheck.details.join(' ')).toContain('address');
      expect(sellerCheck.details.join(' ')).toContain('phone');
      expect(sellerCheck.details.join(' ')).toContain('email');

      expect(buyerCheck.passed).toBe(false);
      expect(buyerCheck.details.join(' ')).toContain('Leitweg-ID');

      expect(sepaCheck.passed).toBe(false);
      expect(sepaCheck.details.join(' ')).toContain('IBAN');
      expect(sepaCheck.details.join(' ')).toContain('BT-72');
      expect(sepaCheck.details.join(' ')).toContain('BR-S-08');
    });

    it('XRechnungChecklistModal renders green pass / amber warn badges, statutory reminder, and Download Draft XRechnung XML button', () => {
      const allPassHtml = renderToStaticMarkup(
        React.createElement(XRechnungChecklistModal, {
          open: true,
          onClose: vi.fn(),
          invoice: sampleInvoice(),
          profile: sampleGermanProfile(),
        })
      );

      expect(allPassHtml).toContain('role="dialog"');
      expect(allPassHtml).toContain('German XRechnung 3.0 Draft Pre-Check');
      expect(allPassHtml).toContain('3/3');
      expect(allPassHtml).toContain('Seller Identity, Contact &amp; Tax ID (BT-41 / BT-31)');
      expect(allPassHtml).toContain('Buyer Address &amp; Reference / Leitweg-ID (BT-10)');
      expect(allPassHtml).toContain('SEPA IBAN, Supply Date (BT-72) &amp; VAT Rule');
      expect(allPassHtml).toContain('Download Draft XRechnung XML');
      expect(allPassHtml).toContain('KoSIT');
      expect(allPassHtml).toContain('bg-emerald-50');

      const warnHtml = renderToStaticMarkup(
        React.createElement(XRechnungChecklistModal, {
          open: true,
          onClose: vi.fn(),
          invoice: sampleInvoice({ poNumber: '', secondaryTaxRate: 5 }),
          profile: sampleGermanProfile({ taxId: '' }),
        })
      );
      expect(warnHtml).toContain('0/3');
      expect(warnHtml).toContain('bg-amber-50');
      expect(warnHtml).toContain('BR-S-08');
      expect(warnHtml).toContain('Download Draft XRechnung XML');
    });

    it('InvoiceBuilder opens XRechnungChecklistModal when XRechnung XML is clicked instead of immediately calling downloadXRechnungXml', () => {
      const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
      expect(builderSrc).toContain('setShowXRechnungModal(true)');
      expect(builderSrc).toContain('<XRechnungChecklistModal');
      expect(builderSrc).not.toContain('downloadXRechnungXml(');

      const modalSrc = readRepoFile('components/XRechnungChecklistModal.tsx');
      expect(modalSrc).toContain('useDialogA11y');
      expect(modalSrc).toContain('downloadXRechnungXml(invoice, profile)');
    });
  });
});
