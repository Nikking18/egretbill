import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseBuilderPrefillParams,
  parseSmartPasteText,
} from '../smartPasteParser';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('PR #19: Smart Paste Parser & URL Pre-Fill (Chrome Extension Retired)', () => {
  it('parses contractor email headers, PO #, Canadian HST, phone, address, and line items', () => {
    const sample = `From: Mike Carter <mike@harborviewplumbing.example>
Phone: (416) 555-0194
Address: 214 Queen St W, Suite 300
Toronto, ON M5V 1Z4
PO #4821
Currency: CAD
HST 13%
Net 15

- 5 hrs @ $120/hr - Kitchen sink rough-in
- Emergency call-out - $185.00`;

    const res = parseSmartPasteText(sample);
    expect(res.clientName).toBe('Mike Carter');
    expect(res.clientEmail).toBe('mike@harborviewplumbing.example');
    expect(res.clientPhone).toBe('(416) 555-0194');
    expect(res.clientAddress).toContain('214 Queen St W');
    expect(res.clientAddress).toContain('Toronto, ON M5V 1Z4');
    expect(res.poNumber).toBe('4821');
    expect(res.currencyCode).toBe('CAD');
    expect(res.taxRate).toBe(13);
    expect(res.paymentTerms).toBe('Net 15');
    expect(res.lineItems).toHaveLength(2);
    expect(res.lineItems[0]).toMatchObject({
      description: 'Kitchen sink rough-in',
      quantity: 5,
      unitType: 'hour',
      unitPrice: 120,
    });
    expect(res.lineItems[1]).toMatchObject({
      description: 'Emergency call-out',
      quantity: 1,
      unitType: 'flat',
      unitPrice: 185,
    });
    expect(res.matchedFieldCount).toBeGreaterThanOrEqual(8);
  });

  it('parses UK GBP/VAT scope, parenthesized quantities, 3-decimal tax, and closing signature names', () => {
    const sample = `VAT 20%
Website audit: £450
Landing page copy (3 x £160)

Thanks,
Sarah Chen`;
    const res = parseSmartPasteText(sample);
    expect(res.currencyCode).toBe('GBP');
    expect(res.taxRate).toBe(20);
    expect(res.clientName).toBe('Sarah Chen');
    expect(res.lineItems).toHaveLength(2);
    expect(res.lineItems[0]).toMatchObject({ description: 'Website audit', quantity: 1, unitPrice: 450 });
    expect(res.lineItems[1]).toMatchObject({ description: 'Landing page copy', quantity: 3, unitPrice: 160 });

    const qst = parseSmartPasteText('QST 9.975%\nAdvisory: 1000 CAD');
    expect(qst.taxRate).toBe(9.975);
    expect(qst.currencyCode).toBe('CAD');

    const empty = parseSmartPasteText('   \n  ');
    expect(empty.matchedFieldCount).toBe(0);
    expect(empty.lineItems).toEqual([]);
  });

  it('sanitizes URL pre-fill params strictly and rejects invalid emails/currencies/out-of-range values', () => {
    const valid = parseBuilderPrefillParams(
      new URLSearchParams({
        sp_source: 'extension',
        sp_client: 'Apex Roofing\u0007',
        sp_email: 'ap@apex.example',
        sp_currency: 'aud',
        sp_tax: '10',
        sp_desc: 'Roof inspection',
        sp_qty: '3.5',
        sp_unit: 'hour',
        sp_rate: '140',
      })
    );
    expect(valid).not.toBeNull();
    expect(valid?.clientName).toBe('Apex Roofing');
    expect(valid?.clientEmail).toBe('ap@apex.example');
    expect(valid?.currencyCode).toBe('AUD');
    expect(valid?.taxRate).toBe(10);
    expect(valid?.lineItems[0]).toEqual({
      description: 'Roof inspection',
      quantity: 3.5,
      unitType: 'hour',
      unitPrice: 140,
    });

    const hostile = parseBuilderPrefillParams(
      new URLSearchParams({
        sp_email: 'not-an-email',
        sp_currency: 'ZZZ',
        sp_tax: '999',
      })
    );
    expect(hostile).toBeNull();
  });

  it('retires Chrome Extension files and removes Quick Invoice / chrome.storage disclosures from /privacy', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'extensions/chrome-quick-invoice'))).toBe(false);
    const privacyPage = fs.readFileSync(path.join(REPO_ROOT, 'app/privacy/page.tsx'), 'utf8');
    expect(privacyPage).not.toContain('Quick Invoice');
    expect(privacyPage).not.toContain('chrome.storage.local');
    expect(privacyPage).not.toContain('contextMenus');
  });
});
