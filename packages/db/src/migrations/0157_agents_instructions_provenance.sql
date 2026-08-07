-- Which canonical onboarding-asset version each agent's materialized instruction
-- bundle was written from. Additive, nullable, no backfill: a NULL column reads
-- as "no record", which the classifier already handles as fail-closed.

ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "instructions_provenance" jsonb;
