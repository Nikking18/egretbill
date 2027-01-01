ALTER TABLE "business_profiles" ADD COLUMN "default_payment_instructions" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "is_contractor_payment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "deductibility" text DEFAULT 'yes' NOT NULL;--> statement-breakpoint
CREATE INDEX "expenses_org_contractor_idx" ON "expenses" USING btree ("organization_id","is_contractor_payment","expense_date");