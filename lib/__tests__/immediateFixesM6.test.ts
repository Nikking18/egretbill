import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as WORKSPACE_GET } from '../../app/api/v1/workspace/route';
import { POST as WORKSPACES_POST } from '../../app/api/v1/workspaces/route';
import { BusinessSettings } from '../../components/BusinessSettings';
import { NewWorkspaceModal } from '../../components/NewWorkspaceModal';
import { VoltAppSidebar } from '../../components/VoltAppNav';
import { LanguageProvider } from '../i18n/LanguageContext';
import { GUEST_PLAN_INFO, type WorkspacePlanInfo } from '../repo/types';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import { DEFAULT_BUSINESS_PROFILE } from '../storage';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

const ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function jsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('Milestone M6: Self-Serve "+ New Workspace" (R5 Full Stack)', () => {
  let dbHandle: TestDbHandle | null = null;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('keeps allowUserToCreateOrganization: false in lib/auth.ts', () => {
    const authSrc = readRepoFile('lib/auth.ts');
    expect(authSrc).toContain('allowUserToCreateOrganization: false');
  });

  it('rejects unauthenticated (401) and cross-origin (403) requests to POST /api/v1/workspaces', async () => {
    dbHandle = await createTestDb();

    const unauthRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Second Workspace',
        currencyCode: 'USD',
      })
    );
    expect(unauthRes.status).toBe(401);

    const crossOriginRes = await WORKSPACES_POST(
      jsonReq(
        'http://localhost:3000/api/v1/workspaces',
        'POST',
        { name: 'Second Workspace', currencyCode: 'USD' },
        { origin: 'https://evil.example' }
      )
    );
    expect(crossOriginRes.status).toBe(403);
  });

  it('blocks Free owners and invited-only Accountants with 403 plan_required, and validates inputs', async () => {
    dbHandle = await createTestDb();

    // 1. Free plan owner -> 403 plan_required
    const freeOwner = await seedWorkspace(dbHandle.db, {
      email: 'free-owner@test.local',
      name: 'Free Owner',
      plan: 'free',
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(freeOwner);
    const freeRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Another Org',
        currencyCode: 'CAD',
      })
    );
    expect(freeRes.status).toBe(403);
    const freeJson = (await freeRes.json()) as { error: string; message: string };
    expect(freeJson.error).toBe('plan_required');
    expect(freeJson.message).toContain('Pro or Business');

    // 2. Invited Accountant on someone else's Business org (owns only a Free personal org) -> 403 plan_required
    const bizOwner = await seedWorkspace(dbHandle.db, {
      email: 'biz-owner@test.local',
      name: 'Biz Owner',
      plan: 'business',
    });
    const invitedBookkeeper = await seedWorkspace(dbHandle.db, {
      email: 'bookkeeper-free@test.local',
      name: 'Bookkeeper Free',
      plan: 'free',
    });
    await dbHandle.db.insert(schema.member).values({
      id: 'mem_bk_invited_biz',
      organizationId: bizOwner.organization.id,
      userId: invitedBookkeeper.user.id,
      role: 'accountant',
    });

    // Even when their active context is the Business org (as 'accountant'), they don't OWN a paid org
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
      ...invitedBookkeeper,
      organization: bizOwner.organization,
      role: 'accountant',
      effectivePlan: 'business',
      scoped: withOrgScope(bizOwner.organization.id, dbHandle.db),
    });
    const invitedRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Bookkeeper New Org',
        currencyCode: 'USD',
      })
    );
    expect(invitedRes.status).toBe(403);
    expect(((await invitedRes.json()) as { error: string }).error).toBe('plan_required');

    // 3. Input validation errors (blank name, unsupported currency) -> 400 validation_error
    const proOwner = await seedWorkspace(dbHandle.db, {
      email: 'pro-val@test.local',
      name: 'Pro Val',
      plan: 'pro',
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(proOwner);
    const badNameRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: '   ',
        currencyCode: 'USD',
      })
    );
    expect(badNameRes.status).toBe(400);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(proOwner);
    const badCurrRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Valid Name',
        currencyCode: 'XYZ',
      })
    );
    expect(badCurrRes.status).toBe(400);
  });

  it('creates an isolated CAD or USD workspace with Free/1-seat defaults, never clones Dodo/Stripe IDs, writes audit log, and switches active org', async () => {
    dbHandle = await createTestDb();
    const bizOwner = await seedWorkspace(dbHandle.db, {
      email: 'multi-owner@test.local',
      name: 'Alex Morgan',
      plan: 'business',
      defaultCurrency: 'USD',
    });

    // Attach paid Dodo billing IDs, extra Business seats, and Stripe Connect to primary org
    await dbHandle.db
      .update(schema.organization)
      .set({
        seatsPurchased: 5,
        billingProvider: 'dodo',
        billingInterval: 'year',
        billingCustomerId: 'cus_dodo_live_999',
        billingSubscriptionId: 'sub_dodo_live_999',
        billingSeatItemId: 'si_dodo_live_999',
        stripeConnectAccountId: 'acct_connect_999',
        stripeConnectChargesEnabled: true,
        stripeConnectPayoutsEnabled: true,
        stripeConnectDetailsSubmitted: true,
      })
      .where(eq(schema.organization.id, bizOwner.organization.id));

    // Seed a client & invoice in primary org to assert zero tenant leakage
    const [primaryClient] = await dbHandle.db
      .insert(schema.clients)
      .values({
        organizationId: bizOwner.organization.id,
        name: 'Primary US Client',
        email: 'us@client.test',
      })
      .returning();
    await dbHandle.db.insert(schema.invoices).values({
      organizationId: bizOwner.organization.id,
      clientId: primaryClient.id,
      invoiceNumber: 'INV-PRIMARY-1',
      publicToken: 'tok_primary_isolation_123456',
      status: 'Sent',
      issueDate: '2026-12-15',
      currencyCode: 'USD',
      currencySymbol: '$',
      clientSnapshot: { name: 'Primary US Client', address: '' },
      grandTotalMu: 50_000,
      balanceDueMu: 50_000,
    });

    // Seed Better Auth session row to verify activeOrganizationId sync
    await dbHandle.db.insert(schema.session).values({
      id: bizOwner.sessionId,
      token: `tok_sess_${bizOwner.sessionId}`,
      userId: bizOwner.user.id,
      expiresAt: new Date(Date.now() + 3_600_000),
      activeOrganizationId: bizOwner.organization.id,
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce(bizOwner);
    const createRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Maple Design Canada',
        currencyCode: 'CAD',
      })
    );
    expect(createRes.status).toBe(201);
    const body = (await createRes.json()) as {
      workspace: {
        id: string;
        name: string;
        currencyCode: string;
        role: string;
        plan: string;
        effectivePlan: string;
      };
      switched: boolean;
    };

    expect(body.switched).toBe(true);
    expect(body.workspace).toMatchObject({
      name: 'Maple Design Canada',
      currencyCode: 'CAD',
      role: 'owner',
      plan: 'free',
      effectivePlan: 'free',
    });
    const newOrgId = body.workspace.id;
    expect(newOrgId).not.toBe(bizOwner.organization.id);

    // Verify organization row: Free plan, 1 seat, ZERO cloned billing/Stripe fields
    const [newOrgRow] = await dbHandle.db
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, newOrgId));
    expect(newOrgRow).toBeDefined();
    expect(newOrgRow.type).toBe('personal');
    expect(newOrgRow.plan).toBe('free');
    expect(newOrgRow.subscriptionStatus).toBe('active');
    expect(newOrgRow.seatsPurchased).toBe(1);
    expect(newOrgRow.billingProvider).toBeNull();
    expect(newOrgRow.billingInterval).toBeNull();
    expect(newOrgRow.billingCustomerId).toBeNull();
    expect(newOrgRow.billingSubscriptionId).toBeNull();
    expect(newOrgRow.billingSeatItemId).toBeNull();
    expect(newOrgRow.stripeConnectAccountId).toBeNull();
    expect(newOrgRow.stripeConnectChargesEnabled).toBe(false);

    // Verify member row
    const newMembers = await dbHandle.db
      .select()
      .from(schema.member)
      .where(eq(schema.member.organizationId, newOrgId));
    expect(newMembers).toHaveLength(1);
    expect(newMembers[0].userId).toBe(bizOwner.user.id);
    expect(newMembers[0].role).toBe('owner');

    // Verify business profile row (CAD / CA$)
    const [newProfile] = await dbHandle.db
      .select()
      .from(schema.businessProfiles)
      .where(eq(schema.businessProfiles.organizationId, newOrgId));
    expect(newProfile.isDefault).toBe(true);
    expect(newProfile.defaultCurrency).toBe('CAD');
    expect(newProfile.defaultCurrencySymbol).toBe('CA$');
    expect(newProfile.ownerName).toBe('Alex Morgan');
    expect(newProfile.email).toBe('multi-owner@test.local');

    // Verify immutable audit log
    const audits = await dbHandle.db
      .select()
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, newOrgId));
    expect(audits.some((a) => a.action === 'workspace.created' && a.entityId === newOrgId)).toBe(
      true
    );

    // Verify user & session switched to newOrgId
    const [userAfter] = await dbHandle.db
      .select({ activeOrganizationId: schema.user.activeOrganizationId })
      .from(schema.user)
      .where(eq(schema.user.id, bizOwner.user.id));
    expect(userAfter.activeOrganizationId).toBe(newOrgId);

    const [sessAfter] = await dbHandle.db
      .select({ activeOrganizationId: schema.session.activeOrganizationId })
      .from(schema.session)
      .where(eq(schema.session.id, bizOwner.sessionId));
    expect(sessAfter.activeOrganizationId).toBe(newOrgId);

    // Verify strict tenant isolation on new workspace
    const newScoped = withOrgScope(newOrgId, dbHandle.db);
    expect(await newScoped.countClients()).toBe(0);
    expect(await newScoped.countInvoices()).toBe(0);

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
      ...bizOwner,
      organization: newOrgRow,
      role: 'owner',
      effectivePlan: 'free',
      scoped: newScoped,
    });
    const wsGetRes = await WORKSPACE_GET(
      new Request('http://localhost:3000/api/v1/workspace')
    );
    expect(wsGetRes.status).toBe(200);
    const wsGetJson = (await wsGetRes.json()) as {
      organization: { plan: string; seatsPurchased: number; hasBillingCustomer: boolean };
      counts: { invoices: number; clients: number };
      workspaces: Array<{ id: string }>;
    };
    expect(wsGetJson.organization.plan).toBe('free');
    expect(wsGetJson.organization.seatsPurchased).toBe(1);
    expect(wsGetJson.organization.hasBillingCustomer).toBe(false);
    expect(wsGetJson.counts.clients).toBe(0);
    expect(wsGetJson.counts.invoices).toBe(0);
    expect(wsGetJson.workspaces).toHaveLength(2);

    // Creating a USD workspace with switchToNew: false keeps activeOrganizationId on newOrgId
    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValueOnce({
      ...bizOwner,
      organization: newOrgRow,
      role: 'owner',
      effectivePlan: 'free',
      scoped: newScoped,
    });
    const thirdRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Third US Entity',
        currencyCode: 'USD',
        switchToNew: false,
      })
    );
    expect(thirdRes.status).toBe(201);
    const thirdJson = (await thirdRes.json()) as {
      workspace: { id: string; currencyCode: string };
      switched: boolean;
    };
    expect(thirdJson.switched).toBe(false);
    expect(thirdJson.workspace.currencyCode).toBe('USD');

    const [userStillOnSecond] = await dbHandle.db
      .select({ activeOrganizationId: schema.user.activeOrganizationId })
      .from(schema.user)
      .where(eq(schema.user.id, bizOwner.user.id));
    expect(userStillOnSecond.activeOrganizationId).toBe(newOrgId);
  });

  it('enforces MAX_OWNED_WORKSPACES = 10 counting ONLY owned memberships so bookkeepers with 10+ accountant memberships are never blocked', async () => {
    dbHandle = await createTestDb();

    // Bookkeeper owns 1 Pro org and has 11 invited 'accountant' memberships -> MUST still succeed!
    const bk = await seedWorkspace(dbHandle.db, {
      email: 'busy-bookkeeper@test.local',
      name: 'Busy Bookkeeper',
      plan: 'pro',
    });

    for (let i = 1; i <= 11; i += 1) {
      const clientOrg = await seedWorkspace(dbHandle.db, {
        email: `client-owner-${i}@test.local`,
        name: `Client ${i}`,
        plan: 'business',
      });
      await dbHandle.db.insert(schema.member).values({
        id: `mem_bk_acc_${i}`,
        organizationId: clientOrg.organization.id,
        userId: bk.user.id,
        role: 'accountant',
      });
    }

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(bk);

    // Create 9 more owned workspaces (total owned = 10, total memberships = 21)
    for (let j = 2; j <= 10; j += 1) {
      const r = await WORKSPACES_POST(
        jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: `Owned Entity ${j}`,
          currencyCode: j % 2 === 0 ? 'CAD' : 'USD',
        })
      );
      expect(r.status).toBe(201);
    }

    // 11th owned workspace (10 owned already) hits owned cap (409 plan_limit)
    const capRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Owned Entity 11',
        currencyCode: 'USD',
      })
    );
    expect(capRes.status).toBe(409);
    expect(((await capRes.json()) as { error: string }).error).toBe('plan_limit');
  });

  it('enforces per-user rate limit (10/hour) on POST /api/v1/workspaces', async () => {
    dbHandle = await createTestDb();
    const pro = await seedWorkspace(dbHandle.db, {
      email: 'rate-limit@test.local',
      name: 'Rate Limit User',
      plan: 'pro',
    });

    vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue(pro);

    // 10 invalid-body or valid calls consume the 10/hour budget; 11th returns 429
    for (let i = 0; i < 10; i += 1) {
      const res = await WORKSPACES_POST(
        jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
          name: '   ', // counts against rate limit before body validation
        })
      );
      expect(res.status).toBe(400);
    }

    const limitedRes = await WORKSPACES_POST(
      jsonReq('http://localhost:3000/api/v1/workspaces', 'POST', {
        name: 'Should Rate Limit',
        currencyCode: 'USD',
      })
    );
    expect(limitedRes.status).toBe(429);
  });

  it('renders NewWorkspaceModal, BusinessSettings (+ New Workspace + preserved M5 StatementPaymentSettingsCard), BookkeeperConsoleClient, and VoltAppSidebar cleanly', () => {
    // 1. NewWorkspaceModal closed vs open
    const closedHtml = renderToStaticMarkup(
      React.createElement(NewWorkspaceModal, {
        open: false,
        onClose: () => {},
      })
    );
    expect(closedHtml).toBe('');

    const openHtml = renderToStaticMarkup(
      React.createElement(NewWorkspaceModal, {
        open: true,
        onClose: () => {},
      })
    );
    expect(openHtml).toContain('Create New Workspace');
    expect(openHtml).toContain('Workspace Name');
    expect(openHtml).toContain('USD ($)');
    expect(openHtml).toContain('CAD (CA$)');
    expect(openHtml).toContain('completely isolated');
    expect(openHtml).toContain('Free plan (1 seat)');

    // 2. BusinessSettings in cloud mode renders + New Workspace, View All Workspaces (when >1), AND M5 StatementPaymentSettingsCard
    const multiWsPlan: WorkspacePlanInfo = {
      ...GUEST_PLAN_INFO,
      mode: 'cloud',
      effectivePlan: 'pro',
      role: 'owner',
      workspaces: [
        {
          id: 'org_1',
          name: 'Primary',
          type: 'personal',
          plan: 'pro',
          effectivePlan: 'pro',
          role: 'owner',
          seatsPurchased: 1,
        },
        {
          id: 'org_2',
          name: 'Canada',
          type: 'personal',
          plan: 'free',
          effectivePlan: 'free',
          role: 'owner',
          seatsPurchased: 1,
        },
      ],
    };

    const bizHtml = renderToStaticMarkup(
      React.createElement(
        LanguageProvider,
        null,
        React.createElement(BusinessSettings, {
          profile: {
            ...DEFAULT_BUSINESS_PROFILE,
            defaultPaymentInstructions: 'Interac: pay@studio.test',
          },
          mode: 'cloud',
          planInfo: multiWsPlan,
          onSaveProfile: async () => ({}),
          onClearProfile: async () => ({}),
        })
      )
    );
    expect(bizHtml).toContain('New Workspace');
    expect(bizHtml).not.toContain('+ New Workspace');
    expect(bizHtml).toContain('View All Workspaces');
    expect(bizHtml).toContain('href="/workspaces"');
    // M5 preservation check:
    expect(bizHtml).toContain(
      'Statement Payment Instructions (Interac, Zelle, or US Bank ACH)'
    );
    expect(bizHtml).toContain('Interac: pay@studio.test');

    // 3. BookkeeperConsoleClient has New Workspace (with <Plus /> icon, no duplicate '+ ') in both single-workspace and multi-workspace views
    const bkSrc = readRepoFile('components/BookkeeperConsoleClient.tsx');
    expect(bkSrc.match(/<span>New Workspace<\/span>/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(bkSrc).not.toContain('+ New Workspace');
    expect(bkSrc).toContain('NewWorkspaceModal');

    // 3b. NewWorkspaceModal guards Escape close via useDialogA11y while submitting
    const modalSrc = readRepoFile('components/NewWorkspaceModal.tsx');
    expect(modalSrc).toMatch(/useDialogA11y\(\s*open,\s*\(\)\s*=>\s*\{\s*if\s*\(!submitting\)\s*onClose\(\);/);

    // 4. VoltAppSidebar keeps 4 main + 8 More when workspaceCount === 1, and reveals All Client Workspaces when workspaceCount > 1
    const singleSidebarHtml = renderToStaticMarkup(
      React.createElement(VoltAppSidebar, {
        active: 'tax-prep',
        workspaceCount: 1,
      })
    );
    expect(singleSidebarHtml).not.toContain('All Client Workspaces');

    const multiSidebarHtml = renderToStaticMarkup(
      React.createElement(VoltAppSidebar, {
        active: 'tax-prep',
        workspaceCount: 2,
      })
    );
    expect(multiSidebarHtml).toContain('All Client Workspaces');
  });
});
