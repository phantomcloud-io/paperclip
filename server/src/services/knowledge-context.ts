import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyIntegrations } from "@paperclipai/db";
import {
  derivePluginDatabaseNamespace,
  pluginDatabaseService,
} from "./plugin-database.js";
import { pluginRegistryService } from "./plugin-registry.js";
import {
  assertConfiguredLocalFolder,
  getStoredLocalFolders,
  inspectPluginLocalFolder,
  resolvePluginLocalFolderPath,
} from "./plugin-local-folders.js";
import { chunkMarkdownDocument } from "./knowledge-chunking.js";
import { buildGitHubKnowledgeSourceAdapter } from "./knowledge-source/github-adapter.js";
import {
  pathBoostPatternForQuery,
  planKnowledgeRetrieveAttempts,
  type KnowledgeRetrieveAttempt,
} from "./knowledge-retrieve-search.js";
import { badRequest, notFound } from "../errors.js";
import { companyIntegrationService } from "./company-integrations.js";
import { ghFetch, gitHubApiBase } from "./github-fetch.js";
import {
  inspectEnhancedMemoryStaffing,
  staffEnhancedMemoryCapability,
} from "./capability-staffing.js";
import { assertCanUseEnhancedMemory } from "./proxy-collaboration-gate.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type {
  CompanyKnowledgeConfigInput,
  CompanyKnowledgeGitHubReadiness,
  CompanyKnowledgeProbeInput,
  CompanyKnowledgeProbeResult,
  CompanyKnowledgeReadiness,
  CompanyKnowledgeReadinessCheck,
  CompanyKnowledgeRetrieveInput,
  CompanyKnowledgeRetrieveResult,
  CompanyKnowledgeStatus,
  CompanyKnowledgeStorageConfig,
  CompanyKnowledgeStorageType,
  CompanyKnowledgeSyncResult,
  CompanyKnowledgeWikiRootReadiness,
} from "@paperclipai/shared";

export interface KnowledgeContextServiceOptions {
  pluginWorkerManager?: PluginWorkerManager;
}

export const LLM_WIKI_PLUGIN_KEY = "paperclipai.plugin-llm-wiki";
export const LLM_WIKI_NAMESPACE = derivePluginDatabaseNamespace(LLM_WIKI_PLUGIN_KEY, "llm_wiki");
export const DEFAULT_WIKI_ID = "default";
export const DEFAULT_SPACE_SLUG = "default";
export const WIKI_ROOT_FOLDER_KEY = "wiki-root";

const DEFAULT_MAX_PAGES = 500;
const DEFAULT_MAX_CHUNKS = 2000;
const DEFAULT_MAX_CHUNK_CHARS = 4096;
const DEFAULT_RETRIEVE_LIMIT = 8;

type WikiChunkSearchRow = {
  id: string;
  path: string;
  title: string | null;
  content: string;
  source_type: string;
  rank: number;
};

function tsquerySql(mode: KnowledgeRetrieveAttempt["mode"]): string {
  return mode === "websearch"
    ? "websearch_to_tsquery('english', $4)"
    : "plainto_tsquery('english', $4)";
}

async function searchWikiChunks(
  pluginDb: ReturnType<typeof pluginDatabaseService>,
  pluginId: string,
  ns: string,
  companyId: string,
  spaceId: string,
  attempt: KnowledgeRetrieveAttempt,
  limit: number,
  pathBoostPattern: string | null,
): Promise<WikiChunkSearchRow[]> {
  // Hard tenant boundary: company_id + wiki_id + space_id on every query — never cross-company.
  const tsquery = tsquerySql(attempt.mode);
  return pluginDb.query<WikiChunkSearchRow>(
    pluginId,
    `SELECT id, path, title, content, source_type,
            ts_rank_cd(
              to_tsvector('english', coalesce(title, '') || ' ' || content),
              ${tsquery}
            )
            + CASE
                WHEN $6::text IS NOT NULL AND (
                  path ILIKE $6 OR coalesce(title, '') ILIKE $6
                ) THEN 0.2
                ELSE 0
              END AS rank
       FROM ${ns}.wiki_chunks
      WHERE company_id = $1 AND wiki_id = $2 AND space_id = $3
        AND to_tsvector('english', coalesce(title, '') || ' ' || content) @@ ${tsquery}
      ORDER BY rank DESC, path ASC, chunk_index ASC
      LIMIT $5`,
    [companyId, DEFAULT_WIKI_ID, spaceId, attempt.searchQuery, limit, pathBoostPattern],
  );
}

function isLocalTrustedDeployment(): boolean {
  return process.env.PAPERCLIP_DEPLOYMENT_MODE?.trim() === "local_trusted";
}

type WikiInstanceRow = {
  id: string;
  company_id: string;
  wiki_id: string;
  storage_type: string;
  storage_config: Record<string, unknown>;
  index_version: number;
  enabled: boolean;
};

type WikiSpaceRow = {
  id: string;
  slug: string;
};

type WikiSyncStateRow = {
  last_sync_status: string;
  source_fingerprint: string | null;
  last_sync_started_at: Date | string | null;
  last_sync_completed_at: Date | string | null;
  last_sync_error: string | null;
  doc_count: number;
  chunk_count: number;
  index_bytes_estimate: number | string;
  sync_duration_ms: number | null;
};

function asStorageConfig(value: unknown): CompanyKnowledgeStorageConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as CompanyKnowledgeStorageConfig;
}

function quotaUtilization(chunkCount: number): number {
  return Math.min(100, Math.round((chunkCount / DEFAULT_MAX_CHUNKS) * 100));
}

async function getLlmWikiPluginId(db: Db): Promise<string> {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(LLM_WIKI_PLUGIN_KEY);
  if (!plugin) {
    throw notFound("LLM Wiki plugin is not installed");
  }
  return plugin.id;
}

async function ensureWikiInstance(
  db: Db,
  pluginId: string,
  companyId: string,
): Promise<WikiInstanceRow> {
  const pluginDb = pluginDatabaseService(db);
  const ns = LLM_WIKI_NAMESPACE;
  const rows = await pluginDb.query<WikiInstanceRow>(
    pluginId,
    `SELECT id, company_id, wiki_id, storage_type, storage_config, index_version, enabled
       FROM ${ns}.wiki_instances
      WHERE company_id = $1 AND wiki_id = $2
      LIMIT 1`,
    [companyId, DEFAULT_WIKI_ID],
  );
  if (rows[0]) return rows[0];

  const id = randomUUID();
  await pluginDb.execute(
    pluginId,
    `INSERT INTO ${ns}.wiki_instances
       (id, company_id, wiki_id, storage_type, storage_config, index_version, enabled)
     VALUES ($1, $2, $3, 'local', '{}'::jsonb, 0, false)`,
    [id, companyId, DEFAULT_WIKI_ID],
  );
  return {
    id,
    company_id: companyId,
    wiki_id: DEFAULT_WIKI_ID,
    storage_type: "local",
    storage_config: {},
    index_version: 0,
    enabled: false,
  };
}

async function getDefaultSpace(
  db: Db,
  pluginId: string,
  companyId: string,
  spaceSlug = DEFAULT_SPACE_SLUG,
): Promise<WikiSpaceRow> {
  const pluginDb = pluginDatabaseService(db);
  const ns = LLM_WIKI_NAMESPACE;
  const rows = await pluginDb.query<WikiSpaceRow>(
    pluginId,
    `SELECT id, slug
       FROM ${ns}.wiki_spaces
      WHERE company_id = $1 AND wiki_id = $2 AND slug = $3 AND status = 'active'
      LIMIT 1`,
    [companyId, DEFAULT_WIKI_ID, spaceSlug],
  );
  if (rows[0]) return rows[0];

  // The "default" space row is never created by any other step in this
  // service (unlike wiki_instances, see ensureWikiInstance above) -- lazily
  // create it here the same way plugin-llm-wiki's own ensureDefaultSpace
  // does, so getStatus/updateConfig/sync/retrieve never 404 on a company
  // that's simply never had this space provisioned yet. Non-default named
  // spaces (created via the plugin's own createSpace flow) stay strict --
  // a missing named space really is a 404, not something to auto-create.
  if (spaceSlug !== DEFAULT_SPACE_SLUG) {
    throw notFound(`Wiki space "${spaceSlug}" was not found for this company`);
  }
  const id = randomUUID();
  await pluginDb.execute(
    pluginId,
    `INSERT INTO ${ns}.wiki_spaces
       (id, company_id, wiki_id, slug, display_name, space_type, folder_mode, root_folder_key, path_prefix, access_scope, status, settings)
     VALUES ($1, $2, $3, $4, $4, 'local_folder', 'managed_subfolder', $5, NULL, 'shared', 'active', '{}'::jsonb)
     ON CONFLICT (company_id, wiki_id, slug) DO NOTHING`,
    [id, companyId, DEFAULT_WIKI_ID, DEFAULT_SPACE_SLUG, WIKI_ROOT_FOLDER_KEY],
  );
  const ensured = await pluginDb.query<WikiSpaceRow>(
    pluginId,
    `SELECT id, slug
       FROM ${ns}.wiki_spaces
      WHERE company_id = $1 AND wiki_id = $2 AND slug = $3 AND status = 'active'
      LIMIT 1`,
    [companyId, DEFAULT_WIKI_ID, spaceSlug],
  );
  if (!ensured[0]) {
    throw notFound(`Wiki space "${spaceSlug}" was not found for this company`);
  }
  return ensured[0];
}

async function getSyncState(
  db: Db,
  pluginId: string,
  companyId: string,
  spaceId: string,
): Promise<WikiSyncStateRow | null> {
  const pluginDb = pluginDatabaseService(db);
  const ns = LLM_WIKI_NAMESPACE;
  const rows = await pluginDb.query<WikiSyncStateRow>(
    pluginId,
    `SELECT last_sync_status, source_fingerprint, last_sync_started_at, last_sync_completed_at,
            last_sync_error, doc_count, chunk_count, index_bytes_estimate, sync_duration_ms
       FROM ${ns}.wiki_sync_state
      WHERE company_id = $1 AND wiki_id = $2 AND space_id = $3
      LIMIT 1`,
    [companyId, DEFAULT_WIKI_ID, spaceId],
  );
  return rows[0] ?? null;
}

async function resolveLocalWikiRoot(db: Db, pluginId: string, companyId: string): Promise<string> {
  const status = await getWikiRootFolderStatus(db, pluginId, companyId);
  assertConfiguredLocalFolder(status);
  return status.realPath!;
}

async function getWikiRootFolderStatus(db: Db, pluginId: string, companyId: string) {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(LLM_WIKI_PLUGIN_KEY);
  if (!plugin) throw notFound("LLM Wiki plugin is not installed");

  const settings = await registry.getCompanySettings(plugin.id, companyId);
  const folderConfig = getStoredLocalFolders(settings?.settingsJson)[WIKI_ROOT_FOLDER_KEY] ?? null;
  const declaration = plugin.manifestJson.localFolders?.find((item) => item.folderKey === WIKI_ROOT_FOLDER_KEY) ?? null;
  return inspectPluginLocalFolder({
    folderKey: WIKI_ROOT_FOLDER_KEY,
    declaration,
    storedConfig: folderConfig,
  });
}

async function countMarkdownDocs(rootPath: string): Promise<number> {
  const wiki = await listMarkdownFiles(rootPath, "wiki");
  const raw = await listMarkdownFiles(rootPath, "raw");
  return wiki.length + raw.length;
}

async function getGitHubReadiness(db: Db, companyId: string): Promise<CompanyKnowledgeGitHubReadiness> {
  const rows = await db
    .select()
    .from(companyIntegrations)
    .where(and(eq(companyIntegrations.companyId, companyId), eq(companyIntegrations.provider, "github")))
    .limit(1);
  const integration = rows[0] ?? null;
  const config = (integration?.config ?? {}) as { repos?: string[]; phase?: string };
  const connected =
    integration?.status === "connected" &&
    (config.phase === "connected" || Boolean(integration.externalRef));
  return {
    integrationConnected: connected,
    integrationId: integration?.id ?? null,
    repos: Array.isArray(config.repos) ? config.repos.filter((repo) => typeof repo === "string") : [],
  };
}

function buildReadiness(input: {
  pluginId: string | null;
  wikiRoot: CompanyKnowledgeWikiRootReadiness | null;
  github: CompanyKnowledgeGitHubReadiness | null;
  enabled: boolean;
  storageType: CompanyKnowledgeStorageType;
  storageConfig: CompanyKnowledgeStorageConfig;
  syncChunkCount: number;
}): CompanyKnowledgeReadiness {
  const checks: CompanyKnowledgeReadinessCheck[] = [];
  const pluginInstalled = Boolean(input.pluginId);

  checks.push({
    id: "plugin_installed",
    label: "LLM Wiki plugin installed",
    ok: pluginInstalled,
    detail: pluginInstalled ? undefined : "Install the LLM Wiki plugin before enabling Company Knowledge.",
  });

  if (input.wikiRoot) {
    checks.push({
      id: "wiki_root_configured",
      label: "Wiki root path configured",
      ok: input.wikiRoot.configured,
      detail: input.wikiRoot.path ?? undefined,
    });
    checks.push({
      id: "wiki_root_readable",
      label: "Wiki root readable",
      ok: input.wikiRoot.readable,
    });
    checks.push({
      id: "wiki_root_writable",
      label: "Wiki root writable",
      ok: input.wikiRoot.writable,
    });
    checks.push({
      id: "wiki_baseline_files",
      label: "Baseline wiki files present",
      ok: input.wikiRoot.missingFiles.length === 0,
      detail:
        input.wikiRoot.missingFiles.length > 0
          ? `Missing: ${input.wikiRoot.missingFiles.join(", ")}`
          : undefined,
    });
    checks.push({
      id: "wiki_baseline_dirs",
      label: "Wiki folders present",
      ok: input.wikiRoot.missingDirectories.length === 0,
      detail:
        input.wikiRoot.missingDirectories.length > 0
          ? `Missing: ${input.wikiRoot.missingDirectories.join(", ")}`
          : undefined,
    });
    if (input.wikiRoot.healthy && input.wikiRoot.markdownDocCount !== null) {
      checks.push({
        id: "wiki_markdown_docs",
        label: "Markdown documents found",
        ok: input.wikiRoot.markdownDocCount > 0,
        detail:
          input.wikiRoot.markdownDocCount > 0
            ? `${input.wikiRoot.markdownDocCount} documents in wiki/ and raw/`
            : "Add markdown files under wiki/ or raw/ before syncing.",
      });
    }
  }

  if (input.github) {
    checks.push({
      id: "github_connected",
      label: "GitHub integration connected",
      ok: input.github.integrationConnected,
    });
    const selectedRepo = input.storageConfig.github?.repo?.trim() ?? "";
    checks.push({
      id: "github_repo_selected",
      label: "Repository selected",
      ok: Boolean(selectedRepo),
      detail: selectedRepo || undefined,
    });
    const repoInScope =
      !selectedRepo ||
      input.github.repos.length === 0 ||
      input.github.repos.includes(selectedRepo);
    checks.push({
      id: "github_repo_in_scope",
      label: "Repository available on integration",
      ok: repoInScope,
      detail: repoInScope ? undefined : `${selectedRepo} is not in the connected GitHub repos list.`,
    });
  }

  const readyToEnableLocal = Boolean(
    pluginInstalled &&
      input.wikiRoot?.healthy &&
      (input.wikiRoot.markdownDocCount ?? 0) > 0,
  );
  const selectedRepo = input.storageConfig.github?.repo?.trim() ?? "";
  const readyToEnableGitHub = Boolean(
    pluginInstalled &&
      input.github?.integrationConnected &&
      selectedRepo &&
      (input.github.repos.length === 0 || input.github.repos.includes(selectedRepo)),
  );
  const readyToSync =
    input.enabled &&
    ((input.storageType === "local" && readyToEnableLocal) ||
      (input.storageType === "github" && readyToEnableGitHub));

  return {
    pluginInstalled,
    pluginId: input.pluginId,
    wikiRoot: input.wikiRoot,
    github: input.github,
    checks,
    readyToEnableLocal,
    readyToEnableGitHub,
    readyToSync,
  };
}

async function buildWikiRootReadiness(
  db: Db,
  pluginId: string,
  companyId: string,
): Promise<CompanyKnowledgeWikiRootReadiness> {
  const status = await getWikiRootFolderStatus(db, pluginId, companyId);
  let markdownDocCount: number | null = null;
  if (status.healthy && status.realPath) {
    markdownDocCount = await countMarkdownDocs(status.realPath);
  }
  return {
    folderKey: WIKI_ROOT_FOLDER_KEY,
    configured: status.configured,
    healthy: status.healthy,
    path: status.path,
    readable: status.readable,
    writable: status.writable,
    missingDirectories: status.missingDirectories,
    missingFiles: status.missingFiles,
    problems: status.problems,
    markdownDocCount,
  };
}

async function listMarkdownFiles(rootPath: string, relativeDir: string): Promise<string[]> {
  const absoluteDir = path.resolve(rootPath, relativeDir);
  const rootReal = await fs.realpath(rootPath).catch(() => null);
  if (!rootReal) return [];
  const dirReal = await fs.realpath(absoluteDir).catch(() => null);
  if (!dirReal || !dirReal.startsWith(rootReal)) return [];

  const results: string[] = [];
  async function walk(currentRelative: string) {
    const absolute = path.resolve(rootPath, currentRelative);
    const entries = await fs.readdir(absolute, { withFileTypes: true });
    for (const entry of entries) {
      const rel = path.posix.join(currentRelative.split(path.sep).join("/"), entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        await walk(rel);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".md")) {
        results.push(rel);
      }
    }
  }
  await walk(relativeDir.split(path.sep).join("/"));
  return results.sort();
}

function fingerprintForPaths(paths: string[], contentsByPath: Map<string, string>): string {
  const hash = createHash("sha256");
  for (const relPath of paths) {
    hash.update(relPath);
    hash.update("\0");
    hash.update(contentsByPath.get(relPath) ?? "");
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function getWikiRootRequirements(db: Db): Promise<{ requiredDirectories: string[]; requiredFiles: string[] }> {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(LLM_WIKI_PLUGIN_KEY);
  const declaration =
    plugin?.manifestJson.localFolders?.find((folder) => folder.folderKey === WIKI_ROOT_FOLDER_KEY) ?? null;
  return {
    requiredDirectories: declaration?.requiredDirectories ?? [],
    requiredFiles: declaration?.requiredFiles ?? [],
  };
}

function parseOwnerRepo(repo: string): { owner: string; repo: string } | null {
  const parts = repo.trim().split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return { owner: parts[0]!, repo: parts[1]! };
}

function joinRepoRelativePath(rootPath: string | undefined, relative: string): string {
  const root = (rootPath ?? "").replace(/^\/+|\/+$/g, "");
  const rel = relative.replace(/^\/+/, "");
  return root ? `${root}/${rel}` : rel;
}

function encodeGitHubPath(filePath: string): string {
  return filePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function githubJsonFetch<T>(
  url: string,
  token: string,
): Promise<{ ok: true; data: T } | { ok: false; status: number }> {
  const response = await ghFetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    return { ok: false, status: response.status };
  }
  return { ok: true, data: (await response.json()) as T };
}

async function describeGitHubRepoAccessFailure(input: {
  apiBase: string;
  token: string;
  repoValue: string;
  status: number;
  flow?: string | null;
}): Promise<string> {
  if (input.status !== 404 && input.status !== 403) {
    return `GitHub returned ${input.status} while checking repository access.`;
  }

  const userResult = await githubJsonFetch<{ login?: string }>(`${input.apiBase}/user`, input.token);
  const login = userResult.ok ? userResult.data.login?.trim() : null;
  const parts = [
    `Repository ${input.repoValue} was not found or is not accessible with the connected GitHub integration.`,
  ];
  if (login) {
    parts.push(`Authenticated as ${login}.`);
  }

  if (input.flow === "pat") {
    parts.push(
      "For private org repos, grant this personal access token access to the repository (classic token: repo scope plus authorize SSO for the org; fine-grained token: include PhantomOrganization/docs).",
    );
    const reposResult = await githubJsonFetch<Array<{ full_name?: string }>>(
      `${input.apiBase}/user/repos?per_page=8&affiliation=owner,collaborator,organization_member`,
      input.token,
    );
    if (reposResult.ok) {
      const visible = reposResult.data
        .map((row) => row.full_name?.trim())
        .filter((name): name is string => Boolean(name));
      if (visible.length > 0) {
        parts.push(`Token can currently see: ${visible.slice(0, 5).join(", ")}${visible.length > 5 ? ", …" : ""}.`);
      } else {
        parts.push("Token cannot list any repositories — it likely lacks repository read scope.");
      }
    }
    return parts.join(" ");
  }

  if (input.status === 403) {
    return [
      `GitHub denied access to ${input.repoValue} (403).`,
      "The connected GitHub App installation token cannot read this repo right now.",
      "In GitHub → Settings → Applications → Installed GitHub Apps, open the app tied to this workspace,",
      "confirm the org that owns the repo is selected and Contents: Read is granted,",
      "then in Proxy: Settings → GitHub → disconnect and reconnect so the workspace gets a fresh installation token.",
    ].join(" ");
  }
  return parts.join(" ");
}

async function githubPathCheck(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  ref: string,
  filePath: string,
  expectDir: boolean,
): Promise<{ exists: boolean; status: number }> {
  const encodedPath = encodeGitHubPath(filePath);
  const result = await githubJsonFetch<unknown>(
    `${apiBase}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    token,
  );
  if (!result.ok) {
    return { exists: false, status: result.status };
  }
  const body = result.data;
  if (expectDir) {
    return {
      exists:
        Array.isArray(body) ||
        (typeof body === "object" && body !== null && (body as { type?: string }).type === "dir"),
      status: 200,
    };
  }
  return {
    exists: typeof body === "object" && body !== null && (body as { type?: string }).type === "file",
    status: 200,
  };
}

async function countGitHubMarkdownDocs(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  ref: string,
  rootPath: string | undefined,
): Promise<number> {
  let total = 0;
  for (const dir of ["wiki", "raw"]) {
    const dirPath = joinRepoRelativePath(rootPath, dir);
    const encodedPath = encodeGitHubPath(dirPath);
    const result = await githubJsonFetch<Array<{ name?: string; type?: string }>>(
      `${apiBase}/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      token,
    );
    if (!result.ok || !Array.isArray(result.data)) continue;
    for (const entry of result.data) {
      if (entry.type === "file" && typeof entry.name === "string" && entry.name.endsWith(".md")) {
        total += 1;
      }
    }
  }
  return total;
}

function toPluginTimestamp(value: Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

async function upsertSyncState(
  db: Db,
  pluginId: string,
  input: {
    companyId: string;
    spaceId: string;
    status: string;
    sourceFingerprint?: string | null;
    startedAt?: Date | null;
    completedAt?: Date | null;
    error?: string | null;
    docCount?: number;
    chunkCount?: number;
    indexBytesEstimate?: number;
    syncDurationMs?: number | null;
  },
) {
  const pluginDb = pluginDatabaseService(db);
  const ns = LLM_WIKI_NAMESPACE;
  const existing = await getSyncState(db, pluginId, input.companyId, input.spaceId);
  if (!existing) {
    await pluginDb.execute(
      pluginId,
      `INSERT INTO ${ns}.wiki_sync_state
         (id, company_id, wiki_id, space_id, source_fingerprint, last_sync_started_at,
          last_sync_completed_at, last_sync_status, last_sync_error, doc_count, chunk_count,
          index_bytes_estimate, sync_duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        randomUUID(),
        input.companyId,
        DEFAULT_WIKI_ID,
        input.spaceId,
        input.sourceFingerprint ?? null,
        toPluginTimestamp(input.startedAt),
        toPluginTimestamp(input.completedAt),
        input.status,
        input.error ?? null,
        input.docCount ?? 0,
        input.chunkCount ?? 0,
        input.indexBytesEstimate ?? 0,
        input.syncDurationMs ?? null,
      ],
    );
    return;
  }

  await pluginDb.execute(
    pluginId,
    `UPDATE ${ns}.wiki_sync_state
        SET source_fingerprint = COALESCE($4, source_fingerprint),
            last_sync_started_at = COALESCE($5, last_sync_started_at),
            last_sync_completed_at = COALESCE($6, last_sync_completed_at),
            last_sync_status = $7,
            last_sync_error = $8,
            doc_count = COALESCE($9, doc_count),
            chunk_count = COALESCE($10, chunk_count),
            index_bytes_estimate = COALESCE($11, index_bytes_estimate),
            sync_duration_ms = COALESCE($12, sync_duration_ms),
            updated_at = now()
      WHERE company_id = $1 AND wiki_id = $2 AND space_id = $3`,
    [
      input.companyId,
      DEFAULT_WIKI_ID,
      input.spaceId,
      input.sourceFingerprint ?? null,
      toPluginTimestamp(input.startedAt),
      toPluginTimestamp(input.completedAt),
      input.status,
      input.error ?? null,
      input.docCount ?? null,
      input.chunkCount ?? null,
      input.indexBytesEstimate ?? null,
      input.syncDurationMs ?? null,
    ],
  );
}

export function knowledgeContextService(db: Db, options: KnowledgeContextServiceOptions = {}) {
  const staffingOptions = { pluginWorkerManager: options.pluginWorkerManager };

  return {
    async getStatus(companyId: string): Promise<CompanyKnowledgeStatus> {
      const pluginId = await getLlmWikiPluginId(db);
      const instance = await ensureWikiInstance(db, pluginId, companyId);
      const space = await getDefaultSpace(db, pluginId, companyId);
      const sync = await getSyncState(db, pluginId, companyId, space.id);
      const storageConfig = asStorageConfig(instance.storage_config);
      const [wikiRoot, github] = await Promise.all([
        buildWikiRootReadiness(db, pluginId, companyId),
        getGitHubReadiness(db, companyId),
      ]);
      const readiness = buildReadiness({
        pluginId,
        wikiRoot,
        github,
        enabled: instance.enabled,
        storageType: instance.storage_type as CompanyKnowledgeStorageType,
        storageConfig,
        syncChunkCount: sync?.chunk_count ?? 0,
      });
      const staffing = await inspectEnhancedMemoryStaffing(
        db,
        companyId,
        Boolean(instance.enabled),
        staffingOptions,
      );

      return {
        companyId,
        wikiId: instance.wiki_id,
        enabled: instance.enabled,
        storageType: instance.storage_type as CompanyKnowledgeStorageType,
        storageConfig,
        indexVersion: instance.index_version,
        sync: {
          status: sync?.last_sync_status ?? "idle",
          sourceFingerprint: sync?.source_fingerprint ?? null,
          lastSyncStartedAt: sync?.last_sync_started_at ? new Date(sync.last_sync_started_at).toISOString() : null,
          lastSyncCompletedAt: sync?.last_sync_completed_at ? new Date(sync.last_sync_completed_at).toISOString() : null,
          lastSyncError: sync?.last_sync_error ?? null,
          docCount: sync?.doc_count ?? 0,
          chunkCount: sync?.chunk_count ?? 0,
          indexBytesEstimate: Number(sync?.index_bytes_estimate ?? 0),
          syncDurationMs: sync?.sync_duration_ms ?? null,
        },
        quotas: {
          maxPages: DEFAULT_MAX_PAGES,
          maxChunks: DEFAULT_MAX_CHUNKS,
          maxChunkBytes: DEFAULT_MAX_CHUNK_CHARS,
          utilizationPercent: quotaUtilization(sync?.chunk_count ?? 0),
        },
        readiness,
        staffing: {
          upkeep: staffing.upkeep,
          applied: staffing.applied,
          skippedReason: staffing.skippedReason,
          agentId: staffing.agentId,
          agentStatus: staffing.agentStatus,
        },
      };
    },

    async updateConfig(companyId: string, input: CompanyKnowledgeConfigInput): Promise<CompanyKnowledgeStatus> {
      const pluginId = await getLlmWikiPluginId(db);
      const instance = await ensureWikiInstance(db, pluginId, companyId);
      const pluginDb = pluginDatabaseService(db);
      const ns = LLM_WIKI_NAMESPACE;

      const nextStorageType = (input.storageType ?? instance.storage_type) as CompanyKnowledgeStorageType;
      const nextStorageConfig = input.storageConfig ?? asStorageConfig(instance.storage_config);
      const nextEnabled = input.enabled ?? instance.enabled;

      if (nextStorageType === "github") {
        const github = nextStorageConfig.github;
        if (!github?.integrationId || !github.repo?.trim()) {
          throw badRequest("GitHub storage requires integrationId and repo");
        }
      }

      if (nextStorageType === "local" && !isLocalTrustedDeployment()) {
        throw badRequest("Local wiki folders are dev-only. Use GitHub or S3 as your knowledge source.");
      }

      if (nextEnabled && !instance.enabled) {
        await assertCanUseEnhancedMemory(db, companyId);
      }

      if (nextEnabled) {
        const [wikiRoot, github] = await Promise.all([
          buildWikiRootReadiness(db, pluginId, companyId),
          getGitHubReadiness(db, companyId),
        ]);
        const readiness = buildReadiness({
          pluginId,
          wikiRoot,
          github,
          enabled: true,
          storageType: nextStorageType,
          storageConfig: nextStorageConfig,
          syncChunkCount: 0,
        });
        if (nextStorageType === "local" && !readiness.readyToEnableLocal) {
          const failed = readiness.checks.find((check) => !check.ok);
          throw badRequest(
            failed?.detail
              ? `Company Knowledge is not ready: ${failed.label} — ${failed.detail}`
              : `Company Knowledge is not ready: ${failed?.label ?? "wiki root checks failed"}`,
          );
        }
        if (nextStorageType === "github" && !readiness.readyToEnableGitHub) {
          const failed = readiness.checks.find((check) => !check.ok && check.id.startsWith("github"));
          throw badRequest(
            failed?.detail
              ? `Company Knowledge is not ready: ${failed.label} — ${failed.detail}`
              : `Company Knowledge is not ready: ${failed?.label ?? "GitHub checks failed"}`,
          );
        }
      }

      await pluginDb.execute(
        pluginId,
        `UPDATE ${ns}.wiki_instances
            SET enabled = $3,
                storage_type = $4,
                storage_config = $5::jsonb,
                updated_at = now()
          WHERE company_id = $1 AND wiki_id = $2`,
        [
          companyId,
          DEFAULT_WIKI_ID,
          nextEnabled,
          nextStorageType,
          JSON.stringify(nextStorageConfig),
        ],
      );

      // Capability staffing: staff Wiki Maintainer + upkeep routines when Enhanced Memory
      // is connected with usable storage; pause (do not delete) on disconnect.
      if (nextEnabled) {
        let staffing;
        try {
          staffing = await staffEnhancedMemoryCapability(db, companyId, {
            enabled: true,
            storageUsable: true,
          }, staffingOptions);
        } catch (err) {
          await pluginDb.execute(
            pluginId,
            `UPDATE ${ns}.wiki_instances
                SET enabled = false, updated_at = now()
              WHERE company_id = $1 AND wiki_id = $2`,
            [companyId, DEFAULT_WIKI_ID],
          );
          throw err;
        }
        if (!staffing.applied) {
          await pluginDb.execute(
            pluginId,
            `UPDATE ${ns}.wiki_instances
                SET enabled = false, updated_at = now()
              WHERE company_id = $1 AND wiki_id = $2`,
            [companyId, DEFAULT_WIKI_ID],
          );
          const reason =
            staffing.skippedReason === "plugin_not_installed"
              ? "Enhanced Memory upkeep is unavailable because the knowledge plugin is not ready."
              : staffing.skippedReason === "storage_not_usable"
                ? "Enhanced Memory upkeep requires usable wiki storage."
                : "Enhanced Memory connected, but knowledge upkeep could not be started. Try again.";
          throw badRequest(reason);
        }
      } else {
        await staffEnhancedMemoryCapability(db, companyId, { enabled: false }, staffingOptions);
      }

      return this.getStatus(companyId);
    },

    async sync(companyId: string, options?: { spaceSlug?: string }): Promise<CompanyKnowledgeSyncResult> {
      const started = Date.now();
      const pluginId = await getLlmWikiPluginId(db);
      const instance = await ensureWikiInstance(db, pluginId, companyId);
      if (!instance.enabled) {
        throw badRequest("Company Knowledge is not enabled for this company");
      }

      const space = await getDefaultSpace(db, pluginId, companyId, options?.spaceSlug ?? DEFAULT_SPACE_SLUG);
      const storageType = instance.storage_type as CompanyKnowledgeStorageType;

      await upsertSyncState(db, pluginId, {
        companyId,
        spaceId: space.id,
        status: "running",
        startedAt: new Date(),
        error: null,
      });

      try {
        const pluginDb = pluginDatabaseService(db);
        const ns = LLM_WIKI_NAMESPACE;
        const storageConfig = asStorageConfig(instance.storage_config);

        let markdownPaths: string[] = [];
        const contentsByPath = new Map<string, string>();
        let fingerprint = "";
        let sourceType: "local_wiki" | "github_wiki" = "local_wiki";

        if (storageType === "github") {
          const adapter = await buildGitHubKnowledgeSourceAdapter(db, companyId, storageConfig, {
            maxDocuments: DEFAULT_MAX_PAGES,
          });
          fingerprint = await adapter.getFingerprint();
          const docs = await adapter.listDocuments();
          for (const doc of docs) {
            try {
              const raw = await adapter.readDocument(doc.path);
              if (!raw.trim()) continue;
              contentsByPath.set(doc.path, raw);
            } catch {
              continue;
            }
          }
          markdownPaths = [...contentsByPath.keys()].sort();
          sourceType = "github_wiki";
        } else {
          const rootPath = await resolveLocalWikiRoot(db, pluginId, companyId);
          markdownPaths = [
            ...(await listMarkdownFiles(rootPath, "wiki")),
            ...(await listMarkdownFiles(rootPath, "raw")),
          ].slice(0, DEFAULT_MAX_PAGES);

          for (const relPath of markdownPaths) {
            const resolved = await resolvePluginLocalFolderPath(rootPath, relPath, { mustExist: true });
            const raw = await fs.readFile(resolved.realPath, "utf8");
            if (raw.length > 512 * 1024) continue;
            contentsByPath.set(relPath, raw);
          }
          fingerprint = fingerprintForPaths(markdownPaths, contentsByPath);
          sourceType = "local_wiki";
        }

        const previous = await getSyncState(db, pluginId, companyId, space.id);
        if (previous?.source_fingerprint === fingerprint && previous.last_sync_status === "success") {
          return {
            companyId,
            wikiId: DEFAULT_WIKI_ID,
            indexVersion: instance.index_version,
            status: "skipped",
            sourceFingerprint: fingerprint,
            docCount: previous.doc_count,
            chunkCount: previous.chunk_count,
            indexBytesEstimate: Number(previous.index_bytes_estimate ?? 0),
            syncDurationMs: Date.now() - started,
            skipped: true,
            error: null,
          };
        }

        await pluginDb.execute(
          pluginId,
          `DELETE FROM ${ns}.wiki_chunks
            WHERE company_id = $1 AND wiki_id = $2 AND space_id = $3`,
          [companyId, DEFAULT_WIKI_ID, space.id],
        );

        let chunkCount = 0;
        let indexBytes = 0;
        for (const relPath of markdownPaths) {
          const contents = contentsByPath.get(relPath);
          if (!contents) continue;
          const chunks = chunkMarkdownDocument({ path: relPath, contents, maxChunkChars: DEFAULT_MAX_CHUNK_CHARS });
          for (const chunk of chunks) {
            if (chunkCount >= DEFAULT_MAX_CHUNKS) break;
            await pluginDb.execute(
              pluginId,
              `INSERT INTO ${ns}.wiki_chunks
                 (id, company_id, wiki_id, space_id, path, chunk_index, title, content, content_hash,
                  source_type, source_fingerprint)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
              [
                randomUUID(),
                companyId,
                DEFAULT_WIKI_ID,
                space.id,
                chunk.path,
                chunk.chunkIndex,
                chunk.title,
                chunk.content,
                chunk.contentHash,
                sourceType,
                fingerprint,
              ],
            );
            chunkCount += 1;
            indexBytes += Buffer.byteLength(chunk.content, "utf8");
          }
          if (chunkCount >= DEFAULT_MAX_CHUNKS) break;
        }

        const nextIndexVersion = instance.index_version + 1;
        await pluginDb.execute(
          pluginId,
          `UPDATE ${ns}.wiki_instances
              SET index_version = $3, updated_at = now()
            WHERE company_id = $1 AND wiki_id = $2`,
          [companyId, DEFAULT_WIKI_ID, nextIndexVersion],
        );

        const syncDurationMs = Date.now() - started;
        await upsertSyncState(db, pluginId, {
          companyId,
          spaceId: space.id,
          status: "success",
          sourceFingerprint: fingerprint,
          completedAt: new Date(),
          error: null,
          docCount: markdownPaths.length,
          chunkCount,
          indexBytesEstimate: indexBytes,
          syncDurationMs,
        });

        return {
          companyId,
          wikiId: DEFAULT_WIKI_ID,
          indexVersion: nextIndexVersion,
          status: "success",
          sourceFingerprint: fingerprint,
          docCount: markdownPaths.length,
          chunkCount,
          indexBytesEstimate: indexBytes,
          syncDurationMs,
          skipped: false,
          error: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await upsertSyncState(db, pluginId, {
          companyId,
          spaceId: space.id,
          status: "error",
          completedAt: new Date(),
          error: message,
          syncDurationMs: Date.now() - started,
        });
        throw error;
      }
    },

    async retrieve(
      companyId: string,
      input: CompanyKnowledgeRetrieveInput,
    ): Promise<CompanyKnowledgeRetrieveResult> {
      const pluginId = await getLlmWikiPluginId(db);
      const instance = await ensureWikiInstance(db, pluginId, companyId);
      if (!instance.enabled) {
        throw badRequest("Company Knowledge is not enabled for this company");
      }

      const query = input.query?.trim();
      if (!query) {
        throw badRequest("query is required");
      }

      const space = await getDefaultSpace(db, pluginId, companyId, input.spaceSlug ?? DEFAULT_SPACE_SLUG);
      const limit = Math.max(1, Math.min(20, input.limit ?? DEFAULT_RETRIEVE_LIMIT));
      const pluginDb = pluginDatabaseService(db);
      const ns = LLM_WIKI_NAMESPACE;
      const pathBoostPattern = pathBoostPatternForQuery(query);
      const attempts = planKnowledgeRetrieveAttempts(query);

      let rows: WikiChunkSearchRow[] = [];
      for (const attempt of attempts) {
        const found = await searchWikiChunks(
          pluginDb,
          pluginId,
          ns,
          companyId,
          space.id,
          attempt,
          limit,
          pathBoostPattern,
        );
        if (found.length > 0) {
          rows = found;
          break;
        }
      }

      const chunks = rows.map((row) => ({
        chunkId: row.id,
        path: row.path,
        title: row.title,
        text: row.content,
        score: Number(row.rank ?? 0),
        sourceType: row.source_type,
      }));

      return {
        companyId,
        wikiId: DEFAULT_WIKI_ID,
        indexVersion: instance.index_version,
        query,
        chunks,
        citations: chunks.map((chunk) => ({ path: chunk.path, chunkId: chunk.chunkId })),
      };
    },

    async tryRetrieve(
      companyId: string,
      input: CompanyKnowledgeRetrieveInput,
    ): Promise<CompanyKnowledgeRetrieveResult | null> {
      try {
        const pluginId = await getLlmWikiPluginId(db);
        const instance = await ensureWikiInstance(db, pluginId, companyId);
        if (!instance.enabled) return null;
        const query = input.query?.trim();
        if (!query) return null;
        return await this.retrieve(companyId, input);
      } catch {
        return null;
      }
    },

    async probe(companyId: string, input: CompanyKnowledgeProbeInput): Promise<CompanyKnowledgeProbeResult> {
      const requirements = await getWikiRootRequirements(db);
      const githubConfig = input.storageConfig.github;
      const repoValue = githubConfig?.repo?.trim() ?? "";
      const branch = githubConfig?.branch?.trim() || "main";
      const rootPath = githubConfig?.rootPath?.trim() || undefined;
      const integrationId = githubConfig?.integrationId?.trim() ?? "";

      if (!integrationId || !repoValue) {
        throw badRequest("GitHub probe requires integrationId and repo");
      }

      const integrationRows = await db
        .select()
        .from(companyIntegrations)
        .where(
          and(
            eq(companyIntegrations.companyId, companyId),
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.provider, "github"),
          ),
        )
        .limit(1);
      const integration = integrationRows[0] ?? null;
      if (!integration) {
        throw notFound("GitHub integration was not found for this company");
      }

      const githubReadiness = await getGitHubReadiness(db, companyId);
      const parsed = parseOwnerRepo(repoValue);
      if (!parsed) {
        return {
          ok: false,
          connected: githubReadiness.integrationConnected,
          repoAccessible: false,
          branch,
          commitSha: null,
          requiredDirectories: requirements.requiredDirectories,
          requiredFiles: requirements.requiredFiles,
          missingDirectories: requirements.requiredDirectories,
          missingFiles: requirements.requiredFiles,
          markdownDocCount: null,
          error: "Repository must be in owner/name format.",
        };
      }

      // Do NOT hard-block on the cached `config.repos` snapshot. That list is
      // often incomplete (pagination / "all repos" installs) and causes false
      // "not accessible" failures even when the App installation still has
      // access. Always probe GitHub with the installation token instead.
      // (Case-insensitive membership is still useful for readiness UI elsewhere.)

      if (!githubReadiness.integrationConnected) {
        return {
          ok: false,
          connected: false,
          repoAccessible: false,
          branch,
          commitSha: null,
          requiredDirectories: requirements.requiredDirectories,
          requiredFiles: requirements.requiredFiles,
          missingDirectories: requirements.requiredDirectories,
          missingFiles: requirements.requiredFiles,
          markdownDocCount: null,
          error: "Connect GitHub integration first.",
        };
      }

      const integrations = companyIntegrationService(db);
      const token = await integrations.resolveGitHubInstallationTokenForIntegration(companyId, integrationId);
      if (!token) {
        return {
          ok: false,
          connected: true,
          repoAccessible: false,
          branch,
          commitSha: null,
          requiredDirectories: requirements.requiredDirectories,
          requiredFiles: requirements.requiredFiles,
          missingDirectories: requirements.requiredDirectories,
          missingFiles: requirements.requiredFiles,
          markdownDocCount: null,
          checkedRootPath: rootPath ?? null,
          error: "Could not resolve GitHub credentials for the selected integration.",
        };
      }

      const config = (integration.config ?? {}) as { githubHost?: string; flow?: string };
      const apiBase = gitHubApiBase((config.githubHost?.trim() || "github.com").replace(/^https?:\/\//, ""));
      const repoResult = await githubJsonFetch<{ default_branch?: string }>(
        `${apiBase}/repos/${parsed.owner}/${parsed.repo}`,
        token,
      );
      if (!repoResult.ok) {
        return {
          ok: false,
          connected: true,
          repoAccessible: false,
          branch,
          commitSha: null,
          requiredDirectories: requirements.requiredDirectories,
          requiredFiles: requirements.requiredFiles,
          missingDirectories: requirements.requiredDirectories,
          missingFiles: requirements.requiredFiles,
          markdownDocCount: null,
          checkedRootPath: rootPath ?? null,
          error: await describeGitHubRepoAccessFailure({
            apiBase,
            token,
            repoValue,
            status: repoResult.status,
            flow: config.flow ?? null,
          }),
        };
      }

      const defaultBranch = repoResult.data.default_branch ?? "main";
      let resolvedBranch = branch || defaultBranch;
      let commitResult = await githubJsonFetch<{ sha?: string }>(
        `${apiBase}/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(resolvedBranch)}`,
        token,
      );
      if (!commitResult.ok && branch && branch !== defaultBranch) {
        resolvedBranch = defaultBranch;
        commitResult = await githubJsonFetch<{ sha?: string }>(
          `${apiBase}/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(resolvedBranch)}`,
          token,
        );
      }
      if (!commitResult.ok) {
        return {
          ok: false,
          connected: true,
          repoAccessible: true,
          branch: resolvedBranch,
          commitSha: null,
          requiredDirectories: requirements.requiredDirectories,
          requiredFiles: requirements.requiredFiles,
          missingDirectories: requirements.requiredDirectories,
          missingFiles: requirements.requiredFiles,
          markdownDocCount: null,
          checkedRootPath: rootPath ?? null,
          error: `Branch "${branch}" was not found. Repository default branch is "${defaultBranch}".`,
        };
      }
      const commitSha = commitResult.data.sha ?? null;

      let rootPathFound = true;
      if (rootPath) {
        const rootCheck = await githubPathCheck(
          apiBase,
          token,
          parsed.owner,
          parsed.repo,
          resolvedBranch,
          rootPath,
          true,
        );
        rootPathFound = rootCheck.exists;
        if (!rootPathFound) {
          return {
            ok: false,
            connected: true,
            repoAccessible: true,
            branch: resolvedBranch,
            commitSha,
            requiredDirectories: requirements.requiredDirectories,
            requiredFiles: requirements.requiredFiles,
            missingDirectories: requirements.requiredDirectories,
            missingFiles: requirements.requiredFiles,
            markdownDocCount: 0,
            checkedRootPath: rootPath,
            rootPathFound: false,
            error:
              rootCheck.status === 403
                ? `GitHub denied access to ${repoValue}/${rootPath}.`
                : `Root path "${rootPath}" was not found in ${repoValue} on branch ${resolvedBranch}.`,
          };
        }
      }

      const missingDirectories: string[] = [];
      for (const dir of requirements.requiredDirectories) {
        const checkedPath = joinRepoRelativePath(rootPath, dir);
        const check = await githubPathCheck(
          apiBase,
          token,
          parsed.owner,
          parsed.repo,
          resolvedBranch,
          checkedPath,
          true,
        );
        if (!check.exists) missingDirectories.push(dir);
      }

      const missingFiles: string[] = [];
      for (const file of requirements.requiredFiles) {
        const checkedPath = joinRepoRelativePath(rootPath, file);
        const check = await githubPathCheck(
          apiBase,
          token,
          parsed.owner,
          parsed.repo,
          resolvedBranch,
          checkedPath,
          false,
        );
        if (!check.exists) missingFiles.push(file);
      }

      const markdownDocCount = await countGitHubMarkdownDocs(
        apiBase,
        token,
        parsed.owner,
        parsed.repo,
        resolvedBranch,
        rootPath,
      );

      const ok =
        missingDirectories.length === 0 &&
        missingFiles.length === 0 &&
        markdownDocCount > 0;

      const pathPrefix = rootPath ? `${rootPath}/` : "";
      let error: string | undefined;
      if (!ok) {
        if (missingDirectories.length > 0 || missingFiles.length > 0) {
          const missingParts = [
            ...missingDirectories.map((dir) => `${pathPrefix}${dir}/`),
            ...missingFiles.map((file) => `${pathPrefix}${file}`),
          ];
          error = `Connected to ${repoValue}@${resolvedBranch} via GitHub integration, but expected paths are missing: ${missingParts.join(", ")}.`;
        } else {
          error = `Connected to ${repoValue}@${resolvedBranch}, but no markdown files were found under ${pathPrefix}wiki/ or ${pathPrefix}raw/.`;
        }
      }

      return {
        ok,
        connected: true,
        repoAccessible: true,
        branch: resolvedBranch,
        commitSha,
        requiredDirectories: requirements.requiredDirectories,
        requiredFiles: requirements.requiredFiles,
        missingDirectories,
        missingFiles,
        markdownDocCount,
        checkedRootPath: rootPath ?? null,
        rootPathFound,
        error,
      };
    },
  };
}
