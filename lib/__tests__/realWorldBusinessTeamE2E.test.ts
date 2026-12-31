import { and, asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as BILLING_SEATS_POST } from '../../app/api/billing/seats/route';
import { POST as INVOICE_APPROVE_POST } from '../../app/api/v1/invoices/[id]/approve/route';
import { DELETE as INVOICE_DELETE } from '../../app/api/v1/invoices/[id]/route';
import { POST as INVOICE_SEND_EMAIL_POST } from '../../app/api/v1/invoices/[id]/send-email/route';
import { POST as INVOICES_POST } from '../../app/api/v1/invoices/route';
import { PATCH as APPROVAL_POLICY_PATCH } from '../../app/api/v1/team/approval-policy/route';
import { POST as INVITE_ACCEPT_POST } from '../../app/api/v1/team/invitations/[id]/accept/route';
import { POST as INVITE_POST } from '../../app/api/v1/team/invitations/route';
import { GET as TEAM_GET } from '../../app/api/v1/team/route';
import { POST as WORKSPACE_SWITCH_POST } from '../../app/api/v1/workspace/switch/route';
import { GET as WORKSPACES_OVERVIEW_GET } from '../../app/api/v1/workspaces/overview/route';
import { getEffectivePlan, getTrialInfo } from '../entitlements';
import type { OrgRole } from '../roles';
import { withOrgScope } from '../server/db/orgScope';
import * as schema from '../server/db/schema';
import { setResendClientForTests } from '../server/email';
import { ApiError } from '../server/http';
import { resetRateLimitStoreForTests } from '../server/rateLimit';
import * as sessionModule from '../server/session';
import type { AuthenticatedIdentity, OrgContext } from '../server/session';
import { createTestDb, type TestDbHandle } from './helpers/testDb';

const ORIGIN = 'http://localhost:3000';

function makeReq(
  url: string,
  method: string,
  opts: { userId: string; body?: unknown }
): Request {
  return new Request(url, {
    method,
    headers: {
      origin: ORIGIN,
      'x-test-user': opts.userId,
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

describe('Real-World 2-User Business Team, Dual Approval & Multi-Currency Workspace E2E', () => {
  let dbHandle: TestDbHandle | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStoreForTests();
    setResendClientForTests(null);
    process.env.RESEND_API_KEY = 're_test_mock_key';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setResendClientForTests(null);
    resetRateLimitStoreForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
    if (dbHandle) {
      await dbHandle.close();
      dbHandle = null;
    }
  });

  it('runs full 2-user Business invite, seat caps, dual approval, RBAC denials, and USD/CAD overview isolation in PGlite', async () => {
    dbHandle = await createTestDb();
    const db = dbHandle.db;
    const now = new Date();
    const futureDueDate = new Date(now.getTime() + 14 * 86_400_000).toISOString().slice(0, 10);
    const todayIso = now.toISOString().slice(0, 10);

    // Seed 2 Business workspaces: Workspace 1 (USD) & Workspace 2 (CAD)
    const ws1Id = 'org_rw_usd';
    const ws2Id = 'org_rw_cad';
    const ownerAId = 'usr_owner_a';
    const userBId = 'usr_approver_b';
    const viewerCId = 'usr_viewer_c';

    await db.insert(schema.organization).values([
      {
        id: ws1Id,
        name: 'Acme US Studio',
        slug: 'acme-us-studio',
        type: 'team',
        plan: 'business',
        subscriptionStatus: 'active',
        billingProvider: 'dodo',
        billingCustomerId: 'cus_rw_usd',
        billingSubscriptionId: 'sub_rw_usd',
        billingInterval: 'month',
        seatsPurchased: 3,
      },
      {
        id: ws2Id,
        name: 'Acme North CAD',
        slug: 'acme-north-cad',
        type: 'team',
        plan: 'business',
        subscriptionStatus: 'active',
        billingProvider: 'dodo',
        billingCustomerId: 'cus_rw_cad',
        billingSubscriptionId: 'sub_rw_cad',
        billingInterval: 'month',
        seatsPurchased: 3,
      },
    ]);

    await db.insert(schema.user).values([
      {
        id: ownerAId,
        name: 'Alice Owner',
        email: 'alice@acme.test',
        emailVerified: true,
        activeOrganizationId: ws1Id,
      },
      {
        id: userBId,
        name: 'Bob Controller',
        email: 'bob@acme.test',
        emailVerified: true,
        activeOrganizationId: null,
      },
      {
        id: viewerCId,
        name: 'Cara Viewer',
        email: 'cara@acme.test',
        emailVerified: true,
        activeOrganizationId: ws1Id,
      },
    ]);

    await db.insert(schema.session).values([
      {
        id: 'sess_owner_a',
        token: 'tok_sess_owner_a',
        userId: ownerAId,
        activeOrganizationId: ws1Id,
        expiresAt: new Date(now.getTime() + 86_400_000),
      },
      {
        id: 'sess_user_b',
        token: 'tok_sess_user_b',
        userId: userBId,
        activeOrganizationId: null,
        expiresAt: new Date(now.getTime() + 86_400_000),
      },
      {
        id: 'sess_viewer_c',
        token: 'tok_sess_viewer_c',
        userId: viewerCId,
        activeOrganizationId: ws1Id,
        expiresAt: new Date(now.getTime() + 86_400_000),
      },
    ]);

    await db.insert(schema.member).values([
      { id: 'mem_a_ws1', organizationId: ws1Id, userId: ownerAId, role: 'owner' },
      { id: 'mem_a_ws2', organizationId: ws2Id, userId: ownerAId, role: 'owner' },
      { id: 'mem_c_ws1', organizationId: ws1Id, userId: viewerCId, role: 'viewer' },
    ]);

    await db.insert(schema.businessProfiles).values([
      {
        organizationId: ws1Id,
        name: 'Acme US Studio LLC',
        ownerName: 'Alice Owner',
        email: 'alice@acme.test',
        emailVerified: true,
        taxId: '12-3456789',
        defaultCurrency: 'USD',
        defaultCurrencySymbol: '$',
        defaultTaxRateBps: 0,
        defaultPaymentTerms: 'Net 15 Days',
        defaultTemplateStyle: 'classic',
        defaultInvoiceLanguage: 'en',
        isDefault: true,
      },
      {
        organizationId: ws2Id,
        name: 'Acme North Inc.',
        ownerName: 'Alice Owner',
        email: 'alice@acme.test',
        emailVerified: true,
        taxId: '123456789RT0001',
        defaultCurrency: 'CAD',
        defaultCurrencySymbol: 'CA$',
        defaultTaxRateBps: 0,
        defaultPaymentTerms: 'Net 15 Days',
        defaultTemplateStyle: 'classic',
        defaultInvoiceLanguage: 'en',
        isDefault: true,
      },
    ]);

    // DB-backed session resolver so every handler observes live Postgres org/role/metadata mutations
    vi.spyOn(sessionModule, 'getAuthenticatedIdentity').mockImplementation(
      async (req?: Request): Promise<AuthenticatedIdentity | null> => {
        const userId = req?.headers.get('x-test-user');
        if (!userId) return null;
        const [u] = await db
          .select()
          .from(schema.user)
          .where(eq(schema.user.id, userId))
          .limit(1);
        if (!u) return null;
        const [sess] = await db
          .select({ id: schema.session.id, activeOrganizationId: schema.session.activeOrganizationId })
          .from(schema.session)
          .where(eq(schema.session.userId, u.id))
          .limit(1);
        return {
          user: {
            id: u.id,
            email: u.email,
            emailVerified: u.emailVerified,
            name: u.name,
            image: u.image,
            trialClaimedAt: u.trialClaimedAt,
            activeOrganizationId: sess?.activeOrganizationId ?? u.activeOrganizationId,
          },
          sessionId: sess?.id ?? `sess_${u.id}`,
          provider: 'better-auth',
        };
      }
    );

    vi.spyOn(sessionModule, 'requireOrgContext').mockImplementation(
      async (req?: Request): Promise<OrgContext> => {
        const userId = req?.headers.get('x-test-user');
        if (!userId) {
          throw new ApiError(401, 'unauthorized', 'Missing test user');
        }
        const [u] = await db
          .select()
          .from(schema.user)
          .where(eq(schema.user.id, userId))
          .limit(1);
        if (!u) {
          throw new ApiError(401, 'unauthorized', 'User not found');
        }
        const [sess] = await db
          .select()
          .from(schema.session)
          .where(eq(schema.session.userId, u.id))
          .limit(1);
        const memberships = await db
          .select()
          .from(schema.member)
          .where(eq(schema.member.userId, u.id))
          .orderBy(asc(schema.member.createdAt));
        if (memberships.length === 0) {
          throw new ApiError(403, 'forbidden', 'No workspace membership');
        }
        const preferredOrgId = sess?.activeOrganizationId ?? u.activeOrganizationId;
        const chosen =
          memberships.find((m) => m.organizationId === preferredOrgId) ?? memberships[0];
        const [org] = await db
          .select()
          .from(schema.organization)
          .where(eq(schema.organization.id, chosen.organizationId))
          .limit(1);
        if (!org) {
          throw new ApiError(404, 'not_found', 'Org not found');
        }
        const current = new Date();
        return {
          user: {
            id: u.id,
            email: u.email,
            emailVerified: u.emailVerified,
            name: u.name,
            image: u.image,
            trialClaimedAt: u.trialClaimedAt,
          },
          sessionId: sess?.id ?? `sess_${u.id}`,
          organization: org,
          role: chosen.role as OrgRole,
          effectivePlan: getEffectivePlan(org, current),
          trial: getTrialInfo(org, current),
          scoped: withOrgScope(org.id, db),
        };
      }
    );

    const resendSendSpy = vi.fn(async () => ({
      data: { id: 're_mock_msg_1' },
      error: null,
      headers: null,
    }));
    setResendClientForTests({ emails: { send: resendSendSpy } } as never);

    // 1. Owner A invites B as free-seat Approver to Workspace 1 (USD)
    const invBRes = await INVITE_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
        userId: ownerAId,
        body: { email: 'bob@acme.test', role: 'approver' },
      })
    );
    expect(invBRes.status).toBe(201);
    const invBJson = (await invBRes.json()) as { invitation: { id: string; role: string } };
    expect(invBJson.invitation.role).toBe('approver');

    // Paid seats remain 2 active (Owner A + Viewer C); freeSeats has 0 active + 1 pending (limit 5)
    const teamBeforeAccept = (await (
      await TEAM_GET(makeReq(`${ORIGIN}/api/v1/team`, 'GET', { userId: ownerAId }))
    ).json()) as {
      seats: {
        purchased: number;
        activeMembers: number;
        pendingInvites: number;
        used: number;
        available: number;
        freeSeats: { active: number; pending: number; limit: number };
      };
    };
    expect(teamBeforeAccept.seats).toEqual({
      purchased: 3,
      activeMembers: 2,
      pendingInvites: 0,
      used: 2,
      available: 1,
      freeSeats: { active: 0, pending: 1, limit: 5 },
    });

    // 2. B accepts the invitation into Workspace 1
    const acceptBRes = await INVITE_ACCEPT_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations/${invBJson.invitation.id}/accept`, 'POST', {
        userId: userBId,
      }),
      { params: Promise.resolve({ id: invBJson.invitation.id }) }
    );
    expect(acceptBRes.status).toBe(200);
    const acceptBJson = (await acceptBRes.json()) as { ok: boolean; organizationId: string; role: string };
    expect(acceptBJson).toMatchObject({ ok: true, organizationId: ws1Id, role: 'approver' });

    // 3. Verify paid seat cap (3 included paid seats: Owner A + Viewer C + 1 paid invite -> 4th paid rejected 402)
    const paidInv1 = await INVITE_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
        userId: ownerAId,
        body: { email: 'member1@acme.test', role: 'member' },
      })
    );
    expect(paidInv1.status).toBe(201);

    const paidInvOverflow = await INVITE_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
        userId: ownerAId,
        body: { email: 'member2@acme.test', role: 'member' },
      })
    );
    expect(paidInvOverflow.status).toBe(402);
    expect((await paidInvOverflow.json()).error).toBe('seat_limit_reached');

    // Verify free Accountant/Approver seats do NOT consume paid seats up to MAX_FREE_OBSERVER_SEATS (5)
    for (let i = 1; i <= 4; i++) {
      const role = i % 2 === 0 ? 'approver' : 'accountant';
      const freeRes = await INVITE_POST(
        makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
          userId: ownerAId,
          body: { email: `free-${i}@acme.test`, role },
        })
      );
      expect(freeRes.status).toBe(201);
    }

    const freeOverflow = await INVITE_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
        userId: ownerAId,
        body: { email: 'free-overflow@acme.test', role: 'accountant' },
      })
    );
    expect(freeOverflow.status).toBe(402);
    expect((await freeOverflow.json()).error).toBe('seat_limit_reached');

    const teamAtCap = (await (
      await TEAM_GET(makeReq(`${ORIGIN}/api/v1/team`, 'GET', { userId: ownerAId }))
    ).json()) as {
      seats: {
        purchased: number;
        activeMembers: number;
        pendingInvites: number;
        used: number;
        available: number;
        freeSeats: { active: number; pending: number; limit: number };
      };
    };
    expect(teamAtCap.seats).toEqual({
      purchased: 3,
      activeMembers: 2,
      pendingInvites: 1,
      used: 3,
      available: 0,
      freeSeats: { active: 1, pending: 4, limit: 5 },
    });

    // 4. Enable Dual Approval (threshold $1,000 / 100000 cents) via /api/v1/team/approval-policy
    const policyRes = await APPROVAL_POLICY_PATCH(
      makeReq(`${ORIGIN}/api/v1/team/approval-policy`, 'PATCH', {
        userId: ownerAId,
        body: {
          enabled: true,
          thresholdMu: 100_000,
          requireDifferentApprover: true,
          currencyCode: 'USD',
        },
      })
    );
    expect(policyRes.status).toBe(200);
    const policyJson = (await policyRes.json()) as {
      dualApproval: { enabled: boolean; thresholdMu: number; requireDifferentApprover: boolean; currencyCode: string };
    };
    expect(policyJson.dualApproval).toEqual({
      enabled: true,
      thresholdMu: 100_000,
      requireDifferentApprover: true,
      currencyCode: 'USD',
    });

    // 5. Owner A creates a $1,500.00 Draft invoice in Workspace 1 (USD)
    const invCreateRes = await INVOICES_POST(
      makeReq(`${ORIGIN}/api/v1/invoices`, 'POST', {
        userId: ownerAId,
        body: {
          invoiceNumber: 'INV-RW-USD-1500',
          date: todayIso,
          dueDate: futureDueDate,
          status: 'Draft',
          currencyCode: 'USD',
          currencySymbol: '$',
          clientName: 'Global Client Inc',
          clientEmail: 'ap@globalclient.test',
          lineItems: [
            {
              description: 'Quarterly Advisory Retainer',
              quantity: 1,
              unitType: 'flat',
              unitPrice: 1500,
              discount: 0,
              taxable: false,
            },
          ],
        },
      })
    );
    expect(invCreateRes.status).toBe(201);
    const invCreateJson = (await invCreateRes.json()) as {
      invoice: { id: string; grandTotal: number; currencyCode: string };
    };
    expect(invCreateJson.invoice.grandTotal).toBe(1500);
    const usdInvoiceId = invCreateJson.invoice.id;

    // 6. Role boundary denials (Viewer C & Approver B)
    const approverBillingDenied = await BILLING_SEATS_POST(
      makeReq(`${ORIGIN}/api/billing/seats`, 'POST', {
        userId: userBId,
        body: { seats: 4 },
      })
    );
    expect(approverBillingDenied.status).toBe(403);

    const viewerBillingDenied = await BILLING_SEATS_POST(
      makeReq(`${ORIGIN}/api/billing/seats`, 'POST', {
        userId: viewerCId,
        body: { seats: 4 },
      })
    );
    expect(viewerBillingDenied.status).toBe(403);

    const approverDeleteDenied = await INVOICE_DELETE(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}`, 'DELETE', { userId: userBId }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(approverDeleteDenied.status).toBe(403);

    const viewerDeleteDenied = await INVOICE_DELETE(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}`, 'DELETE', { userId: viewerCId }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(viewerDeleteDenied.status).toBe(403);

    const viewerApproveDenied = await INVOICE_APPROVE_POST(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}/approve`, 'POST', {
        userId: viewerCId,
        body: { note: 'Trying as viewer' },
      }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(viewerApproveDenied.status).toBe(403);

    const approverPolicyDenied = await APPROVAL_POLICY_PATCH(
      makeReq(`${ORIGIN}/api/v1/team/approval-policy`, 'PATCH', {
        userId: userBId,
        body: { enabled: false },
      })
    );
    expect(approverPolicyDenied.status).toBe(403);

    // 7. Owner A self-approve MUST be rejected (403)
    const selfApproveRes = await INVOICE_APPROVE_POST(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}/approve`, 'POST', {
        userId: ownerAId,
        body: { note: 'Self approving' },
      }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(selfApproveRes.status).toBe(403);

    // 8. Owner A send-email BEFORE approval MUST be rejected (403) and Resend NOT called
    // Clear the 6 mocked team invite emails first so this asserts only send-email traffic.
    expect(resendSendSpy).toHaveBeenCalledTimes(6);
    resendSendSpy.mockClear();
    const preApproveSendRes = await INVOICE_SEND_EMAIL_POST(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}/send-email`, 'POST', {
        userId: ownerAId,
        body: { to: 'ap@globalclient.test', note: 'Early send attempt' },
      }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(preApproveSendRes.status).toBe(403);
    expect(resendSendSpy).not.toHaveBeenCalled();

    // 9. Approver B approves MUST succeed (200)
    const approverApproveRes = await INVOICE_APPROVE_POST(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}/approve`, 'POST', {
        userId: userBId,
        body: { note: 'Approved per contract SOW' },
      }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(approverApproveRes.status).toBe(200);
    const approveJson = (await approverApproveRes.json()) as {
      ok: boolean;
      approval: { approvedByUserId: string; approvedByRole: string };
    };
    expect(approveJson.ok).toBe(true);
    expect(approveJson.approval.approvedByUserId).toBe(userBId);
    expect(approveJson.approval.approvedByRole).toBe('approver');

    // 10. Owner A send-email AFTER approval MUST succeed (200) with Resend mocked
    const postApproveSendRes = await INVOICE_SEND_EMAIL_POST(
      makeReq(`${ORIGIN}/api/v1/invoices/${usdInvoiceId}/send-email`, 'POST', {
        userId: ownerAId,
        body: { to: 'ap@globalclient.test', note: 'Invoice ready for payment' },
      }),
      { params: Promise.resolve({ id: usdInvoiceId }) }
    );
    expect(postApproveSendRes.status).toBe(200);
    expect(resendSendSpy).toHaveBeenCalledTimes(1);
    const sendJson = (await postApproveSendRes.json()) as { ok: boolean; newStatus: string };
    expect(sendJson.ok).toBe(true);
    expect(sendJson.newStatus).toBe('Sent');

    // Confirm invoice is now Sent in DB
    const [usdInvRow] = await db
      .select()
      .from(schema.invoices)
      .where(and(eq(schema.invoices.id, usdInvoiceId), eq(schema.invoices.organizationId, ws1Id)));
    expect(usdInvRow.status).toBe('Sent');
    expect(usdInvRow.grandTotalMu).toBe(150_000);

    // 11. Switch Owner A to Workspace 2 (CAD), invite User B as Accountant, accept, create CAD 2,200 invoice
    const switchRes = await WORKSPACE_SWITCH_POST(
      makeReq(`${ORIGIN}/api/v1/workspace/switch`, 'POST', {
        userId: ownerAId,
        body: { organizationId: ws2Id },
      })
    );
    expect(switchRes.status).toBe(200);

    const invBWs2Res = await INVITE_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations`, 'POST', {
        userId: ownerAId,
        body: { email: 'bob@acme.test', role: 'accountant' },
      })
    );
    expect(invBWs2Res.status).toBe(201);
    const invBWs2Json = (await invBWs2Res.json()) as { invitation: { id: string } };

    const acceptBWs2Res = await INVITE_ACCEPT_POST(
      makeReq(`${ORIGIN}/api/v1/team/invitations/${invBWs2Json.invitation.id}/accept`, 'POST', {
        userId: userBId,
      }),
      { params: Promise.resolve({ id: invBWs2Json.invitation.id }) }
    );
    expect(acceptBWs2Res.status).toBe(200);

    const cadInvRes = await INVOICES_POST(
      makeReq(`${ORIGIN}/api/v1/invoices`, 'POST', {
        userId: ownerAId,
        body: {
          invoiceNumber: 'INV-RW-CAD-2200',
          date: todayIso,
          dueDate: futureDueDate,
          status: 'Sent',
          currencyCode: 'CAD',
          currencySymbol: 'CA$',
          clientName: 'Maple Corp',
          clientEmail: 'ap@maple.test',
          lineItems: [
            {
              description: 'Toronto Implementation',
              quantity: 1,
              unitType: 'flat',
              unitPrice: 2200,
              discount: 0,
              taxable: false,
            },
          ],
        },
      })
    );
    expect(cadInvRes.status).toBe(201);

    // 12. Verify GET /api/v1/workspaces/overview keeps USD and CAD rollups strictly isolated
    const overviewRes = await WORKSPACES_OVERVIEW_GET(
      makeReq(`${ORIGIN}/api/v1/workspaces/overview`, 'GET', { userId: userBId })
    );
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      workspaces: Array<{
        id: string;
        role: string;
        openCount: number;
        openTotalByCurrency: Record<string, number>;
      }>;
      summary: {
        totalWorkspaces: number;
        openByCurrency: Record<string, number>;
      };
    };

    expect(overview.summary.totalWorkspaces).toBe(2);
    expect(overview.summary.openByCurrency).toEqual({
      USD: 150_000,
      CAD: 220_000,
    });

    const usdWs = overview.workspaces.find((w) => w.id === ws1Id);
    const cadWs = overview.workspaces.find((w) => w.id === ws2Id);
    expect(usdWs?.role).toBe('approver');
    expect(usdWs?.openTotalByCurrency).toEqual({ USD: 150_000 });
    expect(cadWs?.role).toBe('accountant');
    expect(cadWs?.openTotalByCurrency).toEqual({ CAD: 220_000 });

    // Sanity: zero cross-currency sum leaked into either bucket
    expect(Object.values(overview.summary.openByCurrency)).not.toContain(370_000);

    // Also verify audit trail captured the invite, accept, policy change, approval, and send
    const ws1Audits = await db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.organizationId, ws1Id));
    const actions = new Set(ws1Audits.map((a) => a.action));
    expect(actions.has('team.invitation_created')).toBe(true);
    expect(actions.has('team.invitation_accepted')).toBe(true);
    expect(actions.has('team.dual_approval_updated')).toBe(true);
    expect(actions.has('invoice.approved')).toBe(true);
    expect(actions.has('invoice.sent_email')).toBe(true);
  });
});
