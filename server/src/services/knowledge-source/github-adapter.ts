import type { Db } from "@paperclipai/db";
import { companyIntegrations } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { CompanyKnowledgeStorageConfig } from "@paperclipai/shared";
import { badRequest, notFound } from "../../errors.js";
import { companyIntegrationService } from "../company-integrations.js";
import { ghFetch, gitHubApiBase } from "../github-fetch.js";
import type {
  GitHubKnowledgeSourceConfig,
  KnowledgeDocumentRef,
  KnowledgeSourceAdapter,
} from "./types.js";

const DEFAULT_MAX_DOCUMENTS = 500;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

function parseOwnerRepo(repo: string): { owner: string; repo: string } | null {
  const parts = repo.trim().split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return { owner: parts[0]!, repo: parts[1]! };
}

function normalizeRootPrefix(rootPath: string | undefined): string {
  const trimmed = (rootPath ?? "").replace(/^\/+|\/+$/g, "");
  return trimmed ? `${trimmed}/` : "";
}

function toWikiRelativePath(fullRepoPath: string, rootPrefix: string): string | null {
  if (!fullRepoPath.endsWith(".md")) return null;
  if (rootPrefix) {
    if (!fullRepoPath.startsWith(rootPrefix)) return null;
    const relative = fullRepoPath.slice(rootPrefix.length);
    if (!relative.startsWith("wiki/") && !relative.startsWith("raw/")) return null;
    return relative;
  }
  if (!fullRepoPath.startsWith("wiki/") && !fullRepoPath.startsWith("raw/")) return null;
  return fullRepoPath;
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

export function createGitHubKnowledgeSourceAdapter(
  config: GitHubKnowledgeSourceConfig,
): KnowledgeSourceAdapter & { resolvedBranch: string } {
  const rootPrefix = normalizeRootPrefix(config.rootPath);
  const maxDocuments = config.maxDocuments ?? DEFAULT_MAX_DOCUMENTS;
  const maxFileBytes = config.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let resolvedBranch = config.branch.trim() || "main";
  let commitSha: string | null = null;

  async function resolveCommit(): Promise<string> {
    if (commitSha) return commitSha;

    const repoResult = await githubJsonFetch<{ default_branch?: string }>(
      `${config.apiBase}/repos/${config.owner}/${config.repo}`,
      config.token,
    );
    if (!repoResult.ok) {
      throw badRequest(
        repoResult.status === 404
          ? `Repository ${config.owner}/${config.repo} was not found or is not accessible.`
          : `GitHub returned ${repoResult.status} while resolving repository.`,
      );
    }

    const defaultBranch = repoResult.data.default_branch ?? "main";
    let branch = config.branch.trim() || defaultBranch;
    let commitResult = await githubJsonFetch<{ sha?: string }>(
      `${config.apiBase}/repos/${config.owner}/${config.repo}/commits/${encodeURIComponent(branch)}`,
      config.token,
    );
    if (!commitResult.ok && branch !== defaultBranch) {
      branch = defaultBranch;
      commitResult = await githubJsonFetch<{ sha?: string }>(
        `${config.apiBase}/repos/${config.owner}/${config.repo}/commits/${encodeURIComponent(branch)}`,
        config.token,
      );
    }
    if (!commitResult.ok || !commitResult.data.sha) {
      throw badRequest(
        `Branch "${config.branch}" was not found on ${config.owner}/${config.repo}. Default branch is "${defaultBranch}".`,
      );
    }

    resolvedBranch = branch;
    commitSha = commitResult.data.sha;
    return commitSha;
  }

  function repoAbsolutePath(relativeWikiPath: string): string {
    const rel = relativeWikiPath.replace(/^\/+/, "");
    return rootPrefix ? `${rootPrefix}${rel}` : rel;
  }

  return {
    resolvedBranch,
    async getFingerprint(): Promise<string> {
      return resolveCommit();
    },
    async listDocuments(): Promise<KnowledgeDocumentRef[]> {
      const sha = await resolveCommit();
      const commit = await githubJsonFetch<{ commit?: { tree?: { sha?: string } } }>(
        `${config.apiBase}/repos/${config.owner}/${config.repo}/commits/${sha}`,
        config.token,
      );
      const treeSha = commit.ok ? commit.data.commit?.tree?.sha : null;
      if (!treeSha) {
        throw badRequest("Could not resolve git tree for knowledge sync.");
      }

      const treeResult = await githubJsonFetch<{
        tree?: Array<{ path?: string; type?: string }>;
      }>(
        `${config.apiBase}/repos/${config.owner}/${config.repo}/git/trees/${treeSha}?recursive=1`,
        config.token,
      );
      if (!treeResult.ok || !Array.isArray(treeResult.data.tree)) {
        throw badRequest("Could not list repository tree for knowledge sync.");
      }

      const docs: KnowledgeDocumentRef[] = [];
      for (const entry of treeResult.data.tree) {
        if (entry.type !== "blob" || typeof entry.path !== "string") continue;
        const relative = toWikiRelativePath(entry.path, rootPrefix);
        if (!relative) continue;
        docs.push({ path: relative });
        if (docs.length >= maxDocuments) break;
      }

      docs.sort((a, b) => a.path.localeCompare(b.path));
      return docs;
    },
    async readDocument(path: string): Promise<string> {
      const sha = await resolveCommit();
      const encodedPath = repoAbsolutePath(path)
        .split("/")
        .filter((segment) => segment.length > 0)
        .map((segment) => encodeURIComponent(segment))
        .join("/");

      const response = await ghFetch(
        `${config.apiBase}/repos/${config.owner}/${config.repo}/contents/${encodedPath}?ref=${encodeURIComponent(sha)}`,
        {
          headers: {
            Authorization: `Bearer ${config.token}`,
            Accept: "application/vnd.github.raw",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        },
      );
      if (!response.ok) {
        throw badRequest(`Could not read ${path} from GitHub (${response.status}).`);
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxFileBytes) {
        throw badRequest(`Skipped ${path}: file exceeds ${maxFileBytes} byte limit.`);
      }
      return text;
    },
  };
}

export async function buildGitHubKnowledgeSourceAdapter(
  db: Db,
  companyId: string,
  storageConfig: CompanyKnowledgeStorageConfig,
  options: { maxDocuments?: number } = {},
): Promise<KnowledgeSourceAdapter & { resolvedBranch: string }> {
  const github = storageConfig.github;
  const repoValue = github?.repo?.trim() ?? "";
  const integrationId = github?.integrationId?.trim() ?? "";
  if (!integrationId || !repoValue) {
    throw badRequest("GitHub knowledge sync requires integrationId and repo in storage config.");
  }

  const parsed = parseOwnerRepo(repoValue);
  if (!parsed) {
    throw badRequest("Repository must be in owner/name format.");
  }

  const integrations = companyIntegrationService(db);
  const token = await integrations.resolveGitHubInstallationTokenForIntegration(companyId, integrationId);
  if (!token) {
    throw badRequest("Could not resolve GitHub credentials for the selected integration.");
  }

  const row = await db
    .select()
    .from(companyIntegrations)
    .where(
      and(
        eq(companyIntegrations.companyId, companyId),
        eq(companyIntegrations.id, integrationId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (!row) {
    throw notFound("GitHub integration was not found for this company.");
  }

  const integrationConfig = (row.config ?? {}) as { githubHost?: string };
  const apiBase = gitHubApiBase(
    (integrationConfig.githubHost?.trim() || "github.com").replace(/^https?:\/\//, ""),
  );

  return createGitHubKnowledgeSourceAdapter({
    apiBase,
    token,
    owner: parsed.owner,
    repo: parsed.repo,
    branch: github?.branch?.trim() || "main",
    rootPath: github?.rootPath?.trim() || undefined,
    maxDocuments: options.maxDocuments,
  });
}
