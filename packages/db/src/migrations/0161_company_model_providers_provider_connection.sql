ALTER TABLE "company_model_providers" ADD COLUMN IF NOT EXISTS "provider_connection_id" uuid;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "company_model_providers" ADD CONSTRAINT "company_model_providers_provider_connection_id_provider_connections_id_fk" FOREIGN KEY ("provider_connection_id") REFERENCES "public"."provider_connections"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "company_model_providers_provider_connection_uq" ON "company_model_providers" USING btree ("provider_connection_id") WHERE "provider_connection_id" is not null;
