CREATE TABLE IF NOT EXISTS "room_participants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "room_id" uuid NOT NULL,
  "company_id" uuid NOT NULL,
  "participant_type" text NOT NULL,
  "user_id" text,
  "agent_id" uuid,
  "role" text DEFAULT 'facilitator' NOT NULL,
  "joined_at" timestamp with time zone DEFAULT now() NOT NULL,
  "left_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "room_participants" ADD CONSTRAINT "room_participants_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "room_participants" ADD CONSTRAINT "room_participants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "room_participants" ADD CONSTRAINT "room_participants_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "room_participants_room_idx" ON "room_participants" USING btree ("room_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "room_participants_company_idx" ON "room_participants" USING btree ("company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "room_participants_room_agent_uq" ON "room_participants" USING btree ("room_id","agent_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "room_participants_room_user_uq" ON "room_participants" USING btree ("room_id","user_id");
