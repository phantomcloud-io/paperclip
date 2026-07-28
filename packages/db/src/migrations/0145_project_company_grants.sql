CREATE TABLE IF NOT EXISTS "project_company_grants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL,
  "granted_to_company_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "role" text DEFAULT 'collaborator' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "invited_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_company_grants" ADD CONSTRAINT "project_company_grants_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "project_company_grants" ADD CONSTRAINT "project_company_grants_granted_to_company_id_companies_id_fk" FOREIGN KEY ("granted_to_company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_company_grants_project_company_status_idx" ON "project_company_grants" USING btree ("project_id","granted_to_company_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_company_grants_company_user_idx" ON "project_company_grants" USING btree ("granted_to_company_id","user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_company_grants_project_company_user_uq" ON "project_company_grants" USING btree ("project_id","granted_to_company_id","user_id");
