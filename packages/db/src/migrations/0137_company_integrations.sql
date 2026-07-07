CREATE TABLE IF NOT EXISTS "company_integrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "provider" text NOT NULL,
  "status" text DEFAULT 'disconnected' NOT NULL,
  "external_ref" text,
  "secret_id" uuid,
  "config" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_integration_grants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "agent_id" uuid NOT NULL,
  "company_integration_id" uuid NOT NULL,
  "allowed" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "company_integrations" ADD CONSTRAINT "company_integrations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "company_integrations" ADD CONSTRAINT "company_integrations_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "agent_integration_grants" ADD CONSTRAINT "agent_integration_grants_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "agent_integration_grants" ADD CONSTRAINT "agent_integration_grants_company_integration_id_company_integrations_id_fk" FOREIGN KEY ("company_integration_id") REFERENCES "public"."company_integrations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_integrations_company_idx" ON "company_integrations" USING btree ("company_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_integrations_company_provider_idx" ON "company_integrations" USING btree ("company_id","provider");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_integrations_company_status_idx" ON "company_integrations" USING btree ("company_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_integrations_secret_idx" ON "company_integrations" USING btree ("secret_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_integration_grants_agent_integration_uq" ON "agent_integration_grants" USING btree ("agent_id","company_integration_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_integration_grants_integration_idx" ON "agent_integration_grants" USING btree ("company_integration_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_integration_grants_agent_idx" ON "agent_integration_grants" USING btree ("agent_id");
