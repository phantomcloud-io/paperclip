-- Shared Projects Phase 2: explicit provisioner / executor company on issues.
-- V1: both columns equal the actor company stamped at create (never project.companyId).
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "created_by_company_id" uuid;
--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "execution_company_id" uuid;
--> statement-breakpoint
UPDATE "issues"
SET
  "created_by_company_id" = "company_id",
  "execution_company_id" = "company_id"
WHERE "created_by_company_id" IS NULL
   OR "execution_company_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "issues" ALTER COLUMN "created_by_company_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "issues" ALTER COLUMN "execution_company_id" SET NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "issues" ADD CONSTRAINT "issues_created_by_company_id_companies_id_fk"
    FOREIGN KEY ("created_by_company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "issues" ADD CONSTRAINT "issues_execution_company_id_companies_id_fk"
    FOREIGN KEY ("execution_company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_company_execution_company_idx"
  ON "issues" USING btree ("company_id","execution_company_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_project_execution_company_idx"
  ON "issues" USING btree ("project_id","execution_company_id");
--> statement-breakpoint
-- Keep legacy / test inserts that only set company_id working: fill attribution
-- from company_id when omitted. Application create always sets both explicitly.
CREATE OR REPLACE FUNCTION paperclip_issues_attribution_defaults()
RETURNS trigger AS $$
BEGIN
  IF NEW.created_by_company_id IS NULL THEN
    NEW.created_by_company_id := NEW.company_id;
  END IF;
  IF NEW.execution_company_id IS NULL THEN
    NEW.execution_company_id := NEW.company_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS issues_attribution_defaults ON "issues";
--> statement-breakpoint
CREATE TRIGGER issues_attribution_defaults
  BEFORE INSERT ON "issues"
  FOR EACH ROW
  EXECUTE FUNCTION paperclip_issues_attribution_defaults();
