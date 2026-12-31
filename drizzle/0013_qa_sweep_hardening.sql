ALTER TABLE "recurring_schedules" ADD COLUMN "anchor_day" integer;--> statement-breakpoint
ALTER TABLE "recurring_schedules" ADD COLUMN "last_run_status" text;--> statement-breakpoint
ALTER TABLE "recurring_schedules" ADD COLUMN "last_run_error" text;--> statement-breakpoint
WITH ranked_running AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "organization_id", "created_by_user_id"
      ORDER BY "started_at" DESC, "created_at" DESC, "id" DESC
    ) AS rn
  FROM "time_entries"
  WHERE "started_at" IS NOT NULL AND "ended_at" IS NULL
)
UPDATE "time_entries" AS t
SET
  "ended_at" = COALESCE(t."started_at", now()),
  "duration_minutes" = GREATEST(1, COALESCE(t."duration_minutes", 1)),
  "updated_at" = now()
FROM ranked_running AS r
WHERE t."id" = r."id" AND r.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "time_entries_running_uidx" ON "time_entries" USING btree ("organization_id","created_by_user_id") WHERE "time_entries"."started_at" IS NOT NULL AND "time_entries"."ended_at" IS NULL;
