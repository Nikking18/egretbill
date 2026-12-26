-- Reversible rollback for 0001_chubby_salo.sql

DROP INDEX IF EXISTS "billing_events_org_idx";
DROP TABLE IF EXISTS "billing_events";

ALTER TABLE "organization" DROP COLUMN IF EXISTS "billing_seat_item_id";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "cancel_at_period_end";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "current_period_end";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "billing_interval";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "billing_provider";
