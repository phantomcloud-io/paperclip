-- Per-user model store: observations (evidence), insights (approved claims about
-- the person), and selection receipts. Person-Private scope per PROXY_USER_MODEL.md:
-- rows are readable and writable only by the subject user and the user-model
-- machinery acting for them. Additive only.

CREATE TABLE IF NOT EXISTS "user_model_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "kind" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text NOT NULL,
  "superseded_by" uuid REFERENCES "user_model_items"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "user_model_items_scope_idx"
  ON "user_model_items" ("company_id", "user_id", "kind", "status");
