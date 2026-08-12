CREATE TABLE IF NOT EXISTS "provider_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "ou_id" text,
  "owner_user_id" text NOT NULL,
  "provider" text NOT NULL,
  "authentication_method" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "credential_ref" jsonb,
  "secret_id" uuid,
  "supersedes_id" uuid,
  "provider_account_id" text,
  "provider_metadata" jsonb,
  "revocation_class" text,
  "expires_at" timestamp with time zone,
  "last_validated_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "provider_authentication_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "connection_id" uuid NOT NULL,
  "company_id" uuid NOT NULL,
  "owner_user_id" text NOT NULL,
  "provider" text NOT NULL,
  "status" text DEFAULT 'starting' NOT NULL,
  "completion" text NOT NULL,
  "interaction_id" uuid,
  "issue_id" uuid,
  "authorization_url" text,
  "authorization_url_expires_at" timestamp with time zone,
  "user_code" text,
  "provider_row_id" uuid,
  "failure_code" text,
  "failure_message" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_secret_id_company_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "provider_authentication_sessions" ADD CONSTRAINT "provider_authentication_sessions_connection_id_provider_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."provider_connections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_connections_company_idx" ON "provider_connections" USING btree ("company_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_connections_company_provider_idx" ON "provider_connections" USING btree ("company_id","provider");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_connections_company_owner_idx" ON "provider_connections" USING btree ("company_id","owner_user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_connections_active_scope_uq" ON "provider_connections" USING btree ("company_id","provider",(COALESCE("ou_id", ''))) WHERE "status" in ('pending','active','revoking','reauth_required');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_auth_sessions_connection_idx" ON "provider_authentication_sessions" USING btree ("connection_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_auth_sessions_company_owner_status_idx" ON "provider_authentication_sessions" USING btree ("company_id","owner_user_id","status");
