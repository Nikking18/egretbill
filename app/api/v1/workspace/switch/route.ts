import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../../../../lib/server/db';
import * as schema from '../../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
} from '../../../../../lib/server/http';
import { isMemberSeatActive, getAuthenticatedIdentity } from '../../../../../lib/server/session';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SwitchWorkspaceSchema = z.object({
  organizationId: z.string().min(1).max(120),
});

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const identity = await getAuthenticatedIdentity(req);
    if (!identity || !identity.user.emailVerified) {
      throw new ApiError(
        401,
        'unauthorized',
        'Please sign in to access your cloud workspace.'
      );
    }
    const userId = identity.user.id;
    await enforceRateLimit({
      key: `ws-switch:${userId}`,
      limit: 30,
      windowSeconds: 60,
      req,
    });
    const { organizationId } = await parseJsonBody(req, SwitchWorkspaceSchema, 4_000);

    const db = getDb();
    const now = new Date();

    const membership = await db.transaction(async (tx) => {
      await tx
        .select({ id: schema.user.id })
        .from(schema.user)
        .where(eq(schema.user.id, userId))
        .for('update');

      const [memberRow] = await tx
        .select({
          memberId: schema.member.id,
          organizationId: schema.member.organizationId,
          role: schema.member.role,
          org: schema.organization,
        })
        .from(schema.member)
        .innerJoin(
          schema.organization,
          eq(schema.member.organizationId, schema.organization.id)
        )
        .where(
          and(
            eq(schema.member.userId, userId),
            eq(schema.member.organizationId, organizationId)
          )
        )
        .limit(1);

      if (!memberRow) {
        throw new ApiError(
          403,
          'forbidden',
          'You do not belong to the requested workspace.'
        );
      }

      const seatActive = await isMemberSeatActive(
        tx,
        memberRow.org,
        memberRow.memberId,
        memberRow.role,
        now
      );
      if (!seatActive) {
        throw new ApiError(
          403,
          'plan_required',
          'Your workspace seat is currently inactive because the workspace plan or seat count changed. Ask the workspace owner to upgrade or add a seat.'
        );
      }

      await tx
        .update(schema.user)
        .set({
          activeOrganizationId: organizationId,
          updatedAt: now,
        })
        .where(eq(schema.user.id, userId));

      if (identity.sessionId && !identity.sessionId.startsWith('clerk:')) {
        await tx
          .update(schema.session)
          .set({
            activeOrganizationId: organizationId,
            updatedAt: now,
          })
          .where(eq(schema.session.id, identity.sessionId));
      }

      return memberRow;
    });

    return jsonNoStore({ ok: true, organizationId, role: membership.role });
  } catch (err) {
    return handleApiError(err);
  }
}
