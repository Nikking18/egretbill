CREATE INDEX IF NOT EXISTS "audit_logs_org_action_created_idx" ON "audit_logs" USING btree ("organization_id","action","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_org_issue_date_idx" ON "invoices" USING btree ("organization_id","issue_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_ar_cron_idx" ON "invoices" USING btree ("status","reminder_enabled","due_date") WHERE "invoices"."voided_at" IS NULL AND "invoices"."balance_due_mu" > 0;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_billing_customer_idx" ON "organization" USING btree ("billing_customer_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "organization_email_paused_idx" ON "organization" USING btree ("email_sending_paused");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payments_org_status_paid_idx" ON "payments" USING btree ("organization_id","status","paid_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_events_provider_received_idx" ON "webhook_events" USING btree ("provider","received_at");
