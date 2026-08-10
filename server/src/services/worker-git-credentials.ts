/**
 * Worker repository push capability (worker-environment lane, founder GO 2026-08-10).
 *
 * The managed checkout deliberately persists no credential — the clone
 * authenticates through ephemeral env and leaves a clean origin. Correct for
 * custody, but it means the worker's own push to the remote has never had a
 * credential (VAN-241's 403 chain). This service closes that gap under the
 * founder's spec:
 *
 *   - a FRESH short-lived GitHub App installation token per run;
 *   - narrowed to exactly the repositories delivered to this run AND to
 *     {contents: write, metadata: read} — never the installation's full set;
 *   - delivered as env-only git config (the same extraheader mechanism the
 *     clone path uses): process-scoped, never written to .git/config or any
 *     file, dies with the run;
 *   - NO PAT fallback: a PAT-flow integration yields nothing here;
 *   - fail closed: any missing precondition returns null and the run
 *     proceeds exactly as today (read-only workspace).
 */
import { and, desc, eq } from "drizzle-orm";
import { companyIntegrations, type Db } from "@paperclipai/db";
import {
  createGitHubInstallationAccessToken,
  parseGitHubAppSecretMaterial,
} from "./github-app-auth.js";
import { buildGitHubCloneConfigEnv } from "./github-managed-checkout.js";
import { secretService } from "./secrets.js";
import { logger } from "../middleware/logger.js";

export type WorkerGitPushEnv = {
  /** Env delta to merge into the adapter child env (git config entries). */
  env: Record<string, string>;
  /** Keys whose values carry the credential — callers MUST redact these
   * from any logged env (heartbeat adds them to the run's secretKeys). */
  secretEnvKeys: string[];
  /** Raw credential VALUES (token + basic-auth form) — callers MUST scrub
   * these from run logs: a child echoing its env (GIT_TRACE, `env`,
   * `git config --list`) would otherwise persist them verbatim
   * (review #274 should-fix). */
  scrubValues: string[];
  /** Repository names the minted token is narrowed to. */
  repositories: string[];
};

/**
 * Adapter families PROVEN to keep the composed env inside the local child
 * process (spawned via runChildProcess, no env re-export). Review #274
 * BLOCK, run-proven counterexamples pinned in the test: cursor_cloud
 * uploads the entire adapter env to a third-party API, and acpx_local
 * writes it to a wrapper .env file that outlives the run. "Local execution
 * target" is NOT the same predicate as "env stays in this process" — only
 * allowlisted adapters may receive the push credential.
 */
export const GIT_PUSH_ENV_ADAPTER_ALLOWLIST: ReadonlySet<string> = new Set([
  "claude_local",
  "codex_local",
]);

const GITHUB_HTTPS_REPO_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

function parseGitHubRepo(url: string): { owner: string; repo: string } | null {
  const match = GITHUB_HTTPS_REPO_RE.exec(url.trim());
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]! };
}

export type WorkerGitPushEnvDeps = {
  /** Test seam; production resolves through secretService custody. */
  resolveSecretMaterial?: (companyId: string, secretId: string) => Promise<string>;
  /** Test seam; production mints a real installation token. */
  mint?: typeof createGitHubInstallationAccessToken;
};

export async function buildWorkerGitPushEnv(
  db: Db,
  input: {
    companyId: string;
    repoUrls: readonly (string | null | undefined)[];
    /** Existing adapter env (read for GIT_CONFIG_COUNT continuity only). */
    baseEnv: Record<string, unknown>;
  },
  deps: WorkerGitPushEnvDeps = {},
): Promise<WorkerGitPushEnv | null> {
  const repos = new Map<string, { owner: string; repo: string }>();
  for (const url of input.repoUrls) {
    if (!url) continue;
    const parsed = parseGitHubRepo(url);
    if (parsed) repos.set(`${parsed.owner}/${parsed.repo}`, parsed);
  }
  if (repos.size === 0) return null;

  const row = await db
    .select()
    .from(companyIntegrations)
    .where(
      and(
        eq(companyIntegrations.companyId, input.companyId),
        eq(companyIntegrations.provider, "github"),
        eq(companyIntegrations.status, "connected"),
      ),
    )
    .orderBy(desc(companyIntegrations.updatedAt))
    .then((rows) => rows[0] ?? null);
  if (!row?.secretId) return null;

  const config = (row.config ?? {}) as {
    flow?: string;
    contentsPermission?: string;
    githubHost?: string;
    orgLogin?: string;
    accountLogin?: string;
  };
  // Policy gate: the platform projection must say write. This mirrors the
  // credential-issue gate; GitHub additionally caps the mint at whatever the
  // installation actually grants, so this can narrow but never widen.
  if (config.contentsPermission !== "write") return null;
  // Founder rule: no PAT fallback, ever. Only App installation tokens are
  // short-lived and repo-narrowable.
  if (config.flow === "pat" || !row.externalRef) return null;
  // Only repos owned by the installation's account can be narrowed to.
  const account = (config.orgLogin ?? config.accountLogin)?.trim().toLowerCase();
  const owned = [...repos.values()].filter(
    (entry) => !account || entry.owner.toLowerCase() === account,
  );
  if (owned.length === 0) return null;

  const resolveMaterial =
    deps.resolveSecretMaterial ??
    ((companyId: string, secretId: string) =>
      secretService(db).resolveSecretValue(companyId, secretId, "latest"));
  let materialRaw: string;
  try {
    materialRaw = await resolveMaterial(input.companyId, row.secretId);
  } catch (error) {
    logger.warn(
      { companyId: input.companyId, integrationId: row.id, err: error },
      "worker repository push env: secret material unavailable",
    );
    return null;
  }
  const material = parseGitHubAppSecretMaterial(materialRaw);
  if (!material) return null;

  const mint = deps.mint ?? createGitHubInstallationAccessToken;
  const issued = await mint(material, row.externalRef, {
    githubHost: config.githubHost ?? "github.com",
    permissions: { contents: "write", metadata: "read" },
    repositories: owned.map((entry) => entry.repo),
  });
  if (!issued?.token) return null;

  // Same env mechanism as the clone path: extraheader via GIT_CONFIG_* env,
  // never a file. Seed only GIT_CONFIG_COUNT so numbering continues past any
  // entries the adapter env already carries.
  const existingCount = input.baseEnv.GIT_CONFIG_COUNT;
  const seed: Record<string, string | undefined> =
    typeof existingCount === "string" && existingCount.trim()
      ? { GIT_CONFIG_COUNT: existingCount }
      : {};
  const built = buildGitHubCloneConfigEnv(
    seed,
    `https://github.com/${owned[0]!.owner}/${owned[0]!.repo}`,
    issued.token,
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(built.env)) {
    if (typeof value === "string") env[key] = value;
  }
  const secretEnvKeys = Object.keys(env).filter((key) =>
    /^GIT_CONFIG_VALUE_\d+$/.test(key),
  );
  return {
    env,
    secretEnvKeys,
    // The clone-path builder already enumerates the credential-bearing
    // values (raw token + the derived basic form); reuse them verbatim.
    scrubValues: built.secrets.filter((value) => typeof value === "string" && value.length > 0),
    repositories: owned.map((entry) => `${entry.owner}/${entry.repo}`),
  };
}
