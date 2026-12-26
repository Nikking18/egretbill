-- Reversible rollback for 0003_trial_and_save_offers.sql

DROP TABLE IF EXISTS "billing_save_offers";
DROP TABLE IF EXISTS "trial_claims";

ALTER TABLE "organization" DROP COLUMN IF EXISTS "save_offer_code";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "save_offer_claimed_at";
