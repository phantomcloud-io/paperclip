CREATE TABLE IF NOT EXISTS "company_runtime_providers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "provider" text NOT NULL,
  "status" text DEFAULT 'disconnected' NOT NULL,
  "secret_id" uuid,
  "config" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "company_runtime_providers" ADD CONSTRAINT "company_runtime_providers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "company_runtime_providers" ADD CONSTRAINT "company_runtime_providers_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_runtime_providers_company_idx" ON "company_runtime_providers" USING btree ("company_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_runtime_providers_company_provider_idx" ON "company_runtime_providers" USING btree ("company_id","provider");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_runtime_providers_company_default_idx" ON "company_runtime_providers" USING btree ("company_id","is_default");
