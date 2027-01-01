DROP TRIGGER IF EXISTS "audit_logs_immutable_trg" ON "audit_logs";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "audit_logs_prevent_mutation"();
