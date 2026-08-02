-- Structured per-project memory (purpose, goals, decisions) for Proxy facilitator context.

ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "memory" jsonb;
