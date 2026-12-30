import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as TIME_GET, POST as TIME_POST } from '../../app/api/v1/time/route';
import { DELETE as TIME_DELETE, PATCH as TIME_PATCH } from '../../app/api/v1/time/[id]/route';
import { POST as TIME_CONVERT_POST } from '../../app/api/v1/time/convert/route';
import { metadata as timeMetadata } from '../../app/time/page';
import robots from '../../app/robots';
import { getEntitlements } from '../entitlements';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionMod from '../server/session';
import {
  computeTimeEntryAmountMu,
  minutesToQuantityMilli,
  parseDurationInput,
} from '../server/timeTracking';
import { createTestDb, seedWorkspace, type TestDbHandle } from './helpers/testDb';

function jsonReq(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: {
      origin: 'http://localhost:3000',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function mockOrgSession(
  handle: TestDbHandle,
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  plan: 'free' | 'pro' | 'business'
) {
  return vi.spyOn(sessionMod, 'requireOrgContext').mockResolvedValue({
    user: ws.user,
    organization: { ...ws.organization, plan },
    role: 'owner',
    effectivePlan: plan,
    scoped: withOrgScope(ws.organization.id, handle.db),
  } as Awaited<ReturnType<typeof sessionMod.requireOrgContext>>);
}

describe('Wave 3 Release 3 — Optional Time Tracker -> 1-Click Invoice', () => {
  let handle: TestDbHandle;

  beforeEach(async () => {
    resetRateLimitStoreForTests();
    handle = await createTestDb();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await handle.close();
  });

  it('gates timeTracking entitlement to Pro/Business and parses duration helpers accurately', async () => {
    expect(getEntitlements('guest').timeTracking).toBe(false);
    expect(getEntitlements('free').timeTracking).toBe(false);
    expect(getEntitlements('pro').timeTracking).toBe(true);
    expect(getEntitlements('business').timeTracking).toBe(true);

    expect(parseDurationInput('1.5')).toBe(90);
    expect(parseDurationInput(2)).toBe(120);
    expect(parseDurationInput('1:30')).toBe(90);
    expect(parseDurationInput('0:45')).toBe(45);
    expect(parseDurationInput('1h 30m')).toBe(90);
    expect(parseDurationInput('2h')).toBe(120);
    expect(parseDurationInput('45m')).toBe(45);
    expect(parseDurationInput('1hr 15min')).toBe(75);
    expect(parseDurationInput('bad')).toBeNull();
    expect(parseDurationInput('0')).toBeNull();
    expect(parseDurationInput('1:99')).toBeNull();

    expect(computeTimeEntryAmountMu(90, 12000)).toBe(18000);
    expect(minutesToQuantityMilli(90)).toBe(1500);

    const freeWs = await seedWorkspace(handle.db, { email: 'free-time@example.com', plan: 'free' });
    mockOrgSession(handle, freeWs, 'free');
    const res = await TIME_GET(jsonReq('http://localhost:3000/api/v1/time', 'GET'));
    expect(res.status).toBe(403);
  });

  it('supports live timer lifecycle (auto-stop prior timer), manual CRUD, org isolation, and 1-click invoice conversion', async () => {
    const ws = await seedWorkspace(handle.db, { email: 'pro-time@example.com', plan: 'pro' });
    const otherWs = await seedWorkspace(handle.db, { email: 'other-time@example.com', plan: 'pro' });

    const [clientA] = await handle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Acme Studio', email: 'ap@acme.test' })
      .returning();
    const [clientB] = await handle.db
      .insert(schema.clients)
      .values({ organizationId: ws.organization.id, name: 'Beta Co', email: 'ap@beta.test' })
      .returning();

    mockOrgSession(handle, ws, 'pro');

    // Start timer 1
    const t1Res = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'timer',
        clientId: clientA.id,
        projectName: 'Design Sprint',
        hourlyRate: 120,
        currencyCode: 'USD',
      })
    );
    expect(t1Res.status).toBe(201);
    const t1 = ((await t1Res.json()) as { entry: { id: string; isRunning: boolean } }).entry;
    expect(t1.isRunning).toBe(true);

    // Starting timer 2 auto-stops timer 1
    const t2Res = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'timer',
        clientId: clientA.id,
        projectName: 'QA Pass',
        hourlyRate: 120,
        currencyCode: 'USD',
      })
    );
    expect(t2Res.status).toBe(201);
    const t2 = ((await t2Res.json()) as { entry: { id: string; isRunning: boolean } }).entry;

    const [t1Reload] = await handle.db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.id, t1.id));
    expect(t1Reload.endedAt).not.toBeNull();
    expect(t1Reload.durationMinutes).toBeGreaterThanOrEqual(1);

    // Converting running timer -> 400
    const runConv = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', { entryIds: [t2.id] })
    );
    expect(runConv.status).toBe(400);

    // Stop timer 2 cleanly
    const stopRes = await TIME_PATCH(
      jsonReq(`http://localhost:3000/api/v1/time/${t2.id}`, 'PATCH', { action: 'stop' }),
      { params: Promise.resolve({ id: t2.id }) }
    );
    expect(stopRes.status).toBe(200);

    // Log 2 manual entries for Client A (same project) + 1 for Client B
    const m1Res = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'manual',
        entryDate: '2026-12-10',
        duration: '1h 30m',
        clientId: clientA.id,
        projectName: 'Web Build',
        description: 'Header & hero',
        hourlyRate: 100,
        currencyCode: 'USD',
      })
    );
    const m1 = ((await m1Res.json()) as { entry: { id: string } }).entry;

    const m2Res = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'manual',
        entryDate: '2026-12-11',
        duration: '0:30',
        clientId: clientA.id,
        projectName: 'Web Build',
        description: 'Mobile tweaks',
        hourlyRate: 100,
        currencyCode: 'USD',
      })
    );
    const m2 = ((await m2Res.json()) as { entry: { id: string } }).entry;

    const m3Res = await TIME_POST(
      jsonReq('http://localhost:3000/api/v1/time', 'POST', {
        mode: 'manual',
        entryDate: '2026-12-12',
        duration: '1.0',
        clientId: clientB.id,
        projectName: 'Audit',
        hourlyRate: 150,
        currencyCode: 'USD',
      })
    );
    const m3 = ((await m3Res.json()) as { entry: { id: string } }).entry;

    // GET surfaces unbilledByClient & lastRateByClient
    const getRes = await TIME_GET(jsonReq('http://localhost:3000/api/v1/time?status=unbilled', 'GET'));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      unbilledByClient: Array<{ clientId: string; totalMinutes: number }>;
      lastRateByClient: Record<string, { hourlyRate: number }>;
    };
    expect(getJson.unbilledByClient.length).toBe(2);
    expect(getJson.lastRateByClient[clientB.id].hourlyRate).toBe(150);

    // Org isolation check
    mockOrgSession(handle, otherWs, 'pro');
    const crossDel = await TIME_DELETE(
      jsonReq(`http://localhost:3000/api/v1/time/${m3.id}`, 'DELETE'),
      { params: Promise.resolve({ id: m3.id }) }
    );
    expect(crossDel.status).toBe(404);
    mockOrgSession(handle, ws, 'pro');

    // Mixed client convert -> 400
    const mixConv = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', { entryIds: [m1.id, m3.id] })
    );
    expect(mixConv.status).toBe(400);

    // Convert m1 + m2 grouped by_project -> 1 line item, 2.0 hours (quantityMilli = 2000), $200.00 (20000 mu)
    const convByProj = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', {
        entryIds: [m1.id, m2.id],
        groupBy: 'by_project',
      })
    );
    expect(convByProj.status).toBe(201);
    const invProj = (await convByProj.json()) as { invoiceId: string };
    const [dbInv] = await handle.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invProj.invoiceId));
    expect(dbInv.status).toBe('Draft');
    expect(dbInv.grandTotalMu).toBe(20000);

    const dbLines = await handle.db
      .select()
      .from(schema.invoiceLineItems)
      .where(eq(schema.invoiceLineItems.invoiceId, invProj.invoiceId));
    expect(dbLines).toHaveLength(1);
    expect(dbLines[0].unitType).toBe('hour');
    expect(dbLines[0].quantityMilli).toBe(2000);

    // Detailed conversion on m3 -> 1 line, quantityMilli = 1000, $150.00 (15000 mu)
    const convDet = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', {
        entryIds: [m3.id],
        groupBy: 'detailed',
      })
    );
    expect(convDet.status).toBe(201);

    // Double-bill guard -> 409; edit/delete billed -> 409
    const dupConv = await TIME_CONVERT_POST(
      jsonReq('http://localhost:3000/api/v1/time/convert', 'POST', { entryIds: [m1.id] })
    );
    expect(dupConv.status).toBe(409);

    const editBilled = await TIME_PATCH(
      jsonReq(`http://localhost:3000/api/v1/time/${m1.id}`, 'PATCH', { projectName: 'Nope' }),
      { params: Promise.resolve({ id: m1.id }) }
    );
    expect(editBilled.status).toBe(409);

    const delBilled = await TIME_DELETE(
      jsonReq(`http://localhost:3000/api/v1/time/${m1.id}`, 'DELETE'),
      { params: Promise.resolve({ id: m1.id }) }
    );
    expect(delBilled.status).toBe(409);
  });

  it('enforces /time robots disallow, More-only VoltAppNav placement, and noindex page metadata', () => {
    const robotsCfg = robots();
    const rules = Array.isArray(robotsCfg.rules) ? robotsCfg.rules : [robotsCfg.rules];
    expect(rules[0].disallow).toContain('/time');

    expect(timeMetadata.robots).toMatchObject({ index: false, follow: false });

    const navSrc = fs.readFileSync(path.resolve(__dirname, '../../components/VoltAppNav.tsx'), 'utf8');
    const primaryBlock = navSrc.slice(navSrc.indexOf('const PRIMARY_LINKS'), navSrc.indexOf('const MORE_KEYS'));
    expect(primaryBlock).not.toContain('/time');
    expect(navSrc).toContain("{ key: 'time', href: '/time', label: 'Time', icon: Clock }");

    const pageSrc = fs.readFileSync(path.resolve(__dirname, '../../app/time/page.tsx'), 'utf8');
    expect(pageSrc).toContain('id="main-content"');
  });
});
