-- Reversible rollback for 0009_scale_indexes.sql
-- Safe on existing data: only drops additive btree indexes.

DROP INDEX IF EXISTS "webhook_events_provider_received_idx";
DROP INDEX IF EXISTS "payments_org_status_paid_idx";
DROP INDEX IF EXISTS "organization_email_paused_idx";
DROP INDEX IF EXISTS "organization_billing_customer_idx";
DROP INDEX IF EXISTS "invoices_ar_cron_idx";
DROP INDEX IF EXISTS "invoices_org_issue_date_idx";
DROP INDEX IF EXISTS "audit_logs_org_action_created_idx";
