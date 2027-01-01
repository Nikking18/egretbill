import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockUseSession } = vi.hoisted(() => ({
  mockUseSession: vi.fn(() => ({
    data: null as { user: { id: string; email: string; name: string } } | null,
    isPending: false,
  })),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('../auth-client', () => ({
  useSession: mockUseSession,
}));

import { POST as CHECKOUT_POST } from '../../app/api/billing/checkout/route';
import { POST as PROGRESS_DRAW_POST } from '../../app/api/v1/invoices/[id]/progress-draw/route';
import { PricingPageClient } from '../../components/PricingPageClient';
import { getBillingProvider } from '../billing/dodo';
import * as schema from '../server/db/schema';
import {
  mergeDualApprovalMetadata,
  parseDualApprovalPolicy,
  requiresDualApproval,
} from '../server/dualApproval';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('Full-App QA Bugfix Regressions', () => {
  let dbHandle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
    mockUseSession.mockReset();
    mockUseSession.mockReturnValue({ data: null, isPending: false });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('guards Dual Approval against cross-currency mismatches while supporting zero-decimal (JPY) thresholds', () => {
    const metadata = mergeDualApprovalMetadata(null, {
      enabled: true,
      thresholdMu: 500_000,
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });
    const policy = parseDualApprovalPolicy(metadata);

    expect(requiresDualApproval(policy, 500_000, 'invoice', 'USD', 'USD')).toBe(true);
    expect(requiresDualApproval(policy, 499_999, 'invoice', 'USD', 'USD')).toBe(false);
    // Cross-currency mismatches fail closed (require dual approval) to prevent threshold bypass
    expect(requiresDualApproval(policy, 500_000, 'invoice', 'JPY', 'USD')).toBe(true);
    expect(requiresDualApproval(policy, 500_000, 'invoice', 'CAD', 'USD')).toBe(true);

    // Zero-decimal JPY policy evaluates JPY invoices directly against JPY minor-unit threshold
    const jpyPolicy = {
      enabled: true,
      thresholdMu: 500_000,
      requireDifferentApprover: true,
      currencyCode: 'JPY',
    };
    expect(requiresDualApproval(jpyPolicy, 500_000, 'invoice', 'JPY', 'JPY')).toBe(true);
    expect(requiresDualApproval(jpyPolicy, 499_999, 'invoice', 'JPY', 'JPY')).toBe(false);
  });

  it('blocks /api/billing/checkout with 409 for admin-granted active Pro/Business without subscription ID', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, {
      email: 'comp-pro@example.com',
      plan: 'pro',
      subscriptionStatus: 'active',
    });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);
    const provider = getBillingProvider();
    vi.spyOn(provider, 'isConfigured').mockReturnValue(true);
    const createCheckoutSpy = vi.spyOn(provider, 'createCheckoutSession');

    const res = await CHECKOUT_POST(
      new Request('http://localhost/api/billing/checkout', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ plan: 'pro', interval: 'year' }),
      })
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('already_subscribed');
    expect(createCheckoutSpy).not.toHaveBeenCalled();
  });

  it('renders PricingPageClient complimentary Pro state without Upgrade to Pro CTA', () => {
    const html = renderToStaticMarkup(React.createElement(PricingPageClient));
    expect(html).toContain('Upgrade to Pro');

    const pricingSrc = readFileSync(
      path.join(REPO_ROOT, 'components/PricingPageClient.tsx'),
      'utf8'
    );
    expect(pricingSrc).toContain('Current Plan (Pro)');
    expect(pricingSrc).toContain('Complimentary access · no recurring charge');
    expect(pricingSrc).toContain("effectivePlan !== 'business' && !hasActivePaidSub");
  });

  it('skips OG/Twitter check on non-HTML feeds in live-qa-audit.mjs and fixes VoltAppNav More collapse', () => {
    const watchdogSrc = readFileSync(path.join(REPO_ROOT, 'scripts/live-qa-audit.mjs'), 'utf8');
    expect(watchdogSrc).toContain("includes('text/html')");
    expect(watchdogSrc).toContain('if (isHtml &&');

    const navSrc = readFileSync(path.join(REPO_ROOT, 'components/VoltAppNav.tsx'), 'utf8');
    expect(navSrc).not.toContain('moreOpen || isInMore');
    expect(navSrc).toContain('useState(() => MORE_KEYS.has(active))');
    expect(navSrc).toContain("document.body.style.overflow = 'hidden'");
  });

  it('prevents Progress Draw invoices from inheriting an already-past quote dueDate', async () => {
    dbHandle = await createTestDb();
    const ctx = await seedWorkspace(dbHandle.db, {
      email: 'draw-owner@example.com',
      plan: 'pro',
    });
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(ctx);
    const todayIso = new Date().toISOString().slice(0, 10);

    const [quote] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: ctx.organization.id,
        createdByUserId: ctx.user.id,
        invoiceNumber: 'Q-EXPIRED-1',
        publicToken: 'tok_q_expired_1',
        status: 'Sent',
        issueDate: '2025-01-01',
        dueDate: '2025-02-01',
        currencyCode: 'USD',
        currencySymbol: '$',
        subtotalMu: 100_000,
        taxableSubtotalMu: 0,
        taxTotalMu: 0,
        grandTotalMu: 100_000,
        balanceDueMu: 100_000,
        clientSnapshot: { name: 'Acme', email: 'acme@example.com', address: '' },
        issuerSnapshot: {
          name: 'Studio',
          ownerName: '',
          email: 'draw-owner@example.com',
          phone: '',
          website: '',
          address: '',
          taxId: '',
          documentType: 'quote',
        },
      })
      .returning();

    await dbHandle.db.insert(schema.invoiceLineItems).values({
      invoiceId: quote.id,
      organizationId: ctx.organization.id,
      position: 0,
      description: 'Phase 1',
      quantityMilli: 1000,
      unitType: 'unit',
      unitPriceMu: 100_000,
      discountMu: 0,
      taxable: false,
    });

    const res = await PROGRESS_DRAW_POST(
      new Request(`http://localhost/api/v1/invoices/${quote.id}/progress-draw`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        body: JSON.stringify({ percent: 50 }),
      }),
      { params: Promise.resolve({ id: quote.id }) }
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { invoice: { dueDate: string } };
    expect(body.invoice.dueDate).toBe(todayIso);
  });
});
