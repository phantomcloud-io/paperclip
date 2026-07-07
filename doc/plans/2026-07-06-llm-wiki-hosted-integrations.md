# Hosted Company Knowledge — Integrations, Index, and Storage Economics

Status: **Approved direction**  
Date: 2026-07-06  
Scope: Hosted Paperclip **Company Knowledge** layer — Integrations UX, git-backed source adapter #1 (`plugin-llm-wiki`), sync/index/retrieval, storage cost controls  
Depends on: [Company Integrations v1](./2026-07-03-company-integrations-v1.md), `plugin-llm-wiki`, Phantom execution (`credentialRefs`)  
Related: [LLM Wiki Paperclip asset security gate](./2026-05-06-llm-wiki-paperclip-asset-security-gate.md), [CEO operating model](./2026-07-05-ceo-operating-model.md)

> **Naming:** Product/UI = **Knowledge Base** (Integrations card title). Core APIs/tables = knowledge-shaped (`company_knowledge`, `KnowledgeContextService`, `wiki_*`). Phase 1 source = GitHub-backed LLM Wiki via `plugin-llm-wiki`. Existing `wiki_*` tables and package names stay unchanged in Phase 1.

---

## 0. CTO handoff

### Assignment

Ship **Company Knowledge** — moving the LLM Wiki plugin's hosted path from **local-folder-only** into a **company-scoped knowledge layer** that:

1. Configures from **Company Settings → Integrations** (not server disk paths).
2. Uses **customer-owned Git** as the v1 source of truth (via existing company GitHub integration).
3. Builds a **tenant-scoped Postgres index** for fast retrieval during chat, Conference Room SSE, and task execution.
4. Keeps **wiki markdown off Paperclip app storage** — we host orchestration + index, not canonical wiki bytes.
5. Ships with explicit **storage cost, capacity, and retention guardrails**.

**Must ship (Phase 1):** Company Knowledge Integrations card, git source binding, manual sync, chunk index, `KnowledgeContextService.retrieve`, status UI.  
**Defer:** Blob storage backends (S3/GCS/R2/Azure — not built), embeddings, git webhooks, managed Paperclip storage tier.

### Non-negotiable constraints

1. **Runtime hot path never reads git/S3.** Only sync jobs touch external storage.
2. **Every index row and retrieval query is scoped by `companyId`.** No cross-tenant search.
3. **Reuse `company_integrations` GitHub creds** — do not duplicate GitHub connect flows.
4. **Plugin keeps behavior** (tools, Wiki Maintainer, distillation, query ops). Core owns company config + `KnowledgeContextService`.
5. **Company State stays separate from Company Knowledge** — do not collapse into one mega-retrieval service (see §3.1).
6. **Phantom owns execution writes** to git via `credentialRefs[]` — no raw tokens in metadata.
7. **Local folder path remains dev-only** (`local_trusted` / explicit dev flag). Hidden or disabled in hosted `cloud_hosted` mode.
8. **Hosted storage budget is bounded** — per-company quotas, retention, and observability are product requirements, not ops afterthoughts.

### Frozen defaults

| Question | Decision |
|----------|----------|
| Product/UI name? | **Knowledge Base** (not "LLM Wiki" or "Company Knowledge" in user-facing copy) |
| Where in UI? | Company Settings → **Integrations** → **Knowledge Base** card (sibling of GitHub, Google Drive) |
| GitHub repo access? | **Reuse `company_integrations` GitHub creds** — Knowledge Base binds `integrationId` + repo; sync resolves installation token server-side (same path as Phantom `credentialRefs`) |
| GitHub prerequisite? | **Yes** — tenant must connect GitHub integration first; UI shows amber warning + disabled setup until connected |
| Wiki sidebar page? | **Keep** — browse/query/distillation UX stays in plugin (may show "Knowledge" in nav later) |
| Core retrieval API? | `KnowledgeContextService.retrieve(companyId, query)` — not `getRelevantWikiContext` |
| Is Knowledge an `IntegrationProvider`? | **No** — it is a company product surface that **binds to** GitHub integration |
| Plugin package name? | **Keep** `plugin-llm-wiki` — first backend/provider for Company Knowledge |
| `wiki_*` DB tables? | **Keep** names in Phase 1 — no rename churn |
| v1 source backend? | **Git repo** via company GitHub integration |
| Canonical store on our servers? | **No** — customer git repo is source of truth |
| Our hosted store? | **Postgres index only** (metadata + text chunks) |
| Obsidian? | **Client app** for git repo — no separate Obsidian integration |
| One wiki per company? | **Yes** — multiple **spaces** per company (existing `wiki_spaces`) |
| Embeddings in v1? | **No** — Postgres full-text / trigram first |

---

## 1. Context

### Product direction

Paperclip is becoming a **multi-tenant hosted control plane** (WP Engine–style): we host orchestration; customers own companies, agents, and knowledge.

Agents (CEO, CMO, CTO, R&D, etc.) need **fast, company-scoped knowledge** (Company Knowledge layer) during:

- Conference Room SSE streams
- Task execution and heartbeats
- Wiki Maintainer ingest/query/distillation workflows

### Current state

The `plugin-llm-wiki` package works for local dev:

- Wiki content lives in a **configured local folder** (`localFolders.wiki-root`).
- Plugin DB namespace stores metadata (`wiki_pages`, `wiki_sources`, `wiki_operations`, etc.).
- `wiki_search` today is metadata `LIKE` on path/title — not content chunk search.
- Distillation, ingest, query, and lint run as plugin-operation issues with Wiki Maintainer.

This does **not** scale for hosted multi-tenant:

- Server-local paths do not isolate customer knowledge cleanly.
- Reading filesystem/git on every agent message is too slow and too expensive.
- Storing all tenant wikis on app disk does not match the hosted economics model.

### What already exists (reuse)

| Asset | Use for hosted wiki |
|-------|---------------------|
| `company_integrations` + GitHub App | Wiki source credentials + repo allowlist |
| `agent_integration_grants` | Wiki Maintainer git access |
| `credentialRefs` on run metadata | Phantom git read/write |
| `plugin-llm-wiki` DB namespace | Extend with sync state + chunks |
| `wiki_spaces` | Per-company spaces (engineering, exec, etc.) |
| `wiki_pages`, `wiki_sources` | Page/source metadata index |
| Plugin tools + Wiki Maintainer | Maintenance and distillation behavior |

---

## 2. Goal

Each hosted company can enable **Company Knowledge** — durable memory isolated per tenant:

```text
Company A → git repo A → knowledge index A → retrieval scoped to A
Company B → git repo B → knowledge index B → retrieval scoped to B
```

Phase 1 source adapter: **GitHub-backed LLM Wiki** (`plugin-llm-wiki`).  
Humans browse via Paperclip Knowledge UI or clone the repo into Obsidian. Agents retrieve from the **prepared index**, not the raw repo, during live interactions.

### 2.1 Clean architecture (naming layers)

```text
Product surface:     Company Knowledge          (Integrations card, user-facing)
Core service:        KnowledgeContextService    (retrieve, sync orchestration)
Sync interface:      KnowledgeSourceAdapter     (v1: GitHub wiki; later: Drive, etc.)
Phase 1 provider:    plugin-llm-wiki            (tools, Wiki Maintainer, distillation)
Phase 1 tables:      wiki_*                     (keep names — implementation detail)
```

Same pattern as Integrations:

```text
Company Integrations
  ├── provider: GitHub
  ├── provider: Google Drive
  └── Company Knowledge
        └── source provider: plugin-llm-wiki (GitHub-backed)
```

---

## 3. Key principle

```text
source of truth (git)  →  knowledge sync (background)  →  tenant index (Postgres)  →  KnowledgeContextService.retrieve (hot path)
```

**Bad path (forbidden in hosted):**

```text
agent message → git pull / S3 list → scan all files → answer
```

**Good path (required):**

```text
agent message → KnowledgeContextService.retrieve(companyId, query) → top N chunks → inject → answer
```

Sync is **async and scheduled**. Retrieval is **sync and indexed**.

### 3.1 Company State vs Company Knowledge (do not collapse)

CEO and other agents need **two inputs**, not one mega-service:

| Layer | What it is | Examples | Service (direction) |
|-------|------------|----------|---------------------|
| **Company State** | Live operational facts | Issue status, blockers, agents, runs, integrations, recent activity | `companyStateService.snapshot(companyId, scope?)` — Paperclip core |
| **Company Knowledge** | Durable memory | Docs, ADRs, runbooks, wiki pages, architecture notes, standups | `knowledgeContextService.retrieve(companyId, query)` — this plan |

Example — *"What's going on with hosted migration?"*

```text
Company State:
  PHA-1006 done, PHA-1011 in progress, production validation gate open

Company Knowledge:
  hosted migration validation plan (chunk)
  credential resolver design (chunk)
  GitHub integration plan (chunk)
```

Conference Room / CEO facilitator composes **both** before calling the model provider.  
Phase 1 ships Knowledge retrieval; Company State wiring may land in parallel via [CEO operating model](./2026-07-05-ceo-operating-model.md) — but the APIs stay separate.

---

## 4. UI placement

Integrations page becomes the connect/configure surface. Wiki sidebar remains the operational surface.

```text
Company Settings
├── Secrets
└── Integrations
      ├── GitHub              (credential + repo allowlist) — exists
      ├── Google Drive        (credential) — exists
      └── Knowledge Base        (NEW — enable, bind source, sync/index status)
```

### Knowledge Base card (Integrations)

**Source options (UI):**

| Source | Phase | Notes |
|--------|-------|-------|
| **GitHub repo** | Phase 1 | Default; requires GitHub integration connected first |
| **Blob storage** | Deferred | Placeholder only — S3/GCS/R2/Azure; label as "Blob storage" until built |

Local wiki folder is **not** shown on hosted Integrations (dev-only via plugin internals).

**Disconnected / not enabled:**

- Collapsible **Set up** panel
- **GitHub prerequisite warning** (amber callout when GitHub integration is not connected):
  - Copy: *"Connect GitHub above first — Knowledge Base reads markdown from a repo in your company's allowlist."*
  - Repo/branch/root inputs disabled until connected
  - Enable button disabled until GitHub connected + repo selected + plugin ready
- Help text (GitHub path): "Wiki markdown lives in your repo. Open in Obsidian via Obsidian Git or any git client — Paperclip stores only a bounded search index."

**Connected (GitHub):**

| Field | Description |
|-------|-------------|
| Source | GitHub repo (from integration allowlist) |
| Branch | e.g. `main` |
| Root path | `/` or `wiki/` |
| Write mode | PR-based (later) or direct push (`contentsPermission: write`) |
| Last sync | Timestamp + commit SHA |
| Index health | doc count, chunk count, index version, errors |
| Actions | Sync now, Disable |

**Blob storage (coming soon panel):**

- Copy: teams that keep wiki markdown in object storage instead of git
- No credential form until adapter ships — avoids half-built S3 UX

**Not on this card:** local filesystem path (hosted), embedding model picker (later), LLM Wiki plugin settings link (tenant-admin only).

### 4.1 GitHub access — reuse company integration credentials

Knowledge Base does **not** add a second GitHub connect flow. It **binds** to the existing company GitHub integration.

```text
Company Settings → Integrations
  ├── GitHub card          → stores installation / PAT, repo allowlist (company_integrations)
  └── Knowledge Base card  → picks repo + branch + rootPath; stores integrationId in storage_config
```

**Config shape** (`wiki_instances.storage_config.github`):

```json
{
  "integrationId": "<company_integrations.id for provider=github>",
  "repo": "owner/name",
  "branch": "main",
  "rootPath": "wiki/"
}
```

**How sync reads the repo (Phase 1b — same credentials, server-side):**

1. Load `storage_config.github.integrationId` for the company.
2. Verify integration `status === connected` and repo is in `config.repos` allowlist (or allow manual entry when allowlist empty).
3. Resolve a short-lived GitHub installation access token via existing `companyIntegrationsService.resolveGitHubInstallationToken(companyId)` — same machinery as Phantom's `credentialRefs` / token-issue API, but invoked **inside the sync worker** with `requestedAccess: read`.
4. `git fetch` / GitHub Contents API (prefer shallow clone cache) under `rootPath` only.
5. Chunk changed markdown → `wiki_chunks`; store commit SHA as `source_fingerprint`.

**Why this is the right default:**

- One connect UX — operators do not paste tokens twice.
- Repo allowlist from GitHub integration enforces scope.
- Wiki Maintainer writes already use the same integration via `agent_integration_grants` + Phantom `credentialRefs`.
- Enable/readiness checks fail closed if GitHub is disconnected or repo not in scope.

**Server readiness checks** (exposed on `GET .../knowledge/status`):

| Check | Blocks enable? |
|-------|----------------|
| `github_connected` | Yes |
| `github_repo_selected` | Yes |
| `github_repo_in_allowlist` | Yes (when allowlist non-empty) |
| `plugin_installed` | Yes |

UI mirrors these: warning when `!githubConnected`, disabled inputs, `readyToEnableGitHub` gates Enable.

### 4.2 Blob storage (future — not built)

Blob storage is a **valid second source** using the same economics as GitHub: customer-owned canonical bytes, Paperclip-owned bounded Postgres index.

```text
Customer bucket/prefix (S3, GCS, R2, Azure Blob)
  → background sync (LIST + GET, etag/LastModified fingerprint)
  → parse markdown under configured prefix
  → wiki_chunks
  → KnowledgeContextService.retrieve() on hot path (never LIST/GET per message)
```

**UI label:** **Blob storage** (not "S3 bucket" alone — covers any object store).

**Access model (when built):**

| Piece | Direction |
|-------|-----------|
| Canonical store | Customer bucket + prefix (e.g. `s3://acme-wiki/docs/`) |
| Credentials | New company integration provider **or** scoped secret on Knowledge Base config — read-only, prefix-bound |
| Sync | `BlobStorageKnowledgeAdapter`: `getFingerprint()` from etag snapshot, `listChangedDocuments()`, `readDocument()` |
| Index | Same `wiki_chunks` + quotas as GitHub |

**Not in scope until GitHub path is proven:** credential forms, managed Paperclip bucket tier, non-markdown object types, full-bucket mirror.

**Relationship to GitHub:**

| | GitHub | Blob storage |
|--|--------|----------------|
| Best for | Git workflow, Obsidian Git, PR writes, version history | Teams without git, CMS exports, dump-to-bucket workflows |
| Prerequisite | GitHub integration connected | TBD — likely dedicated blob integration or BYO IAM role |
| Paperclip stores | Index only | Index only |

### Knowledge sidebar (plugin — unchanged implementation)

- Browse pages, query, ingest triggers, distillation controls
- Reads from index + selective page fetch (not full repo scan)
- Plugin package remains `plugin-llm-wiki`; nav label may say "Knowledge"

---

## 5. Architecture

```text
┌──────────────────────────────────────────────────────────────┐
│ Hosted Paperclip                                             │
│                                                              │
│  Integrations UI ──► knowledge config (company-scoped)       │
│                                                              │
│  Knowledge sync ───► git fetch (via GitHub integration)      │
│       │              parse changed markdown only             │
│       ▼                                                      │
│  Postgres index ◄── wiki_pages + wiki_chunks + sync_state    │
│       ▲                                                      │
│  KnowledgeContextService ── Room / CEO / heartbeat tools     │
│       │              .retrieve(companyId, query)             │
│                                                              │
│  companyStateService ───── live issues/blockers (separate)   │
│                                                              │
│  Plugin worker ──── Wiki Maintainer ops (ingest/query/lint)  │
│       │              writes via Phantom → git commit         │
│       └────────────► triggers re-sync (debounced)            │
└────────────────────────────┬─────────────────────────────────┘
                             │ sync + write only (never per chat)
                             ▼
┌──────────────────────────────────────────────────────────────┐
│ Customer-owned GitHub repo (canonical wiki markdown)         │
│  raw/  wiki/  AGENTS.md  IDEA.md  wiki/index.md  wiki/log.md│
└──────────────────────────────────────────────────────────────┘
                             │
                             ▼
                    Obsidian / local clone (customer viewer)
```

### Knowledge source adapters (interface — implement git first)

```ts
interface KnowledgeSourceAdapter {
  getFingerprint(): Promise<string>     // commit SHA, etag, etc.
  listChangedDocuments(since: string): Promise<DocRef[]>
  readDocument(path: string): Promise<string>
  // writeDocument — Phantom execution path only, not sync worker
}
```

v1: `GitHubWikiKnowledgeAdapter` (backed by `plugin-llm-wiki` + **company GitHub integration** — `integrationId` in `storage_config`, token via `resolveGitHubInstallationToken`).  
Later: `BlobStorageKnowledgeAdapter` (S3/GCS/R2/Azure — not built), `GoogleDriveKnowledgeAdapter`, `LocalKnowledgeAdapter` (dev only).

Sync worker interface name: **Knowledge Sync** (per company, per adapter). Promote to a multi-adapter scheduler when source #2 ships — do not overbuild in Phase 1.

### Retrieval API (core)

```text
POST /api/companies/:companyId/knowledge/retrieve
  { query, spaceSlug?, limit?, agentId? }

→ {
    indexVersion,
    chunks: [{ path, title, text, score, chunkId, sourceType }],
    citations: [{ path, chunkId }]
  }
```

Core service:

```ts
knowledgeContextService.retrieve({ companyId, query, spaceSlug?, limit?, agentId? })
```

Hard requirements:

- `companyId` from route + auth — never from body alone
- Agent must belong to company; optional grant check for knowledge access
- Log retrieval receipts (activity log): companyId, agentId, query hash, chunk ids, indexVersion
- Phase 1 `sourceType` is always `github_wiki`; API shape supports future source types without consumer changes

### Sync API (core)

```text
POST /api/companies/:companyId/knowledge/sync
  { sourceAdapter?: "github_wiki" }   // optional; default v1 adapter
```

### Write path

Distillation / ingest / lint that mutates wiki pages:

```text
Plugin operation issue → Wiki Maintainer (Phantom) → git commit via credentialRef
  → debounced re-sync job → index refresh
```

Writes do not block Conference Room SSE.

---

## 6. Storage cost and capacity

This section is the economic guardrail for hosted multi-tenant wiki.

### 6.1 What we store vs what customers store

| Data | Who pays storage | Where it lives |
|------|------------------|----------------|
| Wiki markdown (canonical) | **Customer** (GitHub) | Customer git repo |
| Git LFS / large `raw/` binaries | **Customer** (GitHub) | Customer git repo |
| Index metadata (`wiki_pages`, `wiki_sources`) | **Paperclip** | Postgres plugin namespace |
| Search chunks (`wiki_chunks`) | **Paperclip** | Postgres plugin namespace |
| Sync state, receipts, op metadata | **Paperclip** | Postgres plugin namespace |
| Ephemeral retrieval cache | **Paperclip** | Redis or in-process (short TTL) |
| App disk / blob for wiki files | **Nobody in v1** | **Not used** |

**Product promise:** Paperclip does not host canonical wiki bytes. We host a **derived search index** per company.

### 6.2 Index size model

Assumptions per company (moderate wiki):

```text
200 wiki pages
~3 chunks per page (heading/paragraph splits)
~1 KB average chunk text
metadata overhead ~30%
```

| Per company | Size |
|-------------|------|
| Chunk text | 200 × 3 × 1 KB ≈ **600 KB** |
| With metadata + tsvector | ≈ **0.8–1.2 MB** |
| `wiki_pages` + `wiki_sources` rows | ≈ **0.1–0.2 MB** |
| **Total index per company** | ≈ **1–1.5 MB** |

Fleet projections (index only on Paperclip Postgres):

| Companies | Index size (approx) | Notes |
|-----------|---------------------|-------|
| 100 | 100–150 MB | Trivial |
| 1,000 | 1–1.5 GB | Modest Postgres table |
| 10,000 | 10–15 GB | Still reasonable; plan partitioning |
| 10,000 × heavy (2k pages) | 100–150 GB | Needs quotas + tiering |

**Conclusion:** Postgres index cost scales linearly and stays cheap if chunk text is bounded. The risk is **unbounded per-tenant growth** and **sync churn**, not fleet-wide index at modest page counts.

### 6.3 Cost drivers (what to control)

| Driver | Cost type | Mitigation |
|--------|-----------|------------|
| Chunk text volume | Postgres storage + I/O | Per-company chunk cap (see quotas) |
| Sync frequency | CPU + GitHub API | Tiered schedule; fingerprint skip |
| Full re-index | CPU + write amplification | Incremental sync on commit SHA diff only |
| Retrieval QPS | Postgres read CPU | Index on `(company_id, space_id)`; short TTL cache |
| Large `raw/` binaries in git | Sync time + accidental index bloat | Index **markdown text only**; skip binaries; max file size |
| Embedding generation | LLM + vector storage | **Defer** — not v1 |
| Storing page bodies in revisions | Postgres bloat | Index chunks only; do not duplicate full repo in DB |

### 6.4 Per-company quotas (required)

Ship quotas in Phase 1 config (soft limits with clear UI warnings; hard limits enforceable in Phase 2).

| Quota | Default | Hard max (hosted) |
|-------|---------|-------------------|
| Indexed pages | 500 | 2,000 |
| Indexed chunks | 2,000 | 10,000 |
| Max chunk size | 4 KB | 8 KB |
| Max file indexed (per path) | 256 KB markdown | 512 KB |
| Max `raw/` file synced into index | 0 in v1 (path metadata only) | — |
| Sync frequency (manual + scheduled) | 1/hour active, 1/day cold | configurable |
| Retrieval cache TTL | 60s | 120s |

When a company exceeds quota:

- Sync completes but **drops lowest-priority chunks** or **refuses new pages** (configurable policy — default: refuse new pages, keep existing index, surface Integrations warning).
- UI shows: "Wiki index over capacity — upgrade or prune repo."

### 6.5 Retention and deduplication

| Policy | Rule |
|--------|------|
| Chunk retention | One current chunk set per `(company_id, space_id, path, chunk_index)` |
| Deleted git files | Tombstone on sync — remove chunks for paths gone from repo |
| Old commit history | **Not stored** in Paperclip — git repo is the version history |
| Sync logs | Keep 30 days of sync run metadata; aggregate older into daily stats |
| Retrieval receipts | Activity log entries — follow existing activity retention policy |

No unbounded growth from historical wiki versions in Postgres.

### 6.6 Sync economics

Sync cost is **per company per sync**, not per chat message.

Example fleet (1,000 companies):

```text
Tier A (active, 50 companies):  sync every 15 min  →  4 syncs/hr × 50 = 200/hr
Tier B (warm, 200 companies):   sync every 6 hr     →  ~33/hr
Tier C (cold, 750 companies):   sync every 24 hr    →  ~31/hr
Total ≈ 264 syncs/hr ≈ 4.4/min
```

With 8 sync workers and ~30s average incremental sync → comfortable headroom.

**Fingerprint skip:** if `commitSha` unchanged, sync is a no-op (milliseconds).

### 6.7 GitHub API / git clone costs

| Operation | When | Cost |
|-----------|------|------|
| `git fetch` + diff | Scheduled sync | Low if shallow + incremental |
| Full clone | First connect | One-time per company |
| GitHub REST contents API | Avoid for bulk | Prefer git protocol via Phantom or server-side clone in sync worker |

Prefer **persistent shallow clone cache per company** on sync worker disk (git object store), not re-clone every sync. This is **sync worker ephemeral disk**, not canonical hosted wiki storage. Cap cache size; LRU evict cold tenants.

### 6.8 Blob storage (future tier — not built)

Customer-owned object storage (S3, GCS, R2, Azure Blob) fits the same cold/hot split as GitHub. **Not implemented in Phase 1** — UI shows a "Blob storage" placeholder only.

```text
Customer bucket/prefix  →  sync worker LIST/GET (scoped creds)  →  Postgres index  →  retrieve()
```

If we later offer Paperclip-managed blob storage:

- Customer-visible: optional "Managed wiki storage" tier ($)
- Economics: pass through object storage + index cost
- **Same rule:** blob store is cold; Postgres index is hot
- LIST/GET on every agent message is still forbidden

Do not build blob sync until GitHub adapter + quota model are proven in production.

**BYO bucket (expected first blob shape):** customer grants read-only IAM/access key scoped to `bucket/prefix/*`; sync worker pulls markdown on schedule; no canonical bytes on Paperclip app disk.

### 6.9 Monitoring (storage SLOs)

Integrations card and ops dashboard must expose:

```text
index_bytes_estimate (per company)
chunk_count / page_count
quota_utilization_percent
last_sync_duration_ms
sync_errors_24h
retrieval_p50_ms / p95_ms
companies_over_quota
```

Alert when:

- Fleet index growth exceeds weekly budget projection
- Sync queue depth > threshold
- >5% of companies over chunk quota

---

## 7. Performance model

### 7.1 Latency budget (retrieval hot path)

| Step | Target |
|------|--------|
| Auth + company scope check | <5 ms |
| Postgres chunk search (LIMIT 8) | 20–80 ms |
| Cache hit | <5 ms |
| Format citations | <10 ms |
| **Total retrieval** | **<100 ms** |

LLM inference dominates; wiki retrieval must stay noise.

### 7.2 Index implementation (v1)

- `wiki_chunks.content_tsv` — `tsvector` generated column
- GIN index on `(company_id, space_id)` + `content_tsv`
- Fallback: `pg_trgm` on `content` for short queries if needed
- **No embeddings in v1**

### 7.3 Caching

```text
Cache key: companyId + indexVersion + hash(normalizedQuery)
TTL: 60s (configurable to 120s)
Invalidation: indexVersion bump after successful sync
```

Do **not** cache full wikis or cross-tenant results.

### 7.4 Sync tiers

| Tier | Condition | Schedule |
|------|-----------|----------|
| A — hot | Retrieval or room activity in last 1 hr | Every 15 min |
| B — warm | Activity in last 7 days | Every 6 hr |
| C — cold | Otherwise | Every 24 hr or manual only |

Phase 3: GitHub webhook bumps hot tier on push to wiki repo.

---

## 8. Data model additions

Extend plugin namespace (or core company wiki tables if promoted later).

### 8.1 `wiki_instances` extensions

```text
storage_type: 'local' | 'github'   -- local = dev only
storage_config jsonb:
  github:
    integrationId: uuid
    repo: string          -- owner/name
    branch: string
    rootPath: string      -- '' or 'wiki/'
index_version: integer
enabled: boolean
```

### 8.2 `wiki_sync_state` (new)

```text
id, company_id, wiki_id, space_id
source_fingerprint     -- commit SHA
last_sync_started_at
last_sync_completed_at
last_sync_status       -- success | error | skipped
last_sync_error
doc_count, chunk_count
index_bytes_estimate
sync_duration_ms
```

### 8.3 `wiki_chunks` (new)

```text
id, company_id, wiki_id, space_id
path, chunk_index
title, content, content_hash
content_tsv (generated)
source_fingerprint   -- commit SHA when indexed
created_at, updated_at

UNIQUE (company_id, wiki_id, space_id, path, chunk_index)
INDEX (company_id, space_id)
GIN (content_tsv)
```

### 8.4 Existing tables (keep)

- `wiki_pages` — metadata catalog, backlinks, hashes
- `wiki_sources` — raw provenance
- `wiki_spaces` — multiple spaces per company
- `wiki_operations`, `wiki_query_sessions` — plugin ops

---

## 9. Security and isolation

1. Every chunk row has `company_id NOT NULL`.
2. Retrieval API requires board or agent auth with company membership.
3. Wiki Maintainer git writes require `agent_integration_grants` on the bound GitHub integration.
4. Phase 5 asset gate unchanged — no attachment/work-product body ingestion into wiki index.
5. Sync worker uses company-scoped credentials only; no shared git credentials across tenants.
6. Logs and activity receipts record `companyId`, `indexVersion`, `chunkIds` — never another tenant's paths.

---

## 10. Implementation phases

### Phase 1 — Hosted single-tenant proof (ship first)

**Goal:** One hosted company (Phantom) with git-backed wiki and fast retrieval.

```text
□ Knowledge Base card on Company Integrations page (GitHub source + Blob storage placeholder)
□ GitHub prerequisite warning when GitHub integration disconnected
□ wiki_instances.storage_type = github binding (storage_config.github.integrationId → company_integrations)
□ GitHubWikiKnowledgeAdapter uses company GitHub integration token (resolveGitHubInstallationToken) + manual knowledge sync API
□ wiki_chunks + wiki_sync_state migrations
□ Incremental sync (commit SHA fingerprint)
□ KnowledgeContextService.retrieve() + /knowledge/retrieve route
□ Wire Conference Room / CEO facilitator to knowledge + company state (both)
□ Integrations status: sync time, counts, quota %, errors
□ Disable local folder config in cloud_hosted mode
□ Per-company default quotas enforced on sync
```

**Exit criteria:**

- CEO room message retrieves knowledge chunks in <100 ms p95 (indexed company)
- CEO answer can combine knowledge chunks + live company state (issues/blockers)
- No git access on SSE hot path (verify via tracing)
- Knowledge bytes not written to Paperclip app disk

### Phase 2 — Multi-tenant hardening

```text
□ Tenant isolation tests (retrieval, sync, cache keys)
□ agent_integration_grants enforcement for maintainer writes
□ Retrieval activity receipts
□ Sync error handling + operator alerts
□ Hard quota enforcement + over-capacity UI
□ Sync tier scheduling (hot/warm/cold)
```

### Phase 3 — Write path on hosted

```text
□ Distillation → Phantom git commit → debounced re-sync
□ Ingest/query/lint writes to git repo
□ Scheduled sync cron
□ Bootstrap template repo (AGENTS.md, wiki/index.md scaffold) via first commit
```

### Phase 4 — Scale optimization

```text
□ Retrieval cache (Redis or in-memory with tenant keys)
□ Git webhook → hot-tier incremental sync
□ Shallow clone cache LRU on sync workers
□ Optional embeddings for tenants over chunk threshold
□ Postgres partitioning on company_id at 10k+ tenants
□ Fleet storage dashboard + cost projection alerts
```

---

## 11. Open questions (resolved)

| # | Question | Decision |
|---|----------|----------|
| 1 | One wiki per company or per department? | One wiki per company; **spaces** for departments |
| 2 | v1 source? | **Git** via company GitHub integration (reuse creds; no duplicate connect) |
| 2b | GitHub prerequisite UX? | **Warning + disabled setup** until GitHub integration connected |
| 2c | Second source? | **Blob storage** (deferred) — same index pipeline, customer-scoped read creds |
| 3 | Versioned / auditable? | **Git repo** is audit trail; index stores current snapshot + fingerprint |
| 4 | Agents cite chunks? | **Yes** — retrieval returns `path` + `chunkId` for citations and receipts |
| 5 | Plugin or first-class? | **Both** — Company Knowledge in Integrations (first-class) + `plugin-llm-wiki` (provider) |
| 6 | Product name vs package name? | UI: **Knowledge Base**; APIs: `company_knowledge`; package: **`plugin-llm-wiki`** (unchanged) |
| 7 | Obsidian integration? | **No** — customer clones/syncs git repo locally |
| 8 | Who pays for wiki storage? | **Customer** for git; **Paperclip** for bounded Postgres index only |
| 9 | Company State vs Knowledge? | **Separate services** — compose at facilitator, do not merge APIs |

---

## 12. Non-goals (this plan)

- Paperclip-managed canonical **blob storage** tier — later (after BYO blob adapter)
- Vector database / embedding pipeline in v1
- Cross-company wiki search
- Indexing attachment binaries or work-product URLs (Phase 5 gate)
- Replacing the plugin — behavior stays in `plugin-llm-wiki`
- Building Phantom credential broker (separate track)

---

## 13. Verification

### Phase 1 checks

```bash
pnpm --filter @paperclipai/plugin-llm-wiki test
pnpm -r typecheck
# API: POST /api/companies/:id/knowledge/sync → chunk count > 0
# API: POST /api/companies/:id/knowledge/retrieve { query } → chunks in <100ms
# Trace: Conference Room CEO message → no git subprocess on hot path
```

### Storage checks

- Create wiki with 500 pages in git → index size reported in Integrations UI
- Exceed chunk quota → sync refuses new pages with clear error
- Delete files in git → sync removes orphaned chunks
- Two companies → retrieval for A never returns B chunks (integration test)

---

## 14. Summary

**Company Knowledge** is economically viable when we are explicit:

```text
Customer git repo (or future: customer blob prefix)  = canonical storage (their cost)
Paperclip Postgres                                 = bounded derived index (our cost, ~1–1.5 MB / moderate company)
Knowledge sync (background)                        = tiered, fingerprint-skipped
KnowledgeContextService                            = hot path, <100 ms, tenant-scoped
Company State (separate)                           = live issues/blockers/runs — composed with knowledge at CEO/room
Quotas + retention                                 = prevent unbounded fleet growth
GitHub integration                                 = single connect path; Knowledge Base binds repo, does not re-auth
```

`plugin-llm-wiki` remains the Phase 1 provider (tools, Wiki Maintainer, distillation). Core adds **Integrations configure + knowledge sync + retrieve** so thousands of companies can have private, fast, isolated memory without Paperclip becoming a knowledge blob host. **Blob storage** is documented and UI-labeled but deferred until the GitHub adapter ships.
