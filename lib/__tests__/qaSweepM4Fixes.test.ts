import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as PDF_POST } from '../../app/api/pdf/route';
import { GET as PUBLIC_INVOICE_PDF_GET } from '../../app/i/[token]/pdf/route';
import PublicInvoicePage from '../../app/i/[token]/page';
import PublicStatementPage from '../../app/s/[token]/page';
import NotFoundPage from '../../app/not-found';
import ErrorPage from '../../app/error';
import GlobalError from '../../app/global-error';
import { ClientManagement } from '../../components/ClientManagement';
import { EstimateAgreementPanel } from '../../components/EstimateAgreementPanel';
import { ItemLibrary } from '../../components/ItemLibrary';
import { PaymentFeeCalculator } from '../../components/PaymentFeeCalculator';
import { SendInvoiceModal } from '../../components/SendInvoiceModal';
import { UpgradeModal } from '../../components/UpgradeModal';
import { ClassicTemplate } from '../../components/templates/ClassicTemplate';
import { ModernTemplate } from '../../components/templates/ModernTemplate';
import { MinimalTemplate } from '../../components/templates/MinimalTemplate';
import { CompactTemplate } from '../../components/templates/CompactTemplate';
import { BoldTemplate } from '../../components/templates/BoldTemplate';
import * as calculationsMod from '../calculations';
import { LanguageProvider } from '../i18n/LanguageContext';
import { createBlankInvoice } from '../invoiceDefaults';
import { clearAllAppData } from '../db';
import { clearLocalBrowserData } from '../localDataDetect';
import { InvoiceDocument } from '../pdf/InvoiceDocument';
import { renderPaymentReceiptPdf } from '../pdf/ReceiptDocument';
import { policyFor, renderInvoicePdf, renderStatementPdf, renderTaxSummaryPdf } from '../pdf/render';
import { MemoryQuotaStore, setQuotaStore } from '../server/quota';
import * as schema from '../server/db/schema';
import { loadPublicStatementByToken } from '../server/statements';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function decompressPdfStreams(buf: Buffer): string {
  const raw = buf.toString('latin1');
  let out = raw;
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    try {
      out += '\n' + inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      /* stream not flate-compressed */
    }
  }
  return out;
}

describe('M4 QA Sweep Fixes', () => {
  describe('V03-01 & V06-03: PDF Unicode/CJK/Arabic/Hebrew Fonts & Quote/Estimate Page 2 Header', () => {
    it('renders Invoice PDF with Japanese CJK, Arabic, Hebrew, Euro/GBP/INR/JPY, and German/French accents without missing glyphs', async () => {
      const inv = createBlankInvoice(
        {
          ...DEFAULT_BUSINESS_PROFILE,
          name: 'Studio 株式会社 أحمد דוד',
          defaultCurrency: 'EUR',
          defaultCurrencySymbol: '€',
        },
        'INV-UNI-01',
        { withSampleItem: false, now: new Date(2026, 11, 20) }
      );
      inv.clientName = 'أحمد דוד 日本語請求書 ÄÖÜßéàç';
      inv.notes = 'Currencies: €100 £200 ₹300 ¥400';
      inv.lineItems = [
        {
          id: 'l1',
          description: '日本語請求書 · تصميم أحمد · שירות דוד · ÄÖÜßéàç',
          quantity: 1,
          unitType: 'flat',
          unitPrice: 1200,
          discount: 0,
          taxable: true,
        },
      ];

      const pdf = await renderInvoicePdf(inv, DEFAULT_BUSINESS_PROFILE, policyFor('pro'));
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');

      const decompressed = decompressPdfStreams(pdf);
      // Verify all bundled fallback font families are embedded in the PDF
      expect(decompressed).toMatch(/NotoSans/);
      expect(decompressed).toMatch(/NotoSansArabic/);
      expect(decompressed).toMatch(/NotoSansHebrew/);
      expect(decompressed).toMatch(/MPLUS1p/);

      // Verify CMap entries exist for Japanese (U+65E5 日, U+672C 本, U+8A9E 語), Arabic (U+0623 أ), Hebrew (U+05D3 ד), and Rupee (U+20B9 ₹)
      expect(decompressed).toMatch(/<65E5>/i);
      expect(decompressed).toMatch(/<672C>/i);
      expect(decompressed).toMatch(/<8A9E>/i);
      expect(decompressed).toMatch(/<0623>/i);
      expect(decompressed).toMatch(/<05D3>/i);
      expect(decompressed).toMatch(/<20B9>/i);
    });

    it('renders Statement, Receipt, and Tax Summary PDFs cleanly with Arabic/Hebrew/CJK/currency symbols', async () => {
      const statementPdf = await renderStatementPdf({
        profile: { ...DEFAULT_BUSINESS_PROFILE, name: 'Atelier 日本語 أحمد' },
        client: {
          id: 'c1',
          name: 'דוד כהן · أحمد · 田中',
          company: '株式会社テスト',
          email: 'client@example.test',
          phone: '',
          taxId: '',
          address: '',
        },
        openInvoices: [],
        openBalanceByCurrency: {},
        effectivePlan: 'pro',
      });
      expect(statementPdf.subarray(0, 5).toString()).toBe('%PDF-');

      const receiptPdf = await renderPaymentReceiptPdf({
        businessName: 'Studio أحمد דוד 日本語',
        clientName: 'Client €£₹¥',
        invoiceNumber: 'INV-99',
        paymentAmountFormatted: '₹500.00',
        remainingBalanceFormatted: '₹0.00',
        isPaidInFull: true,
        paidAtFormatted: '2026-12-20',
        methodLabel: 'Bank Transfer',
        receiptId: 'rcpt_1',
      });
      expect(receiptPdf.subarray(0, 5).toString()).toBe('%PDF-');

      const taxPdf = await renderTaxSummaryPdf(
        {
          period: {
            mode: 'tax_year',
            regime: 'calendar',
            taxYear: 2026,
            startDate: '2026-01-01',
            endDate: '2026-12-31',
            label: '2026',
          },
          byCurrency: {},
          businessProfileSummary: {
            name: '日本語 أحمد דוד LLC',
            ownerName: 'Alex',
            taxId: '12-3456789',
            address: '1 Main St',
            email: 'alex@example.test',
          },
          readinessChecks: [],
          craGstCliff: null,
        },
        'us'
      );
      expect(taxPdf.subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('renders QUOTE and ESTIMATE (never INVOICE) on Page 2 agreement cover header', () => {
      const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'EST-777', {
        withSampleItem: true,
      });

      const estimateHtml = renderToStaticMarkup(
        React.createElement(InvoiceDocument, {
          invoice: {
            ...base,
            documentType: 'estimate',
            agreementTitle: 'Scope of Work',
            agreementBody: 'Deliverables and milestones.',
          },
          profile: DEFAULT_BUSINESS_PROFILE,
          totals: {
            subtotal: 100,
            discountTotal: 0,
            taxableSubtotal: 100,
            taxTotal: 0,
            secondaryTaxTotal: 0,
            withholdingTaxTotal: 0,
            grandTotal: 100,
            netPayable: 100,
            balanceDue: 100,
          },
          templateStyle: 'classic',
          currency: { code: 'USD', symbol: '$' },
          watermark: false,
          showLogo: false,
        })
      );
      expect(estimateHtml).toContain('ESTIMATE EST-777 — Scope &amp; Agreement');
      expect(estimateHtml).not.toContain('INVOICE EST-777 — Scope &amp; Agreement');

      const quoteHtml = renderToStaticMarkup(
        React.createElement(InvoiceDocument, {
          invoice: {
            ...base,
            invoiceNumber: 'QUO-888',
            documentType: 'quote',
            agreementTitle: 'Quote Terms',
            agreementBody: 'Valid for 30 days.',
          },
          profile: DEFAULT_BUSINESS_PROFILE,
          totals: {
            subtotal: 100,
            discountTotal: 0,
            taxableSubtotal: 100,
            taxTotal: 0,
            secondaryTaxTotal: 0,
            withholdingTaxTotal: 0,
            grandTotal: 100,
            netPayable: 100,
            balanceDue: 100,
          },
          templateStyle: 'classic',
          currency: { code: 'USD', symbol: '$' },
          watermark: false,
          showLogo: false,
        })
      );
      expect(quoteHtml).toContain('QUOTE QUO-888 — Scope &amp; Agreement');
      expect(quoteHtml).not.toContain('INVOICE QUO-888 — Scope &amp; Agreement');
    });
  });

  describe('V04-01, V04-02, V05-01, V05-02, V05-03: Hosted /i/[token] & Client Hub /s/[token]', () => {
    let handle: TestDbHandle;

    beforeEach(async () => {
      handle = await createTestDb();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await handle.close();
    });

    it('voided $0-paid invoice renders Amount Paid $0.00 and masks paymentLink on /i/[token] and /i/[token]/pdf', async () => {
      const ctx = await seedWorkspace(handle.db, { plan: 'pro' });
      const token = 'tok_voided_qa_m4_test';

      await handle.db.insert(schema.invoices).values({
        organizationId: ctx.organization.id,
        publicToken: token,
        invoiceNumber: 'INV-VOID-500',
        status: 'Cancelled',
        issueDate: '2026-12-01',
        dueDate: '2026-12-15',
        currencyCode: 'USD',
        currencySymbol: '$',
        clientSnapshot: { name: 'Voided Client', address: '' },
        subtotalMu: 50000,
        grandTotalMu: 50000,
        amountPaidMu: 0,
        balanceDueMu: 0,
        paymentLink: 'https://pay.example.com/voided-should-hide',
        sentAt: new Date('2026-12-01T10:00:00Z'),
        voidedAt: new Date('2026-12-05T10:00:00Z'),
      });

      const pageElement = await PublicInvoicePage({
        params: Promise.resolve({ token }),
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(pageElement);

      expect(html).toContain('Invoice Total');
      expect(html).toContain('$500.00');
      // Must show Amount Paid $0.00 instead of $500.00
      expect(html).toMatch(/Amount Paid<\/p><p[^>]*>\$0\.00<\/p>/);
      // Must NOT leak paymentLink in header or template body
      expect(html).not.toContain('https://pay.example.com/voided-should-hide');

      const pdfRes = await PUBLIC_INVOICE_PDF_GET(
        new Request(`http://localhost/i/${token}/pdf`),
        { params: Promise.resolve({ token }) }
      );
      expect(pdfRes.status).toBe(200);
      const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
      expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(decompressPdfStreams(pdfBuf)).not.toContain('voided-should-hide');
    });

    it('Client Hub disables legacy onlinePayEnabled, keeps wrapping pill classes, and preserves activePaidYear=2024', async () => {
      const ctx = await seedWorkspace(handle.db, { plan: 'pro' });
      // Simulate legacy Stripe Connect metadata on org
      await handle.db
        .update(schema.organization)
        .set({
          stripeConnectAccountId: 'acct_legacy_123',
          stripeConnectChargesEnabled: true,
        });

      const [client] = await handle.db
        .insert(schema.clients)
        .values({
          organizationId: ctx.organization.id,
          name: 'Legacy Hub Client',
          email: 'hub@example.test',
          statementToken: 'stmt_qa_m4_test_token',
        })
        .returning();

      await handle.db.insert(schema.invoices).values([
        {
          organizationId: ctx.organization.id,
          clientId: client.id,
          publicToken: 'tok_hub_open_1',
          invoiceNumber: 'INV-HUB-1',
          status: 'Sent',
          issueDate: '2026-12-01',
          dueDate: '2026-12-20',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Legacy Hub Client', address: '' },
          subtotalMu: 15000,
          grandTotalMu: 15000,
          amountPaidMu: 0,
          balanceDueMu: 15000,
          paymentLink: 'https://pay.example.com/byo-link',
          sentAt: new Date(),
        },
        {
          organizationId: ctx.organization.id,
          clientId: client.id,
          publicToken: 'tok_hub_paid_2025',
          invoiceNumber: 'INV-HUB-2025',
          status: 'Paid',
          issueDate: '2025-05-01',
          dueDate: '2025-05-15',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientSnapshot: { name: 'Legacy Hub Client', address: '' },
          subtotalMu: 10000,
          grandTotalMu: 10000,
          amountPaidMu: 10000,
          balanceDueMu: 0,
          sentAt: new Date('2025-05-01T10:00:00Z'),
        },
      ]);

      const bundle = await loadPublicStatementByToken('stmt_qa_m4_test_token', {
        paidYear: 2024,
      });
      expect(bundle).not.toBeNull();
      expect(bundle?.onlinePayEnabled).toBe(false);

      const pageElement = await PublicStatementPage({
        params: Promise.resolve({ token: 'stmt_qa_m4_test_token' }),
        searchParams: Promise.resolve({ tab: 'paid', year: '2024' }),
      });
      const html = renderToStaticMarkup(pageElement);

      expect(html).toContain('flex-auto min-w-fit sm:flex-1 sm:min-w-[130px]');
      expect(html).not.toContain('flex-1 min-w-0 sm:min-w-[130px]');
      expect(html).toContain('0 records in 2024');
      expect(html).toContain('No paid invoices or receipts on file for 2024.');
      expect(html).not.toContain('Pay Full Open Balance');
    });
  });

  describe('V20-3: POST /api/pdf 429 Retry-After header', () => {
    beforeEach(() => {
      delete process.env.TURNSTILE_SECRET_KEY;
      setQuotaStore(new MemoryQuotaStore());
    });

    afterEach(() => {
      setQuotaStore(null);
    });

    it('includes positive numeric Retry-After header on 429 quota response', async () => {
      const makeReq = (num: string) => {
        const invoice = {
          ...createBlankInvoice(DEFAULT_BUSINESS_PROFILE, num, { withSampleItem: true }),
          clientName: 'Retry Header Client',
        };
        const body = JSON.stringify({ invoice, profile: DEFAULT_BUSINESS_PROFILE });
        return new Request('http://localhost/api/pdf', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
            origin: 'http://localhost',
            'x-vercel-forwarded-for': '198.51.100.222',
          },
          body,
        });
      };

      expect((await PDF_POST(makeReq('INV-R1'))).status).toBe(200);
      expect((await PDF_POST(makeReq('INV-R2'))).status).toBe(200);

      const limited = await PDF_POST(makeReq('INV-R3'));
      expect(limited.status).toBe(429);
      const retryAfter = Number(limited.headers.get('retry-after'));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
    });
  });

  describe('V02-01: Guest Wipe awaits IndexedDB & wipes fig_autobackup_db + fig_auto_backup_config', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('clearAllAppData awaits tx.oncomplete and clearLocalBrowserData removes fig_auto_backup_config & deletes fig_autobackup_db', async () => {
      const removedKeys: string[] = [];
      const deletedDbs: string[] = [];
      let txCompleted = false;

      const storeMock = {
        clear: vi.fn(),
      };
      const txObj: Record<string, unknown> = {
        objectStore: () => storeMock,
        oncomplete: null as null | (() => void),
        onerror: null as null | (() => void),
        onabort: null as null | (() => void),
      };
      const dbMock = {
        objectStoreNames: { contains: () => true },
        transaction: () => {
          setTimeout(() => {
            txCompleted = true;
            if (typeof txObj.oncomplete === 'function') {
              (txObj.oncomplete as () => void)();
            }
          }, 15);
          return txObj;
        },
        close: vi.fn(),
      };

      const fakeIndexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: dbMock,
            onsuccess: null as null | (() => void),
            onerror: null as null | (() => void),
            onupgradeneeded: null as null | (() => void),
          };
          setTimeout(() => {
            if (typeof req.onsuccess === 'function') {
              (req.onsuccess as () => void)();
            }
          }, 5);
          return req;
        },
        deleteDatabase: (name: string) => {
          deletedDbs.push(name);
          const req: Record<string, unknown> = {
            onsuccess: null as null | (() => void),
            onerror: null as null | (() => void),
            onblocked: null as null | (() => void),
          };
          setTimeout(() => {
            if (typeof req.onsuccess === 'function') {
              (req.onsuccess as () => void)();
            }
          }, 5);
          return req;
        },
      };

      const fakeLocalStorage = {
        removeItem: (k: string) => {
          removedKeys.push(k);
        },
        getItem: () => null,
        setItem: () => {},
      };

      vi.stubGlobal('window', {
        indexedDB: fakeIndexedDB,
        localStorage: fakeLocalStorage,
      });
      vi.stubGlobal('indexedDB', fakeIndexedDB);
      vi.stubGlobal('localStorage', fakeLocalStorage);

      await clearAllAppData();
      expect(txCompleted).toBe(true);
      expect(storeMock.clear).toHaveBeenCalledTimes(3);

      await clearLocalBrowserData();
      expect(deletedDbs).toContain('fig_autobackup_db');
      expect(removedKeys).toContain('fig_auto_backup_config');
      expect(removedKeys).toContain('fig_auto_backup_snapshots');
    });
  });

  describe('V20-2, V06-04, V18-01..V18-05: Error Boundaries, Agreement Cap, Contrast, Footer Padding, Dialog A11y & Login', () => {
    it('renders branded root 404, error, and global-error pages with expected CTAs', () => {
      const notFoundHtml = renderToStaticMarkup(React.createElement(NotFoundPage));
      expect(notFoundHtml).toContain('EgretBill');
      expect(notFoundHtml).toContain('Back to Home');
      expect(notFoundHtml).toContain('Open Invoice Builder');
      expect(notFoundHtml).toContain('href="/builder"');

      const errorHtml = renderToStaticMarkup(
        React.createElement(ErrorPage, {
          error: new Error('Boom'),
          reset: () => {},
        })
      );
      expect(errorHtml).toContain('EgretBill');
      expect(errorHtml).toContain('Try Again');
      expect(errorHtml).toContain('Back to Home');

      const globalErrHtml = renderToStaticMarkup(
        React.createElement(GlobalError, {
          error: new Error('Fatal boom'),
          reset: () => {},
        })
      );
      expect(globalErrHtml).toContain('<html');
      expect(globalErrHtml).toContain('<body');
      expect(globalErrHtml).toContain('Try Again');
      expect(globalErrHtml).toContain('Back to Home');
    });

    it('PaymentFeeCalculator uses accessible text-slate-700 contrast on #EBF9E1 preset cards', () => {
      const html = renderToStaticMarkup(React.createElement(PaymentFeeCalculator));
      expect(html).toContain('text-slate-700');
      expect(html).not.toContain('block text-[11px] text-slate-500 mt-0.5');
    });

    it('required-field asterisks use text-rose-700 and modal error banners include role="alert"', () => {
      const clientSrc = readRepoFile('components/ClientManagement.tsx');
      const itemSrc = readRepoFile('components/ItemLibrary.tsx');
      const sendSrc = readRepoFile('components/SendInvoiceModal.tsx');
      const upgradeSrc = readRepoFile('components/UpgradeModal.tsx');

      expect(clientSrc).not.toContain('text-rose-500');
      expect(itemSrc).not.toContain('text-rose-500');
      expect(sendSrc).not.toContain('text-rose-500');

      expect(clientSrc).toContain('text-rose-700');
      expect(itemSrc).toContain('text-rose-700');
      expect(sendSrc).toContain('text-rose-700');

      // role="alert" on error banners in ClientManagement, ItemLibrary, UpgradeModal
      expect(clientSrc).toMatch(/role="alert"[\s\S]*\{modalError\}/);
      expect(clientSrc).toMatch(/role="alert"[\s\S]*\{statementError\}/);
      expect(itemSrc).toMatch(/role="alert"[\s\S]*\{modalError\}/);
      expect(upgradeSrc).toMatch(/role="alert"[\s\S]*\{errorMsg\}/);

      // Modal focus trap / return hook wired across all 5 modal components
      for (const rel of [
        'components/SampleOutputPreviewModal.tsx',
        'components/SendInvoiceModal.tsx',
        'components/ClientManagement.tsx',
        'components/ItemLibrary.tsx',
        'components/UpgradeModal.tsx',
      ]) {
        expect(readRepoFile(rel)).toContain('useDialogA11y');
      }

      // Render smoke test of modals when closed/open
      const upgradeHtml = renderToStaticMarkup(
        React.createElement(UpgradeModal, {
          open: true,
          mode: 'cloud',
          onClose: () => {},
        })
      );
      expect(upgradeHtml).toContain('role="dialog"');
      expect(upgradeHtml).toContain('aria-modal="true"');

      const sendHtml = renderToStaticMarkup(
        React.createElement(SendInvoiceModal, {
          open: true,
          invoice: createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-1', { withSampleItem: true }),
          businessProfile: DEFAULT_BUSINESS_PROFILE,
          mode: 'guest',
          planInfo: {
            mode: 'guest',
            effectivePlan: 'free',
            subscriptionStatus: 'active',
            isTrial: false,
            trialExpired: false,
            trialEndsAt: null,
            trialDaysLeft: 0,
            hasUsedTrial: false,
            orgId: null,
            orgName: null,
            role: 'guest',
            isAdmin: false,
            seatsPurchased: 1,
            hasActiveSubscription: false,
            hasBillingCustomer: false,
            cancelAtPeriodEnd: false,
            currentPeriodEnd: null,
            workspaces: [],
            cloudLimits: null,
            user: null,
          },
          onClose: () => {},
        })
      );
      expect(sendHtml).toContain('role="dialog"');

      const clientHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(ClientManagement, {
            clients: [],
            onSaveClient: async () => {},
            onDeleteClient: async () => {},
            onCreateInvoiceForClient: () => {},
          })
        )
      );
      expect(clientHtml).toContain('No saved clients');

      const itemHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(ItemLibrary, {
            items: [],
            currencySymbol: '$',
            currencyCode: 'USD',
            onSaveItem: async () => {},
            onDeleteItem: async () => {},
          })
        )
      );
      expect(itemHtml).toContain('No reusable items in library');
    });

    it('HomeWorkspaceClient pads WorkspaceMiniFooter on mobile when activeTab === builder', () => {
      const src = readRepoFile('components/HomeWorkspaceClient.tsx');
      expect(src).toMatch(
        /activeTab === 'builder' \? 'pb-24 lg:pb-0' : undefined[\s\S]*<WorkspaceMiniFooter \/>/
      );
    });

    it('EstimateAgreementPanel guards 10-template limit before slicing and showing Saved success', () => {
      const src = readRepoFile('components/EstimateAgreementPanel.tsx');
      expect(src).toContain('saved.length >= 10 && !existingMatch');
      expect(src).toContain('You can save up to 10 custom agreement templates');

      const html = renderToStaticMarkup(
        React.createElement(EstimateAgreementPanel, {
          agreementTitle: 'Scope',
          agreementBody: 'Body',
          onChange: () => {},
        })
      );
      expect(html).toContain('Agreement Cover Page');
    });

    it('app/login awaits dev magic-link fetch with retry before marking email sent', () => {
      const src = readRepoFile('app/login/[[...login]]/page.tsx');
      expect(src).toMatch(/for \(let attempt = 0; attempt < 5; attempt \+= 1\)/);
      const submitStart = src.indexOf('const handleMagicLinkSubmit');
      const submitBlock = src.slice(submitStart, src.indexOf('return (', submitStart));
      expect(submitBlock.indexOf('await fetchDevMagicLink(cleaned)')).toBeGreaterThan(-1);
      expect(submitBlock.indexOf('await fetchDevMagicLink(cleaned)')).toBeLessThan(
        submitBlock.indexOf('setSentToEmail(cleaned)')
      );
    });
  });

  describe('Gate 2 Repairs: PDF/Template PPM & Late-Fee Totals Parity, ItemLibrary Contrast & BackupRestore Dialog A11y', () => {
    it('renderInvoicePdf and all 5 templates match $100 taxable + $25 active late fee + 10% discount + 10% tax (discount=$10.00, grandTotal=$124.00) and taxRatePpm', async () => {
      const base = createBlankInvoice(DEFAULT_BUSINESS_PROFILE, 'INV-LF-100', {
        withSampleItem: false,
        now: new Date(2026, 11, 20),
      });
      const invoiceWithLateFee = {
        ...base,
        clientName: 'Late Fee Client',
        invoiceDiscountType: 'percent' as const,
        invoiceDiscountValue: 10,
        taxRate: 10,
        lateFeeAppliedAt: '2026-12-20T00:00:00.000Z',
        lateFeeAmount: 25,
        lateFeeLineItemId: 'lf_1',
        lineItems: [
          {
            id: 'item_1',
            description: 'Consulting',
            quantity: 1,
            unitType: 'flat',
            unitPrice: 100,
            discount: 0,
            taxable: true,
          },
          {
            id: 'lf_1',
            description: 'Late Fee',
            quantity: 1,
            unitType: 'flat',
            unitPrice: 25,
            discount: 0,
            taxable: false,
          },
        ],
      };

      const calcSpy = vi.spyOn(calculationsMod, 'calculateInvoiceTotals');
      const pdfBuf = await renderInvoicePdf(
        invoiceWithLateFee,
        DEFAULT_BUSINESS_PROFILE,
        policyFor('pro')
      );
      expect(pdfBuf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(calcSpy).toHaveBeenCalled();
      expect(calcSpy.mock.calls[0]?.[8]).toMatchObject({
        lateFeeLineItemId: 'lf_1',
      });
      expect(calcSpy.mock.results[0]?.value).toMatchObject({
        discountTotal: 10,
        taxTotal: 9,
        grandTotal: 124,
      });
      calcSpy.mockRestore();

      const templates = [
        ClassicTemplate,
        ModernTemplate,
        MinimalTemplate,
        CompactTemplate,
        BoldTemplate,
      ];
      for (const Tpl of templates) {
        const html = renderToStaticMarkup(
          React.createElement(Tpl, {
            invoice: invoiceWithLateFee,
            businessProfile: DEFAULT_BUSINESS_PROFILE,
          })
        );
        expect(html).toContain('-$10.00');
        expect(html).toContain('$9.00');
        expect(html).toContain('$124.00');
      }

      // Precision PPM tax rate: 8.875% (88750 ppm) on $1,000 => $88.75 tax, $1,088.75 grandTotal
      const ppmInvoice = {
        ...base,
        invoiceNumber: 'INV-PPM-8875',
        clientName: 'PPM Client',
        taxRate: 8.88,
        taxRatePpm: 88750,
        lineItems: [
          {
            id: 'ppm_1',
            description: 'Precision Service',
            quantity: 1,
            unitType: 'flat',
            unitPrice: 1000,
            discount: 0,
            taxable: true,
          },
        ],
      };
      const ppmSpy = vi.spyOn(calculationsMod, 'calculateInvoiceTotals');
      const ppmPdf = await renderInvoicePdf(ppmInvoice, DEFAULT_BUSINESS_PROFILE, policyFor('pro'));
      expect(ppmPdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(ppmSpy.mock.calls[0]?.[8]).toMatchObject({ ratePpm: 88750 });
      expect(ppmSpy.mock.results[0]?.value).toMatchObject({
        taxTotal: 88.75,
        grandTotal: 1088.75,
      });
      ppmSpy.mockRestore();

      const ppmClassicHtml = renderToStaticMarkup(
        React.createElement(ClassicTemplate, {
          invoice: ppmInvoice,
          businessProfile: DEFAULT_BUSINESS_PROFILE,
        })
      );
      expect(ppmClassicHtml).toContain('$88.75');
      expect(ppmClassicHtml).toContain('$1,088.75');
    });

    it('ItemLibrary delete button uses text-slate-500 (>=3:1 non-text contrast) and BackupRestore wires useDialogA11y onto both modals', () => {
      const itemHtml = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(ItemLibrary, {
            items: [
              {
                id: 'itm_1',
                name: 'Audit Item',
                description: 'Desc',
                unitType: 'hour',
                defaultUnitPrice: 100,
                taxable: true,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
            currencySymbol: '$',
            currencyCode: 'USD',
            onSaveItem: async () => {},
            onDeleteItem: async () => {},
          })
        )
      );
      expect(itemHtml).toContain('aria-label="Delete Audit Item"');
      expect(itemHtml).toMatch(/p-2 text-slate-500 hover:text-rose-600/);
      expect(itemHtml).not.toMatch(/p-2 text-slate-400 hover:text-rose-600/);

      const backupSrc = readRepoFile('components/BackupRestore.tsx');
      expect(backupSrc).toContain('useDialogA11y(Boolean(importedJson), closeImportModal, importDialogRef)');
      expect(backupSrc).toContain('useDialogA11y(showClearConfirm, closeClearModal, clearDialogRef)');
      expect(backupSrc).toContain('ref={importDialogRef}');
      expect(backupSrc).toContain('ref={clearDialogRef}');
    });
  });
});
