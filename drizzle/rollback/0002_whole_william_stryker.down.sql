-- Reversible rollback for 0002_whole_william_stryker.sql

DROP INDEX IF EXISTS "deliveries_provider_msg_idx";
DROP INDEX IF EXISTS "deliveries_org_created_idx";
DROP INDEX IF EXISTS "deliveries_invoice_created_idx";
DROP TABLE IF EXISTS "invoice_deliveries";

ALTER TABLE "user" DROP CONSTRAINT IF EXISTS "user_clerk_user_id_unique";
ALTER TABLE "user" DROP COLUMN IF EXISTS "active_organization_id";
ALTER TABLE "user" DROP COLUMN IF EXISTS "clerk_user_id";

ALTER TABLE "organization" DROP COLUMN IF EXISTS "email_pause_reason";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "email_sending_paused";

ALTER TABLE "invoices" DROP COLUMN IF EXISTS "sent_at";
ALTER TABLE "invoices" DROP COLUMN IF EXISTS "payment_link";

ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "invoice_number_prefix";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "brand_accent_color";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "default_payment_link";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "email_verify_expires_at";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "email_verify_pending";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "email_verify_token_hash";
