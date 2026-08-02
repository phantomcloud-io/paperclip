-- Durable reminder queue for unanswered conference-room recommendations (Proxy push A).
-- Optional structured blocked reason for founder-only needs-you pushes (Proxy push C).

CREATE TABLE IF NOT EXISTS "room_recommendation_reminders" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "room_id" uuid NOT NULL REFERENCES "rooms"("id") ON DELETE CASCADE,
  "message_id" uuid NOT NULL REFERENCES "room_messages"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "title" text NOT NULL,
  "remind_at" timestamp with time zone NOT NULL,
  "claimed_at" timestamp with time zone,
  "reminder_sent_at" timestamp with time zone,
  "cancelled_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "room_recommendation_reminders_message_id_uq"
  ON "room_recommendation_reminders" ("message_id");

CREATE INDEX IF NOT EXISTS "room_recommendation_reminders_due_idx"
  ON "room_recommendation_reminders" ("remind_at")
  WHERE "cancelled_at" IS NULL AND "reminder_sent_at" IS NULL;

CREATE INDEX IF NOT EXISTS "room_recommendation_reminders_company_idx"
  ON "room_recommendation_reminders" ("company_id");

ALTER TABLE "issues"
  ADD COLUMN IF NOT EXISTS "blocked_reason_type" text;
