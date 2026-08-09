-- CommitmentRecord P1 (observe-only spine): the durable link between what
-- Proxy promised and the work/evidence/delivery that followed. One record per
-- commitment, many linked work objects; links, never copies. Nothing consumes
-- these rows yet (P2+); additive and safe.

CREATE TABLE IF NOT EXISTS "commitment_records" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "origin_room_id" uuid NOT NULL REFERENCES "rooms"("id") ON DELETE CASCADE,
  "origin_message_id" uuid NOT NULL REFERENCES "room_messages"("id") ON DELETE CASCADE,
  "request_excerpt" text NOT NULL,
  "requested_at" timestamp with time zone NOT NULL,
  "executor_agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
  "executor_role" text,
  "project_id" uuid REFERENCES "projects"("id") ON DELETE SET NULL,
  "resource_scope" text,
  "recommendation_message_id" uuid REFERENCES "room_messages"("id") ON DELETE SET NULL,
  "issue_id" uuid REFERENCES "issues"("id") ON DELETE SET NULL,
  "run_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "interaction_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "completion_state" text NOT NULL DEFAULT 'promised',
  "delivery_state" text NOT NULL DEFAULT 'undelivered',
  "disposition_interaction_id" uuid,
  "return_address" jsonb NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "commitment_records_idempotency_uq" ON "commitment_records" ("idempotency_key");
CREATE INDEX IF NOT EXISTS "commitment_records_company_idx" ON "commitment_records" ("company_id");
CREATE INDEX IF NOT EXISTS "commitment_records_issue_idx" ON "commitment_records" ("issue_id");
CREATE INDEX IF NOT EXISTS "commitment_records_delivery_idx" ON "commitment_records" ("company_id","delivery_state");
