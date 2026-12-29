import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatCurrency } from '../calculations';
import { APP_TRANSLATIONS } from '../i18n/translations';
import { computeDueDate, createBlankInvoice } from '../invoiceDefaults';
import {
  parseBuilderPrefillParams,
  parseSmartPasteText,
} from '../smartPasteParser';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { PAYMENT_TERMS_OPTIONS } from '../types';
import { HeroLiveInvoiceSheet } from '../../components/HeroLiveInvoiceSheet';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('Milestone M2: Builder, Smart Paste, Currency Disambiguation & Extension Retirement', () => {
  it('P1-4: computes due dates from Net N / Net N Days terms while keeping Smart Paste Net 30 contract', () => {
    const parsed = parseSmartPasteText('Terms: Net 30');
    expect(parsed.paymentTerms).toBe('Net 30');

    expect(computeDueDate('2026-12-01', 'Net 30')).toBe('2026-12-31');
    expect(computeDueDate('2026-12-01', 'Net 15')).toBe('2026-12-16');
    expect(computeDueDate('2026-12-01', 'Net 14')).toBe('2026-12-15');
    expect(computeDueDate('2026-12-01', 'Net 45')).toBe('2027-01-15');
    expect(computeDueDate('2026-12-01', 'Net 90')).toBe('2027-03-01');
    expect(computeDueDate('2026-12-01', 'Net 7 Days')).toBe('2026-12-08');
    expect(computeDueDate('2026-12-01', 'Custom Date')).toBe('2026-12-16');

    const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
    expect(builderSrc).toContain('normalizeSmartPastePaymentTerms');
    expect(builderSrc).toContain('computeDueDate(prev.date || localToday(), result.paymentTerms)');
    for (const days of [7, 15, 30, 60]) {
      expect(PAYMENT_TERMS_OPTIONS.some((o) => o.days === days)).toBe(true);
    }
  });

  it('parses "<qty> hours of <desc> at $<rate>" and preserves "PO-" prefix in web Smart Paste parser', () => {
    const webRes = parseSmartPasteText('PO-4821\n12 hours of UX consulting at $150/hr');
    expect(webRes.poNumber).toBe('PO-4821');
    expect(webRes.lineItems).toHaveLength(1);
    expect(webRes.lineItems[0]).toEqual({
      description: 'UX consulting',
      quantity: 12,
      unitType: 'hour',
      unitPrice: 150,
    });

    // Existing "PO #4821" syntax stays unchanged
    expect(parseSmartPasteText('PO #4821').poNumber).toBe('4821');
  });

  it('P1-5 & Gap-1: HeroLiveInvoiceSheet forwards sp_from, sp_template, sp_items and builder replaces untouched $100 starter row', () => {
    const html = renderToStaticMarkup(React.createElement(HeroLiveInvoiceSheet));
    expect(html).toContain('sp_from=Northwind+Design+Studio');
    expect(html).toContain('sp_template=minimal');
    expect(html).toContain('sp_items=');

    const hrefMatch = /href="(\/builder\?[^"]+)"/.exec(html);
    expect(hrefMatch).not.toBeNull();
    const rawHref = hrefMatch![1].replace(/&amp;/g, '&');
    const url = new URL(rawHref, 'https://www.egretbill.com');
    const parsed = parseBuilderPrefillParams(url.searchParams);

    expect(parsed).not.toBeNull();
    expect(parsed?.fromName).toBe('Northwind Design Studio');
    expect(parsed?.templateStyle).toBe('minimal');
    expect(parsed?.clientName).toBe('Alder & Birch Builders');
    expect(parsed?.lineItems).toHaveLength(2);
    expect(parsed?.lineItems[0]).toMatchObject({
      description: 'Brand & Website Architecture',
      quantity: 1,
      unitPrice: 3200,
    });
    expect(parsed?.lineItems[1]).toMatchObject({
      description: 'Print Collateral & Spec Sheet',
      quantity: 10,
      unitPrice: 105,
    });

    // Reject invalid template and cap sp_items at 25 items
    const manyItems = Array.from({ length: 30 }, (_, idx) => ({
      description: `Item ${idx + 1}`,
      quantity: 1,
      unitPrice: 10,
    }));
    const capped = parseBuilderPrefillParams(
      new URLSearchParams({
        sp_template: 'not-a-template',
        sp_items: JSON.stringify(manyItems),
        sp_secondary_tax: '9.975',
        sp_secondary_label: 'QST',
      })
    );
    expect(capped?.templateStyle).toBeUndefined();
    expect(capped?.lineItems).toHaveLength(25);
    expect(capped?.secondaryTaxRate).toBe(9.975);
    expect(capped?.secondaryTaxLabel).toBe('QST');

    // Default starter row from createBlankInvoice({ withSampleItem: true }) matches builder's isPlaceholderOnly guard
    const starter = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-0001', {
      withSampleItem: true,
    });
    expect(starter.lineItems).toHaveLength(1);
    expect(starter.lineItems[0]).toMatchObject({
      description: 'Professional Services',
      quantity: 1,
      unitPrice: 100,
      discount: 0,
    });
    expect(starter.clientName).toBe('');

    const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
    expect(builderSrc).toContain("firstItem.description.trim() === 'Professional Services'");
    expect(builderSrc).toContain("key.startsWith('sp_')");
  });

  it('disambiguates CAD/AUD/NZD dollar symbols and prefixes SEK/DKK/NOK ISO codes in formatCurrency', () => {
    expect(formatCurrency(1234.5, 'CAD', 'CA$')).toContain('CA$');
    expect(formatCurrency(1234.5, 'AUD', 'A$')).toContain('A$');
    expect(formatCurrency(1234.5, 'NZD', 'NZ$')).toContain('NZ$');

    for (const code of ['SEK', 'DKK', 'NOK'] as const) {
      const formatted = formatCurrency(1234.5, code, 'kr');
      expect(formatted.startsWith(`${code} `)).toBe(true);
      expect(formatted).toMatch(/kr/);
    }
  });

  it('clarifies Primary Tax / Tax #1 label, adds mobile scroll fade cues, and lazy-loads heavy modals via next/dynamic', () => {
    expect(APP_TRANSLATIONS.en.lblTaxRate).toContain('Primary Tax');
    expect(APP_TRANSLATIONS.en.lblTaxRate).toContain('Tax #1');
    expect(APP_TRANSLATIONS.en.lblSecondaryTaxLabel).toBe('Tax #2 Label');

    const builderSrc = readRepoFile('components/InvoiceBuilder.tsx');
    expect(builderSrc).toContain("import dynamic from 'next/dynamic'");
    expect(builderSrc).toContain('data-fade-right=');
    for (const modalName of [
      'SmartPasteModal',
      'SendInvoiceModal',
      'PaymentsAndCreditsDrawer',
      'RecurringScheduleModal',
    ]) {
      expect(builderSrc).toMatch(new RegExp(`const\\s+${modalName}\\s*=\\s*dynamic\\(`));
    }
    expect(builderSrc).toContain('{showSendModal && (');
    expect(builderSrc).toContain('{showSmartPasteModal && (');
    expect(builderSrc).toContain('{showPaymentsDrawer && (');
    expect(builderSrc).toContain('{showRecurringModal && (');
  });

  it('retires Chrome Extension artifacts and scrubs public/machine-readable references', () => {
    expect(existsSync(path.join(REPO_ROOT, 'extensions/chrome-quick-invoice'))).toBe(false);
    expect(existsSync(path.join(REPO_ROOT, 'scripts/build-extension-zip.mjs'))).toBe(false);
    for (const rel of [
      'app/privacy/page.tsx',
      'app/llms.txt/route.ts',
      'app/llms-full.txt/route.ts',
      'app/pricing.md/route.ts',
    ]) {
      const content = readRepoFile(rel);
      expect(content, rel).not.toMatch(/Chrome Extension|chrome-extension|Quick Invoice|chrome\.storage/i);
    }
    expect(readRepoFile('components/InvoiceBuilder.tsx')).not.toContain('Quick Extension');
  });
});
