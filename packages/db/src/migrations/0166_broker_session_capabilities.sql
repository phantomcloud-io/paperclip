CREATE TABLE IF NOT EXISTS "broker_session_capabilities" (
  "token_id" text PRIMARY KEY NOT NULL,
  "digest" text NOT NULL,
  "authorization_id" uuid NOT NULL,
  "company_id" uuid NOT NULL,
  "service_id" text,
  "provider" text NOT NULL,
  "runtime" text NOT NULL,
  "permitted_models" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "permitted_ops" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "state" text DEFAULT 'active' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "broker_session_capabilities_state_check" CHECK ("state" in ('active', 'revoked'))
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broker_session_capabilities" ADD CONSTRAINT "broker_session_capabilities_authorization_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "public"."provider_execution_authorizations"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broker_session_capabilities" ADD CONSTRAINT "broker_session_capabilities_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "broker_session_capabilities_authorization_uq" ON "broker_session_capabilities" USING btree ("authorization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "broker_session_capabilities_company_idx" ON "broker_session_capabilities" USING btree ("company_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "broker_session_capabilities_expires_idx" ON "broker_session_capabilities" USING btree ("expires_at");
