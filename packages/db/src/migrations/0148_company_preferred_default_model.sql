ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "preferred_default_provider" text DEFAULT 'openai' NOT NULL;
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "preferred_default_model" text DEFAULT 'gpt-4o' NOT NULL;
