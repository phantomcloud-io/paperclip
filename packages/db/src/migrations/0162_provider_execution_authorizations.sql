CREATE TABLE IF NOT EXISTS "provider_execution_authorizations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "execution_id" text NOT NULL,
  "attempt_id" text NOT NULL,
  "state" text DEFAULT 'authorized' NOT NULL,
  "sequence" bigint NOT NULL,
  "company_id" uuid NOT NULL,
  "agent_id" text,
  "run_id" text,
  "provider_connection_id" uuid,
  "credential_ref_integration_id" uuid,
  "secret_id" uuid,
  "authorized_until" timestamp with time zone,
  "last_idempotency_key" text,
  "terminated_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "provider_execution_authorizations" ADD CONSTRAINT "provider_execution_authorizations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_execution_authorizations_execution_attempt_uq" ON "provider_execution_authorizations" USING btree ("execution_id","attempt_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_execution_authorizations_company_idx" ON "provider_execution_authorizations" USING btree ("company_id");
