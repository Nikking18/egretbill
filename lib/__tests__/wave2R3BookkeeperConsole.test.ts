import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as WORKSPACES_OVERVIEW_GET } from '../../app/api/v1/workspaces/overview/route';
import robots from '../../app/robots';
import * as schema from '../server/db/schema';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

describe('Wave 2 R3: Multi-Client Bookkeeper Console', () => {
  let dbHandle: TestDbHandle | null = null;

  beforeEach(() => {
    resetRateLimitStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('disallows /workspaces in robots.txt', () => {
    const r = robots();
    const rulesArr = Array.isArray(r.rules) ? r.rules : [r.rules];
    expect(rulesArr[0].disallow).toContain('/workspaces');
  });

  it('isolates member orgs strictly, separates USD/CAD, reports overdue/drafts/disputes/CRA $30k cliff, and returns 401 unauth', async () => {
    dbHandle = await createTestDb();
    const orgA = await seedWorkspace(dbHandle.db, {
      email: 'bookkeeper@test.local',
      name: 'Alpha Client',
      plan: 'pro',
      defaultCurrency: 'USD',
    });
    const orgB = await seedWorkspace(dbHandle.db, {
      email: 'other-owner-b@test.local',
      name: 'Beta Canada',
      plan: 'business',
      defaultCurrency: 'CAD',
      defaultCurrencySymbol: 'CA$',
    });
    const orgC = await seedWorkspace(dbHandle.db, {
      email: 'unrelated@test.local',
      name: 'Secret Corp',
      plan: 'pro',
    });

    // Add User 1 as free Accountant on Org B (NOT on Org C)
    await dbHandle.db.insert(schema.member).values({
      id: 'mem_bk_org_b',
      organizationId: orgB.organization.id,
      userId: orgA.user.id,
      role: 'accountant',
    });

    const today = new Date();
    const year = today.getUTCFullYear();
    const pastIso = `${year}-01-10`;
    const futureIso = `${year}-12-31`;

    // Org A: overdue $1,200 USD invoice + 1 pending draft + 1 open dispute
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: orgA.organization.id,
      invoiceNumber: 'INV-A-1',
      publicToken: 'tok_bk_a1_abcdef',
      status: 'Overdue',
      issueDate: pastIso,
      dueDate: pastIso,
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'US Client', address: '' },
      grandTotalMu: 120_000,
      balanceDueMu: 120_000,
    });
    await dbHandle.db.insert(schema.inboundDrafts).values({
      organizationId: orgA.organization.id,
      sourceChannel: 'paste',
      fromAddress: orgA.user.email,
      subject: 'Pending Draft A',
      senderAuthStatus: 'pass',
      rawSanitizedText: 'Draft text',
      reviewStatus: 'pending',
    });
    await dbHandle.db.insert(schema.arInboxThreads).values({
      organizationId: orgA.organization.id,
      clientEmail: 'dispute@client.test',
      subject: 'Dispute A',
      status: 'disputed',
      autoRemindersPaused: true,
    });

    // Org B: current $35,000 CAD invoice & payment -> triggers CRA $30,000 CAD exceeded
    const [invB] = await dbHandle.db
      .insert(schema.invoices)
      .values({
        organizationId: orgB.organization.id,
        invoiceNumber: 'INV-B-1',
        publicToken: 'tok_bk_b1_abcdef',
        status: 'Sent',
        issueDate: `${year}-06-01`,
        dueDate: futureIso,
        currencyCode: 'CAD',
        currencySymbol: 'CA$',
        clientSnapshot: { name: 'CA Client', address: '' },
        grandTotalMu: 3_500_000,
        balanceDueMu: 3_500_000,
      })
      .returning();
    await dbHandle.db.insert(schema.payments).values({
      organizationId: orgB.organization.id,
      direction: 'inbound',
      invoiceId: invB.id,
      provider: 'manual',
      idempotencyKey: 'bk_cad_payment_1',
      amountMu: 3_500_000,
      refundedMu: 0,
      currencyCode: 'CAD',
      method: 'interac',
      status: 'succeeded',
      evidenceType: 'manual_recorded',
      paidAt: new Date(`${year}-06-02T12:00:00.000Z`),
    });

    // Org C (unrelated): overdue $9,999 USD invoice — MUST NEVER leak
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: orgC.organization.id,
      invoiceNumber: 'INV-C-SECRET',
      publicToken: 'tok_bk_c1_abcdef',
      status: 'Overdue',
      issueDate: pastIso,
      dueDate: pastIso,
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'Secret', address: '' },
      grandTotalMu: 999_900,
      balanceDueMu: 999_900,
    });

    // Unauth returns 401
    const unauthRes = await WORKSPACES_OVERVIEW_GET(
      new Request('http://localhost:3000/api/v1/workspaces/overview')
    );
    expect(unauthRes.status).toBe(401);

    // Authenticated as User 1 -> returns Org A & Org B only (never Org C)
    vi.spyOn(sessionModule, 'requireOrgContext').mockResolvedValue(orgA);
    const res = await WORKSPACES_OVERVIEW_GET(
      new Request('http://localhost:3000/api/v1/workspaces/overview')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspaces: Array<{
        id: string;
        role: string;
        overdueCount: number;
        pendingDraftsCount: number;
        openDisputesCount: number;
        craGstStatus: string;
        overdueTotalByCurrency: Record<string, number>;
        openTotalByCurrency: Record<string, number>;
      }>;
      summary: {
        totalWorkspaces: number;
        totalOverdueCount: number;
        totalPendingDrafts: number;
        totalOpenDisputes: number;
        overdueByCurrency: Record<string, number>;
        openByCurrency: Record<string, number>;
      };
    };

    expect(body.summary.totalWorkspaces).toBe(2);
    expect(body.workspaces.map((w) => w.id)).not.toContain(orgC.organization.id);
    // Org A sorted first (dispute + overdue + draft = highest urgency)
    expect(body.workspaces[0].id).toBe(orgA.organization.id);
    expect(body.workspaces[0]).toMatchObject({
      role: 'owner',
      overdueCount: 1,
      pendingDraftsCount: 1,
      openDisputesCount: 1,
      overdueTotalByCurrency: { USD: 120_000 },
    });
    expect(body.workspaces[1]).toMatchObject({
      id: orgB.organization.id,
      role: 'accountant',
      overdueCount: 0,
      craGstStatus: 'exceeded',
      openTotalByCurrency: { CAD: 3_500_000 },
    });
    expect(body.summary.overdueByCurrency).toEqual({ USD: 120_000 });
    expect(body.summary.openByCurrency).toEqual({ USD: 120_000, CAD: 3_500_000 });
  });
});
