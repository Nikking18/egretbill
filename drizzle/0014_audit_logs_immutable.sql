CREATE OR REPLACE FUNCTION "audit_logs_prevent_mutation"()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only and cannot be %d', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "audit_logs_immutable_trg" ON "audit_logs";
--> statement-breakpoint
CREATE TRIGGER "audit_logs_immutable_trg"
BEFORE UPDATE OR DELETE ON "audit_logs"
FOR EACH ROW
EXECUTE FUNCTION "audit_logs_prevent_mutation"();
