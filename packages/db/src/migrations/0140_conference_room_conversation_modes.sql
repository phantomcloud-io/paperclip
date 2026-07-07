ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "conversation_mode" text DEFAULT 'discussion' NOT NULL;
--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "mode_objective" text;
--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "mode_started_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "mode_expires_at" timestamp with time zone;
