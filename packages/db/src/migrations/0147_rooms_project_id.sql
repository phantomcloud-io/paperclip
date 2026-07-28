ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "project_id" uuid;

DO $$ BEGIN
  ALTER TABLE "rooms" ADD CONSTRAINT "rooms_project_id_projects_id_fk"
    FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "rooms_project_id_uq" ON "rooms" ("project_id") WHERE "project_id" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "rooms_project_id_idx" ON "rooms" ("project_id");
