-- CAUTION: drops initial schema (all core tables and data from 0000_ordinary_viper.sql).
-- Only run in disposable/test environments or after taking a full database backup.

DROP TABLE IF EXISTS "usage_monthly";
DROP TABLE IF EXISTS "invoice_line_items";
DROP TABLE IF EXISTS "invoices";
DROP TABLE IF EXISTS "reusable_items";
DROP TABLE IF EXISTS "clients";
DROP TABLE IF EXISTS "business_profiles";
DROP TABLE IF EXISTS "invitation";
DROP TABLE IF EXISTS "member";
DROP TABLE IF EXISTS "organization";
DROP TABLE IF EXISTS "verification";
DROP TABLE IF EXISTS "session";
DROP TABLE IF EXISTS "account";
DROP TABLE IF EXISTS "user";
