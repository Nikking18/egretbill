import { randomBytes } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { ensureDbReady, getDb } from '../../../../../lib/server/db';
import { withOrgScope } from '../../../../../lib/server/db/orgScope';
import * as schema from '../../../../../lib/server/db/schema';
import { hashVerificationToken } from '../../../../../lib/server/delivery';
import { sendReplyToVerificationEmail } from '../../../../../lib/server/email';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  resolveAppOrigin,
} from '../../../../../lib/server/http';
import { clientIp, dailyIpHash } from '../../../../../lib/server/ip';
import { assertPermission } from '../../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../../lib/server/rateLimit';
import { CONTROL_CHARS_RE, SINGLE_EMAIL_RE } from '../../../../../lib/server/schemas';
import { requireOrgContext } from '../../../../../lib/server/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'profile:write');
    await enforceRateLimit({
      key: `verify-email:${ctx.organization.id}`,
      limit: 5,
      windowSeconds: 900,
      req,
    });

    if (ctx.organization.emailSendingPaused) {
      throw new ApiError(
        403,
        'sending_paused',
        ctx.organization.emailPauseReason ||
          'Email sending for this workspace is temporarily paused due to recent bounces or spam complaints.'
      );
    }

    const db = getDb();
    const now = new Date();
    const rawToken = randomBytes(24).toString('base64url');
    const tokenHash = hashVerificationToken(rawToken);
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const outcome = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      const lockedOrg = await scoped.lockOrgForUpdate();
      if (!lockedOrg) {
        throw new ApiError(404, 'not_found', 'Workspace not found.');
      }
      if (lockedOrg.emailSendingPaused) {
        throw new ApiError(
          403,
          'sending_paused',
          lockedOrg.emailPauseReason ||
            'Email sending for this workspace is temporarily paused due to recent bounces or spam complaints.'
        );
      }
      const profile = await scoped.getDefaultProfile();
      if (!profile) {
        throw new ApiError(
          400,
          'validation_error',
          'Save your business profile before verifying email.'
        );
      }

      const rawEmail = profile.email || '';
      const targetEmail = rawEmail.trim().toLowerCase();
      if (
        !targetEmail ||
        CONTROL_CHARS_RE.test(rawEmail) ||
        targetEmail.length > 254 ||
        !SINGLE_EMAIL_RE.test(targetEmail)
      ) {
        throw new ApiError(
          400,
          'validation_error',
          'Please save a valid single business email in Business Settings before verifying it.'
        );
      }

      // Auto-verify immediately if it matches the authenticated user's verified login email
      if (ctx.user.emailVerified && targetEmail === ctx.user.email.trim().toLowerCase()) {
        await tx
          .update(schema.businessProfiles)
          .set({
            emailVerified: true,
            emailVerifyTokenHash: null,
            emailVerifyPending: null,
            emailVerifyExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.businessProfiles.organizationId, ctx.organization.id),
              eq(schema.businessProfiles.id, profile.id)
            )
          );

        return { autoVerified: true as const, targetEmail, businessName: profile.name || ctx.organization.name };
      }

      await tx
        .update(schema.businessProfiles)
        .set({
          emailVerifyTokenHash: tokenHash,
          emailVerifyPending: targetEmail,
          emailVerifyExpiresAt: expiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.businessProfiles.organizationId, ctx.organization.id),
            eq(schema.businessProfiles.id, profile.id)
          )
        );

      return { autoVerified: false as const, targetEmail, businessName: profile.name || ctx.organization.name };
    });

    if (outcome.autoVerified) {
      return jsonNoStore({ verified: true, email: outcome.targetEmail, autoVerified: true });
    }

    const verifyUrl = `${resolveAppOrigin(req)}/api/v1/profile/verify-email?token=${encodeURIComponent(rawToken)}`;
    await sendReplyToVerificationEmail({
      email: outcome.targetEmail,
      businessName: outcome.businessName,
      verifyUrl,
    });

    return jsonNoStore({
      verified: false,
      sent: true,
      email: outcome.targetEmail,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function GET(req: Request) {
  try {
    await enforceRateLimit({
      key: `verify-email-get:${dailyIpHash(clientIp(req.headers))}`,
      limit: 20,
      windowSeconds: 900,
      req,
    });
  } catch (err) {
    return handleApiError(err);
  }

  const origin = resolveAppOrigin(req);
  const { searchParams } = new URL(req.url);
  const token = searchParams.get('token')?.trim() || '';

  if (!token || token.length < 16) {
    return NextResponse.redirect(`${origin}/builder?email_verify=invalid`, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const db = await ensureDbReady();
  const tokenHash = hashVerificationToken(token);
  const now = new Date();

  const [profile] = await db
    .select()
    .from(schema.businessProfiles)
    .where(eq(schema.businessProfiles.emailVerifyTokenHash, tokenHash))
    .limit(1);

  if (
    !profile ||
    !profile.emailVerifyExpiresAt ||
    profile.emailVerifyExpiresAt.getTime() <= now.getTime()
  ) {
    return NextResponse.redirect(`${origin}/builder?email_verify=expired`, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const [consumed] = await db
    .update(schema.businessProfiles)
    .set({
      emailVerified: true,
      email: profile.emailVerifyPending || profile.email,
      emailVerifyTokenHash: null,
      emailVerifyPending: null,
      emailVerifyExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.businessProfiles.organizationId, profile.organizationId),
        eq(schema.businessProfiles.id, profile.id),
        eq(schema.businessProfiles.emailVerifyTokenHash, tokenHash),
        gt(schema.businessProfiles.emailVerifyExpiresAt, now)
      )
    )
    .returning({ id: schema.businessProfiles.id });

  if (!consumed) {
    return NextResponse.redirect(`${origin}/builder?email_verify=expired`, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  return NextResponse.redirect(`${origin}/builder?email_verify=verified`, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
