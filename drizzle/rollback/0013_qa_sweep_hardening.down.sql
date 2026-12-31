-- Reversible rollback for 0013_qa_sweep_hardening.sql
-- Safe on existing data: only drops new partial unique index and nullable columns.

DROP INDEX IF EXISTS "time_entries_running_uidx";
ALTER TABLE "recurring_schedules" DROP COLUMN IF EXISTS "last_run_error";
ALTER TABLE "recurring_schedules" DROP COLUMN IF EXISTS "last_run_status";
ALTER TABLE "recurring_schedules" DROP COLUMN IF EXISTS "anchor_day";
