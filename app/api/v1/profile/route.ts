import { eq } from 'drizzle-orm';
import { DEFAULT_BUSINESS_PROFILE } from '../../../../lib/storage';
import { writeAuditLog } from '../../../../lib/server/audit';
import { getDb } from '../../../../lib/server/db';
import { withOrgScope } from '../../../../lib/server/db/orgScope';
import * as schema from '../../../../lib/server/db/schema';
import {
  ApiError,
  assertSameOrigin,
  handleApiError,
  jsonNoStore,
  parseJsonBody,
  sanitizeErrorForLog,
} from '../../../../lib/server/http';
import { percentToBps } from '../../../../lib/server/money';
import { ProfileUpdateSchema } from '../../../../lib/server/schemas';
import { resolveCurrencySymbol, serializeProfile } from '../../../../lib/server/serializers';
import { assertPermission } from '../../../../lib/server/permissions';
import { enforceRateLimit } from '../../../../lib/server/rateLimit';
import { requireOrgContext } from '../../../../lib/server/session';
import { getObjectStorage } from '../../../../lib/server/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'workspace:read');
    const profileRow = await ctx.scoped.getDefaultProfile();
    return jsonNoStore({ profile: serializeProfile(profileRow) });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'profile:write');
    await enforceRateLimit({
      key: `profile-write:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 300,
      req,
    });

    const input = await parseJsonBody(req, ProfileUpdateSchema, 256_000);
    const db = getDb();
    const now = new Date();

    const DEFAULT_ACCENT_COLOR = '#111827';
    const DEFAULT_INVOICE_PREFIX = 'INV-';
    const requestedAccent = (input.brandAccentColor || DEFAULT_ACCENT_COLOR).toLowerCase();
    const requestedPrefix = input.invoiceNumberPrefix || DEFAULT_INVOICE_PREFIX;

    const currencyCode = input.defaultCurrency;
    const currencySymbol = resolveCurrencySymbol(
      currencyCode,
      input.defaultCurrencySymbol,
      '$'
    );
    const taxRateBps = percentToBps(input.defaultTaxRate);

    const matchesSignedInEmail =
      Boolean(ctx.user.emailVerified) &&
      input.email.trim().toLowerCase() === ctx.user.email.trim().toLowerCase();

    const { savedRow, previousLogoToDelete } = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      await scoped.lockOrgForUpdate();
      const existing = await scoped.getDefaultProfile();

      const existingAccent = (existing?.brandAccentColor || DEFAULT_ACCENT_COLOR).toLowerCase();
      const existingPrefix = existing?.invoiceNumberPrefix || DEFAULT_INVOICE_PREFIX;

      // Grandfather existing Free custom prefixes/colors; block NEW Free edits only.
      if (ctx.effectivePlan === 'free') {
        const isNewAccentEdit =
          requestedAccent !== DEFAULT_ACCENT_COLOR && requestedAccent !== existingAccent;
        const isNewPrefixEdit =
          requestedPrefix !== DEFAULT_INVOICE_PREFIX && requestedPrefix !== existingPrefix;
        if (isNewAccentEdit || isNewPrefixEdit) {
          throw new ApiError(
            403,
            'plan_required',
            'Custom brand accent colors and invoice number prefixes are included in Pro and Business plans.'
          );
        }
      }

      const prevLogo =
        input.clearLogo && existing?.logoStorageKey ? existing.logoStorageKey : null;
      const emailChanged =
        existing &&
        existing.email.trim().toLowerCase() !== input.email.trim().toLowerCase();

      let row: typeof schema.businessProfiles.$inferSelect;
      if (existing) {
        const [updated] = await tx
          .update(schema.businessProfiles)
          .set({
            name: input.name,
            ownerName: input.ownerName,
            email: input.email,
            ...(emailChanged
              ? {
                  emailVerified: matchesSignedInEmail,
                  emailVerifyTokenHash: null,
                  emailVerifyPending: null,
                  emailVerifyExpiresAt: null,
                }
              : matchesSignedInEmail && !existing.emailVerified
                ? { emailVerified: true }
                : {}),
            phone: input.phone,
            website: input.website,
            address: input.address,
            taxId: input.taxId,
            ...(input.clearLogo
              ? {
                  logoStorageKey: null,
                  logoContentType: null,
                  logoUpdatedAt: null,
                }
              : {}),
            defaultCurrency: currencyCode,
            defaultCurrencySymbol: currencySymbol,
            defaultTaxRateBps: taxRateBps,
            defaultPaymentTerms: input.defaultPaymentTerms,
            defaultNotes: input.defaultNotes,
            defaultTerms: input.defaultTerms,
            defaultTemplateStyle: input.defaultTemplateStyle,
            defaultInvoiceLanguage: input.defaultInvoiceLanguage,
            defaultPaymentLink: input.defaultPaymentLink,
            defaultPaymentInstructions: input.defaultPaymentInstructions,
            brandAccentColor: input.brandAccentColor,
            invoiceNumberPrefix: input.invoiceNumberPrefix || 'INV-',
            updatedAt: now,
          })
          .where(
            scoped.whereOrg(
              schema.businessProfiles,
              eq(schema.businessProfiles.id, existing.id)
            )
          )
          .returning();
        row = updated;
      } else {
        const [inserted] = await tx
          .insert(schema.businessProfiles)
          .values({
            organizationId: ctx.organization.id,
            name: input.name,
            ownerName: input.ownerName,
            email: input.email,
            phone: input.phone,
            website: input.website,
            address: input.address,
            taxId: input.taxId,
            defaultCurrency: currencyCode,
            defaultCurrencySymbol: currencySymbol,
            defaultTaxRateBps: taxRateBps,
            defaultPaymentTerms: input.defaultPaymentTerms,
            defaultNotes: input.defaultNotes,
            defaultTerms: input.defaultTerms,
            defaultTemplateStyle: input.defaultTemplateStyle,
            defaultInvoiceLanguage: input.defaultInvoiceLanguage,
            defaultPaymentLink: input.defaultPaymentLink,
            defaultPaymentInstructions: input.defaultPaymentInstructions,
            brandAccentColor: input.brandAccentColor,
            invoiceNumberPrefix: input.invoiceNumberPrefix || 'INV-',
            emailVerified: matchesSignedInEmail,
            isDefault: true,
          })
          .returning();
        row = inserted;
      }

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'profile.updated',
          entityType: 'business_profile',
          entityId: row.id,
          diff: {
            emailChanged: Boolean(emailChanged),
            brandAccentChanged: requestedAccent !== existingAccent,
            prefixChanged: requestedPrefix !== existingPrefix,
            paymentInstructionsChanged:
              (existing?.defaultPaymentInstructions || '') !== input.defaultPaymentInstructions,
            clearedLogo: Boolean(input.clearLogo),
          },
          req,
        },
        tx
      );

      return { savedRow: row, previousLogoToDelete: prevLogo };
    });

    // External object-storage cleanup runs AFTER commit so tx rollback never orphans a logo.
    if (previousLogoToDelete) {
      await getObjectStorage()
        .delete(previousLogoToDelete)
        .catch((err) =>
          console.error('[profile] failed deleting cleared logo:', sanitizeErrorForLog(err))
        );
    }

    return jsonNoStore({ profile: serializeProfile(savedRow) });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await requireOrgContext(req);
    assertPermission(ctx, 'profile:write');
    await enforceRateLimit({
      key: `profile-write:${ctx.organization.id}`,
      limit: 30,
      windowSeconds: 300,
      req,
    });

    const db = getDb();
    const now = new Date();
    const def = DEFAULT_BUSINESS_PROFILE;

    const resetValues = {
      name: def.name,
      ownerName: def.ownerName,
      email: def.email,
      phone: def.phone,
      website: def.website,
      address: def.address,
      taxId: def.taxId ?? '',
      logoStorageKey: null,
      logoContentType: null,
      logoUpdatedAt: null,
      defaultCurrency: def.defaultCurrency,
      defaultCurrencySymbol: def.defaultCurrencySymbol,
      defaultTaxRateBps: percentToBps(def.defaultTaxRate),
      defaultPaymentTerms: def.defaultPaymentTerms,
      defaultNotes: def.defaultNotes,
      defaultTerms: def.defaultTerms,
      defaultTemplateStyle: def.defaultTemplateStyle ?? ('classic' as const),
      defaultInvoiceLanguage: def.defaultInvoiceLanguage ?? ('en' as const),
      defaultPaymentLink: '',
      defaultPaymentInstructions: '',
      brandAccentColor: '#111827',
      invoiceNumberPrefix: 'INV-',
      emailVerified: false,
      emailVerifyTokenHash: null,
      emailVerifyPending: null,
      emailVerifyExpiresAt: null,
      updatedAt: now,
    };

    const { savedRow, previousLogoKey } = await db.transaction(async (tx) => {
      const scoped = withOrgScope(ctx.organization.id, tx);
      await scoped.lockOrgForUpdate();
      const existing = await scoped.getDefaultProfile();
      const prevKey = existing?.logoStorageKey ?? null;

      let row: typeof schema.businessProfiles.$inferSelect;
      if (existing) {
        const [updated] = await tx
          .update(schema.businessProfiles)
          .set(resetValues)
          .where(
            scoped.whereOrg(
              schema.businessProfiles,
              eq(schema.businessProfiles.id, existing.id)
            )
          )
          .returning();
        row = updated;
      } else {
        const [inserted] = await tx
          .insert(schema.businessProfiles)
          .values({
            organizationId: ctx.organization.id,
            ...resetValues,
            isDefault: true,
          })
          .returning();
        row = inserted;
      }

      await writeAuditLog(
        {
          organizationId: ctx.organization.id,
          actorUserId: ctx.user.id,
          actorType: 'user',
          actorRole: ctx.role,
          action: 'profile.reset',
          entityType: 'business_profile',
          entityId: row.id,
          diff: { clearedLogo: Boolean(prevKey) },
          req,
        },
        tx
      );

      return { savedRow: row, previousLogoKey: prevKey };
    });

    // External object-storage cleanup runs AFTER commit so tx rollback never orphans a logo.
    if (previousLogoKey) {
      await getObjectStorage()
        .delete(previousLogoKey)
        .catch((err) =>
          console.error('[profile] failed deleting logo on reset:', sanitizeErrorForLog(err))
        );
    }

    return jsonNoStore({ profile: serializeProfile(savedRow) });
  } catch (err) {
    return handleApiError(err);
  }
}
