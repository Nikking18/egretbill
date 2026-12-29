CREATE TABLE "agent_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text,
	"action_type" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"trust_mode" text DEFAULT 'deterministic' NOT NULL,
	"confidence_bps" integer,
	"policy_rule_id" text,
	"reasoning" text DEFAULT '' NOT NULL,
	"evidence_refs_json" jsonb,
	"undo_payload_json" jsonb,
	"audit_log_id" uuid,
	"status" text DEFAULT 'executed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ar_inbox_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"invoice_id" uuid,
	"client_id" uuid,
	"client_email" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"last_intent" text,
	"snoozed_until" date,
	"auto_reminders_paused" boolean DEFAULT false NOT NULL,
	"pause_reason" text,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ar_thread_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"channel" text DEFAULT 'email' NOT NULL,
	"provider_message_id" text,
	"from_address" text DEFAULT '' NOT NULL,
	"sanitized_text" text DEFAULT '' NOT NULL,
	"intent_classification" text,
	"confidence_bps" integer,
	"draft_reply_text" text,
	"reply_status" text DEFAULT 'none' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autopilot_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"job_type" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scheduled_for" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"last_error" text,
	"qstash_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "autopilot_jobs_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "autopilot_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"global_trust_level" text DEFAULT 'copilot' NOT NULL,
	"module_overrides_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"switch_routine_replies" boolean DEFAULT false NOT NULL,
	"switch_saved_clients_auto_send" boolean DEFAULT false NOT NULL,
	"switch_new_clients_auto_send" boolean DEFAULT false NOT NULL,
	"max_auto_amount_mu" bigint DEFAULT 0 NOT NULL,
	"min_confidence_bps" integer DEFAULT 9500 NOT NULL,
	"daily_auto_action_limit" integer DEFAULT 25 NOT NULL,
	"collection_tone" text DEFAULT 'professional' NOT NULL,
	"learned_rules_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"weekly_digest_enabled" boolean DEFAULT true NOT NULL,
	"weekly_digest_day" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "autopilot_policies_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE TABLE "inbound_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"source_channel" text DEFAULT 'email' NOT NULL,
	"source_email_id" text,
	"from_address" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"sender_auth_status" text DEFAULT 'unknown' NOT NULL,
	"raw_sanitized_text" text DEFAULT '' NOT NULL,
	"attachment_blob_keys_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_invoice_id" uuid,
	"extracted_json" jsonb,
	"computed_preview_json" jsonb,
	"stated_vs_computed_mismatch" boolean DEFAULT false NOT NULL,
	"confidence_bps" integer DEFAULT 0 NOT NULL,
	"review_status" text DEFAULT 'pending' NOT NULL,
	"created_invoice_id" uuid,
	"scheduled_send_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "autopilot_tier" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "inbound_address_slug" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
ALTER TABLE "ar_inbox_threads" ADD CONSTRAINT "ar_inbox_threads_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ar_inbox_threads" ADD CONSTRAINT "ar_inbox_threads_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ar_inbox_threads" ADD CONSTRAINT "ar_inbox_threads_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ar_thread_messages" ADD CONSTRAINT "ar_thread_messages_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ar_thread_messages" ADD CONSTRAINT "ar_thread_messages_thread_id_ar_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."ar_inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_jobs" ADD CONSTRAINT "autopilot_jobs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autopilot_policies" ADD CONSTRAINT "autopilot_policies_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD CONSTRAINT "inbound_drafts_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD CONSTRAINT "inbound_drafts_source_invoice_id_invoices_id_fk" FOREIGN KEY ("source_invoice_id") REFERENCES "public"."invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_drafts" ADD CONSTRAINT "inbound_drafts_created_invoice_id_invoices_id_fk" FOREIGN KEY ("created_invoice_id") REFERENCES "public"."invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_actions_org_created_idx" ON "agent_actions" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_actions_org_type_created_idx" ON "agent_actions" USING btree ("organization_id","action_type","created_at");--> statement-breakpoint
CREATE INDEX "agent_actions_entity_idx" ON "agent_actions" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "ar_inbox_threads_org_status_msg_idx" ON "ar_inbox_threads" USING btree ("organization_id","status","last_message_at");--> statement-breakpoint
CREATE INDEX "ar_inbox_threads_org_invoice_idx" ON "ar_inbox_threads" USING btree ("organization_id","invoice_id");--> statement-breakpoint
CREATE INDEX "ar_thread_messages_thread_created_idx" ON "ar_thread_messages" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "ar_thread_messages_org_created_idx" ON "ar_thread_messages" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "autopilot_jobs_status_scheduled_idx" ON "autopilot_jobs" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "autopilot_jobs_org_created_idx" ON "autopilot_jobs" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "inbound_drafts_org_status_created_idx" ON "inbound_drafts" USING btree ("organization_id","review_status","created_at");--> statement-breakpoint
CREATE INDEX "inbound_drafts_org_email_idx" ON "inbound_drafts" USING btree ("organization_id","source_email_id");--> statement-breakpoint
ALTER TABLE "organization" ADD CONSTRAINT "organization_inbound_address_slug_unique" UNIQUE("inbound_address_slug");