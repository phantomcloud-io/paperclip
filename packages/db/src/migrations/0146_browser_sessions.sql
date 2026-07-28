CREATE TABLE IF NOT EXISTS "browser_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "profile_id" text NOT NULL,
  "site_binding_ids" text NOT NULL,
  "site_label" text NOT NULL,
  "host" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "context_label" text,
  "expires_at" timestamp with time zone NOT NULL,
  "last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_sessions_company_status_idx" ON "browser_sessions" USING btree ("company_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_sessions_company_profile_idx" ON "browser_sessions" USING btree ("company_id","profile_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_sessions_company_profile_binding_uq" ON "browser_sessions" USING btree ("company_id","profile_id","site_binding_ids");
