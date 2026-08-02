-- Durable owned-work investigation jobs for async conference-room knowledge follow-up.

CREATE TABLE IF NOT EXISTS "owned_work_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "room_id" uuid NOT NULL REFERENCES "rooms"("id") ON DELETE CASCADE,
  "subtype" text DEFAULT 'investigation' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "trigger_message_id" uuid NOT NULL REFERENCES "room_messages"("id") ON DELETE CASCADE,
  "reply_message_id" uuid REFERENCES "room_messages"("id") ON DELETE SET NULL,
  "user_id" text,
  "query" text NOT NULL,
  "query_hash" text,
  "answer_body" text,
  "answer_snippet" text,
  "claimed_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "failed_at" timestamp with time zone,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "owned_work_jobs_trigger_message_id_uq"
  ON "owned_work_jobs" ("trigger_message_id");

CREATE INDEX IF NOT EXISTS "owned_work_jobs_pending_idx"
  ON "owned_work_jobs" ("created_at")
  WHERE "status" = 'pending';

CREATE INDEX IF NOT EXISTS "owned_work_jobs_company_idx"
  ON "owned_work_jobs" ("company_id");
