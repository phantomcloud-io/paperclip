CREATE TABLE IF NOT EXISTS "sensitive_interaction_inputs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "interaction_id" uuid NOT NULL,
  "connection_id" uuid,
  "session_id" uuid,
  "value_encrypted" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "sensitive_interaction_inputs" ADD CONSTRAINT "sensitive_interaction_inputs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sensitive_interaction_inputs_interaction_idx" ON "sensitive_interaction_inputs" USING btree ("interaction_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sensitive_interaction_inputs_company_session_idx" ON "sensitive_interaction_inputs" USING btree ("company_id","session_id");
