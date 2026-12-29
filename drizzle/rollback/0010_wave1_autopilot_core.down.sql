-- Reversible rollback for 0010_wave1_autopilot_core.sql
-- Safe on existing pre-Wave-1 tables & data: only drops the 6 Wave 1 Autopilot tables and 3 additive org columns.

ALTER TABLE "organization" DROP CONSTRAINT IF EXISTS "organization_inbound_address_slug_unique";
DROP TABLE IF EXISTS "ar_thread_messages";
DROP TABLE IF EXISTS "ar_inbox_threads";
DROP TABLE IF EXISTS "inbound_drafts";
DROP TABLE IF EXISTS "autopilot_jobs";
DROP TABLE IF EXISTS "autopilot_policies";
DROP TABLE IF EXISTS "agent_actions";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "timezone";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "inbound_address_slug";
ALTER TABLE "organization" DROP COLUMN IF EXISTS "autopilot_tier";
