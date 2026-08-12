CREATE TABLE IF NOT EXISTS "provider_resolution_jtis" (
  "jti" text PRIMARY KEY NOT NULL,
  "execution_id" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_resolution_jtis_expires_idx" ON "provider_resolution_jtis" USING btree ("expires_at");
