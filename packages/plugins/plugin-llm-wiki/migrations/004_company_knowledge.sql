ALTER TABLE plugin_llm_wiki_8f50da974f.wiki_instances
  ADD COLUMN IF NOT EXISTS storage_type text NOT NULL DEFAULT 'local';

ALTER TABLE plugin_llm_wiki_8f50da974f.wiki_instances
  ADD COLUMN IF NOT EXISTS storage_config jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE plugin_llm_wiki_8f50da974f.wiki_instances
  ADD COLUMN IF NOT EXISTS index_version integer NOT NULL DEFAULT 0;

ALTER TABLE plugin_llm_wiki_8f50da974f.wiki_instances
  ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS plugin_llm_wiki_8f50da974f.wiki_sync_state (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  wiki_id text NOT NULL DEFAULT 'default',
  space_id uuid NOT NULL REFERENCES plugin_llm_wiki_8f50da974f.wiki_spaces(id) ON DELETE CASCADE,
  source_fingerprint text,
  last_sync_started_at timestamptz,
  last_sync_completed_at timestamptz,
  last_sync_status text NOT NULL DEFAULT 'idle',
  last_sync_error text,
  doc_count integer NOT NULL DEFAULT 0,
  chunk_count integer NOT NULL DEFAULT 0,
  index_bytes_estimate bigint NOT NULL DEFAULT 0,
  sync_duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, wiki_id, space_id)
);

CREATE INDEX IF NOT EXISTS wiki_sync_state_company_idx
  ON plugin_llm_wiki_8f50da974f.wiki_sync_state (company_id, wiki_id);

CREATE TABLE IF NOT EXISTS plugin_llm_wiki_8f50da974f.wiki_chunks (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  wiki_id text NOT NULL DEFAULT 'default',
  space_id uuid NOT NULL REFERENCES plugin_llm_wiki_8f50da974f.wiki_spaces(id) ON DELETE CASCADE,
  path text NOT NULL,
  chunk_index integer NOT NULL DEFAULT 0,
  title text,
  content text NOT NULL,
  content_hash text NOT NULL,
  source_type text NOT NULL DEFAULT 'github_wiki',
  source_fingerprint text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, wiki_id, space_id, path, chunk_index)
);

CREATE INDEX IF NOT EXISTS wiki_chunks_company_space_idx
  ON plugin_llm_wiki_8f50da974f.wiki_chunks (company_id, space_id);

CREATE INDEX IF NOT EXISTS wiki_chunks_content_fts_idx
  ON plugin_llm_wiki_8f50da974f.wiki_chunks
  USING gin (to_tsvector('english', coalesce(title, '') || ' ' || content));
