-- Deliberate, provenance-bearing multi-repo task scope for repository delivery.
-- `{ source: "explicit", workspaceIds: string[] }`. Distinct from the auto-filled
-- projectWorkspaceId: presence here proves intentional scope so the fail-closed
-- repoScope resolver delivers exactly these repos to a dispatched worker.
-- Additive, nullable column — instant on Postgres, no table rewrite.

ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "repo_scope" jsonb;
