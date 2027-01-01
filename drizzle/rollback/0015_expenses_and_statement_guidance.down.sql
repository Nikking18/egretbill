-- Reversible rollback for 0015_expenses_and_statement_guidance.sql
-- Safe on existing data: only drops new index and additive NOT NULL DEFAULT columns.

DROP INDEX IF EXISTS "expenses_org_contractor_idx";
ALTER TABLE "expenses" DROP COLUMN IF EXISTS "deductibility";
ALTER TABLE "expenses" DROP COLUMN IF EXISTS "is_contractor_payment";
ALTER TABLE "business_profiles" DROP COLUMN IF EXISTS "default_payment_instructions";
