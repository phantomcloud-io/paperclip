import { randomBytes } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentIntegrationGrants,
  agents,
  companies,
  companyIntegrations,
  companySecrets,
  heartbeatRuns,
} from "@paperclipai/db";
import type {
  AgentIntegrationGrant,
  CompanyIntegration,
  CreateCompanyIntegration,
  CredentialRef,
  CredentialRefAccessLevel,
  CredentialRefPurpose,
  GitHubInstallComplete,
  GitHubInstallCompleteResult,
  GitHubIntegrationConfig,
  GitHubManifestCallback,
  GitHubManifestCallbackResult,
  GitHubManifestStart,
  GitHubManifestStartResult,
  GitHubManualConfigure,
  GitHubManualConfigureResult,
  GoogleDriveIntegrationConfig,
  GoogleDriveOAuthCallback,
  GoogleDriveOAuthCallbackResult,
  GoogleDriveOAuthStart,
  GoogleDriveOAuthStartResult,
  IssueIntegrationCredentialToken,
  IssuedCredentialToken,
  SetAgentIntegrationGrants,
  UpdateCompanyIntegration,
} from "@paperclipai/shared";
import { GOOGLE_DRIVE_OAUTH_SCOPE_STRING, toCredentialRef } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import {
  buildGoogleDriveAuthorizationUrl,
  googleDriveOAuthRedirectUri,
  resolveGoogleDriveOAuthClientConfig,
} from "../auth/google-drive-oauth.js";
import {
  exchangeGoogleDriveAuthorizationCode,
  fetchGoogleUserInfo,
  googleOAuthSecretMaterialJson,
  parseGoogleOAuthSecretMaterial,
  parseGoogleOAuthSecretMaterialWithRefresh,
  refreshGoogleDriveAccessToken,
} from "./google-drive-auth.js";
import type { GoogleDriveOAuthClientConfig } from "../auth/google-drive-oauth.js";
import {
  createGitHubInstallationAccessToken,
  parseGitHubAppSecretMaterial,
  verifyGitHubWebhookSignature,
  type GitHubAppSecretMaterial,
} from "./github-app-auth.js";
import { gitHubApiBase, ghFetch } from "./github-fetch.js";
import { secretService } from "./secrets.js";

const OWNER_ADMIN_ROLES = new Set(["owner", "admin"]);
const GITHUB_PROVIDER = "github";
const GOOGLE_PROVIDER = "google";
const DEFAULT_GITHUB_HOST = "github.com";
const GITHUB_TOKEN_PURPOSES = new Set<CredentialRefPurpose>(["git", "api"]);
const GOOGLE_TOKEN_PURPOSES = new Set<CredentialRefPurpose>(["drive_read", "drive_write"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "scheduled_retry"]);
/** Runs finished within this window still count as recently active for token issue. */
const RECENTLY_ACTIVE_RUN_MS = 15 * 60 * 1000;

type GitHubManifestConversion = {
  id: number | string;
  slug?: string;
  client_id?: string;
  client_secret?: string;
  webhook_secret?: string;
  pem?: string;
  name?: string;
  html_url?: string;
};

export type CompanyIntegrationServiceOptions = {
  /** Override public base URL (tests / explicit host). */
  publicBaseUrl?: string;
  /** Inject fetch for GitHub API calls (tests). */
  fetchFn?: typeof fetch;
};

export type CompanyIntegrationActor = {
  actorType: "user" | "agent" | "system";
  actorId: string;
  userId: string | null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
  isInstanceAdmin?: boolean;
};

/** Run-scoped agent caller for Path B token-issue (PaperclipCredentialProvider). */
export type CredentialTokenIssueActor = {
  agentId: string;
  companyId: string;
  runId: string | null;
};

export type GitHubWebhookHandleInput = {
  hubSignatureHeader: string | null;
  githubEvent: string | null;
  deliveryId?: string | null;
  rawBody: Buffer;
};

export type GitHubWebhookHandleResult = {
  ok: true;
  event: string;
  integrationId: string;
  companyId: string;
  action?: string;
  deliveryId?: string | null;
};

function isRunActiveOrRecent(run: {
  status: string;
  finishedAt: Date | null;
  updatedAt: Date;
}): boolean {
  if (ACTIVE_RUN_STATUSES.has(run.status)) return true;
  const end = run.finishedAt ?? run.updatedAt;
  return Date.now() - end.getTime() <= RECENTLY_ACTIVE_RUN_MS;
}

function isOwnerOrAdmin(actor: CompanyIntegrationActor): boolean {
  if (actor.isLocalImplicit || actor.isInstanceAdmin) return true;
  return actor.membershipRole != null && OWNER_ADMIN_ROLES.has(actor.membershipRole);
}

function assertCanManage(actor: CompanyIntegrationActor) {
  if (!isOwnerOrAdmin(actor)) {
    throw forbidden("Only Owner/Admin can manage company integrations");
  }
}

function toPublicIntegration(
  row: typeof companyIntegrations.$inferSelect,
): CompanyIntegration {
  const credentialRefs = credentialRefsForIntegration(row);
  return {
    id: row.id,
    companyId: row.companyId,
    provider: row.provider,
    status: row.status,
    externalRef: row.externalRef,
    secretId: row.secretId,
    config: (row.config ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    credentialRef: credentialRefs[0] ?? toCredentialRef({
      id: row.id,
      provider: row.provider,
      externalRef: row.externalRef,
    }),
  };
}

function toPublicGrant(
  row: typeof agentIntegrationGrants.$inferSelect,
): AgentIntegrationGrant {
  return {
    id: row.id,
    agentId: row.agentId,
    companyIntegrationId: row.companyIntegrationId,
    allowed: row.allowed,
    createdAt: row.createdAt,
  };
}

function asGitHubConfig(row: typeof companyIntegrations.$inferSelect): GitHubIntegrationConfig {
  return (row.config ?? {}) as GitHubIntegrationConfig;
}

function asGoogleConfig(row: typeof companyIntegrations.$inferSelect): GoogleDriveIntegrationConfig {
  return (row.config ?? {}) as GoogleDriveIntegrationConfig;
}

function normalizeDriveAccess(
  value: GoogleDriveIntegrationConfig["driveAccess"] | undefined,
): NonNullable<GoogleDriveIntegrationConfig["driveAccess"]> {
  return value === "write" ? "write" : "read";
}

function credentialRefsForIntegration(row: typeof companyIntegrations.$inferSelect): CredentialRef[] {
  if (row.provider === GOOGLE_PROVIDER) {
    const refs: CredentialRef[] = [
      toCredentialRef({
        id: row.id,
        provider: row.provider,
        externalRef: row.externalRef,
        purpose: "drive_read",
        requestedAccess: "read",
      }),
    ];
    if (normalizeDriveAccess(asGoogleConfig(row).driveAccess) === "write") {
      refs.push(
        toCredentialRef({
          id: row.id,
          provider: row.provider,
          externalRef: row.externalRef,
          purpose: "drive_write",
          requestedAccess: "write",
        }),
      );
    }
    return refs;
  }

  return [
    toCredentialRef({
      id: row.id,
      provider: row.provider,
      externalRef: row.externalRef,
    }),
  ];
}

function integrationConfigToJson(
  config: GitHubIntegrationConfig | GoogleDriveIntegrationConfig,
): Record<string, unknown> {
  return config as Record<string, unknown>;
}

function normalizeHost(input: string | undefined): string {
  const raw = (input ?? DEFAULT_GITHUB_HOST).trim();
  if (!raw) return DEFAULT_GITHUB_HOST;
  try {
    if (raw.includes("://")) return new URL(raw).hostname;
  } catch {
    // fall through
  }
  return raw.replace(/\/+$/, "").toLowerCase();
}

/**
 * Base URL GitHub redirects the browser to after manifest / install.
 * - Hosted: prefer PAPERCLIP_PUBLIC_URL (https://paperclip.phantomagent.io)
 * - Local: request origin (http://localhost:3100) — GitHub allows localhost callbacks
 * Normalize 127.0.0.1 → localhost; GitHub manifest validation is pickier about 127.0.0.1.
 */
function resolvePublicBaseUrl(options: CompanyIntegrationServiceOptions, override?: string): string {
  const candidate =
    override?.trim() ||
    options.publicBaseUrl?.trim() ||
    process.env.PAPERCLIP_PUBLIC_URL?.trim() ||
    "";
  if (!candidate) {
    throw unprocessable(
      "Public base URL is required for GitHub App callbacks (set PAPERCLIP_PUBLIC_URL or pass publicBaseUrl)",
    );
  }
  try {
    const url = new URL(candidate);
    if (url.hostname === "127.0.0.1") {
      url.hostname = "localhost";
    }
    return url.origin;
  } catch {
    throw unprocessable("Invalid public base URL for GitHub App callbacks");
  }
}

/** GitHub App title: `Paperclip (PhantomAgent)` from company name "Phantom" / "Phantom Agent". */
export function githubAppManifestName(companyName: string): string {
  const compact = companyName.trim().replace(/\s+/g, "");
  const label = compact.length === 0 ? "Agent" : /agent$/i.test(compact) ? compact : `${compact}Agent`;
  return `Paperclip (${label})`.slice(0, 34);
}

function isLoopbackPublicBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Webhook URL for the GitHub App manifest.
 * GitHub requires a publicly reachable hook URL (rejects localhost).
 * - Hosted: use public base URL
 * - Local: omit webhook unless PAPERCLIP_GITHUB_WEBHOOK_URL is a public tunnel
 *   (e.g. ngrok / cloudflared / smee.io forwarding to :3100)
 */
function resolveGithubWebhookUrl(publicBaseUrl: string): string | null {
  const override = process.env.PAPERCLIP_GITHUB_WEBHOOK_URL?.trim();
  if (override) {
    try {
      const origin = new URL(override).origin;
      if (isLoopbackPublicBaseUrl(origin)) return null;
      return `${origin.replace(/\/$/, "")}/api/integrations/github/webhook`;
    } catch {
      return null;
    }
  }
  if (isLoopbackPublicBaseUrl(publicBaseUrl)) return null;
  return `${publicBaseUrl.replace(/\/$/, "")}/api/integrations/github/webhook`;
}

function normalizeContentsPermission(
  value: GitHubIntegrationConfig["contentsPermission"] | undefined,
): NonNullable<GitHubIntegrationConfig["contentsPermission"]> {
  return value === "write" ? "write" : "read";
}

function buildManifest(input: {
  companyId: string;
  publicBaseUrl: string;
  companyName: string;
  contentsPermission?: GitHubIntegrationConfig["contentsPermission"];
}): Record<string, unknown> {
  const base = input.publicBaseUrl.replace(/\/$/, "");
  // GitHub rejects manifest redirect_url / setup_url when they include query
  // strings ("redirect_url must be a valid URL"). Pass state on the form action
  // URL instead (same pattern as Phantom DialogTabConnection). GitHub appends
  // ?code=…&state=… (manifest) or ?installation_id=… (setup) on redirect.
  const callbackUrl =
    `${base}/api/companies/${input.companyId}/integrations/github/manifest/callback`;
  const setupUrl =
    `${base}/api/companies/${input.companyId}/integrations/github/setup`;
  const contentsPermission = normalizeContentsPermission(input.contentsPermission);

  const manifest: Record<string, unknown> = {
    // "Phantom" → "Paperclip (PhantomAgent)"; names already ending in Agent are unchanged.
    name: githubAppManifestName(input.companyName),
    url: base,
    redirect_url: callbackUrl,
    setup_url: setupUrl,
    callback_urls: [callbackUrl],
    description:
      "Paperclip company integration powered by Phantom Agent for repository access",
    public: false,
    default_permissions: {
      contents: contentsPermission,
      metadata: "read",
      pull_requests: "write",
      issues: "write",
    },
    default_events: [
      "issues",
      "issue_comment",
      "pull_request",
      "pull_request_review",
      "push",
    ],
  };

  // hook_attributes is optional. Omit on localhost — GitHub rejects non-public hook URLs.
  const webhookUrl = resolveGithubWebhookUrl(base);
  if (webhookUrl) {
    manifest.hook_attributes = {
      url: webhookUrl,
      active: true,
    };
  }

  return manifest;
}

function manifestPostUrl(githubHost: string, orgLogin?: string): string {
  const host = normalizeHost(githubHost);
  if (orgLogin?.trim()) {
    return `https://${host}/organizations/${encodeURIComponent(orgLogin.trim())}/settings/apps/new`;
  }
  return `https://${host}/settings/apps/new`;
}

function installUrl(githubHost: string, appSlug: string, state?: string): string {
  const host = normalizeHost(githubHost);
  const base = `https://${host}/apps/${encodeURIComponent(appSlug)}/installations/new`;
  if (!state?.trim()) return base;
  return `${base}?state=${encodeURIComponent(state.trim())}`;
}

function secretMaterialJson(material: GitHubAppSecretMaterial): string {
  return JSON.stringify(material);
}

function assertNoSecretLeak(value: unknown) {
  const serialized = JSON.stringify(value);
  if (
    /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|client_secret|clientSecret|webhook_secret|privateKey|refresh_token|refreshToken/i.test(
      serialized,
    )
  ) {
    // Defensive: public responses must never include install material.
    throw new Error("Refusing to return secret material in integration response");
  }
}

export function companyIntegrationService(
  db: Db,
  options: CompanyIntegrationServiceOptions = {},
) {
  const secrets = secretService(db);
  const fetchFn = options.fetchFn ?? ghFetch;

  async function getIntegrationOrThrow(companyId: string, integrationId: string) {
    const row = await db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.id, integrationId),
          eq(companyIntegrations.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Integration not found");
    return row;
  }

  async function assertSecretInCompany(companyId: string, secretId: string) {
    const secret = await db
      .select({
        id: companySecrets.id,
        status: companySecrets.status,
      })
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.id, secretId),
          eq(companySecrets.companyId, companyId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!secret || secret.status === "deleted") {
      throw unprocessable("secretId must reference an active company secret in this company");
    }
  }

  async function assertAgentsInCompany(companyId: string, agentIds: string[]) {
    const uniqueIds = [...new Set(agentIds)];
    if (uniqueIds.length === 0) return;
    const rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    const known = new Set(rows.map((row) => row.id));
    const missing = uniqueIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw unprocessable("All agents must belong to this company");
    }
  }

  async function getCompanyName(companyId: string): Promise<string> {
    const company = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
    if (!company) throw notFound("Company not found");
    return company.name;
  }

  async function findLatestGithubIntegration(companyId: string) {
    return db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.companyId, companyId),
          eq(companyIntegrations.provider, GITHUB_PROVIDER),
        ),
      )
      .orderBy(desc(companyIntegrations.createdAt))
      .then((rows) => rows[0] ?? null);
  }

  /** Resolve pending GitHub integration from manifest/setup `state` (no query params on redirect_url). */
  async function findGithubIntegrationByManifestState(companyId: string, state: string) {
    const rows = await db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.companyId, companyId),
          eq(companyIntegrations.provider, GITHUB_PROVIDER),
        ),
      )
      .orderBy(desc(companyIntegrations.createdAt));
    return (
      rows.find((row) => {
        const config = asGitHubConfig(row);
        return config.manifestState === state;
      }) ?? null
    );
  }

  async function findLatestGoogleIntegration(companyId: string) {
    return db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.companyId, companyId),
          eq(companyIntegrations.provider, GOOGLE_PROVIDER),
        ),
      )
      .orderBy(desc(companyIntegrations.createdAt))
      .then((rows) => rows[0] ?? null);
  }

  async function findGoogleIntegrationByOAuthState(companyId: string, state: string) {
    const rows = await db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.companyId, companyId),
          eq(companyIntegrations.provider, GOOGLE_PROVIDER),
        ),
      )
      .orderBy(desc(companyIntegrations.createdAt));
    return (
      rows.find((row) => {
        const config = asGoogleConfig(row);
        return config.oauthState === state;
      }) ?? null
    );
  }

  async function storeGoogleOAuthMaterial(
    companyId: string,
    integrationId: string,
    material: import("./google-drive-auth.js").GoogleOAuthSecretMaterial,
    actor: CompanyIntegrationActor,
    existingSecretId: string | null,
  ): Promise<string> {
    const value = googleOAuthSecretMaterialJson(material);
    const actorRef = { userId: actor.userId, agentId: null as string | null };

    if (existingSecretId) {
      await secrets.rotate(existingSecretId, { value }, actorRef);
      return existingSecretId;
    }

    const created = await secrets.create(
      companyId,
      {
        name: `google-drive-${integrationId}`,
        key: `google_drive_${integrationId.replace(/-/g, "").slice(0, 24)}`,
        provider: "local_encrypted",
        value,
        description: "Google Drive OAuth credentials for company integration (managed)",
        managedMode: "paperclip_managed",
      },
      actorRef,
    );
    return created.id;
  }

  function resolveGoogleOAuthClientForStart(
    input: GoogleDriveOAuthStart,
  ): GoogleDriveOAuthClientConfig {
    const clientId = input.clientId?.trim();
    const clientSecret = input.clientSecret?.trim();
    if (clientId && clientSecret) {
      return { clientId, clientSecret };
    }
    const platform = resolveGoogleDriveOAuthClientConfig();
    if (platform) return platform;
    throw unprocessable(
      "Enter your Google OAuth client ID and client secret, then connect Google Drive.",
    );
  }

  async function loadGoogleOAuthClientFromIntegration(
    companyId: string,
    row: typeof companyIntegrations.$inferSelect,
  ): Promise<GoogleDriveOAuthClientConfig> {
    if (!row.secretId) {
      throw unprocessable("Google Drive OAuth credentials are missing for this integration");
    }
    let materialRaw: string;
    try {
      materialRaw = await secrets.resolveSecretValue(companyId, row.secretId, "latest");
    } catch {
      throw unprocessable("Integration secret material is unavailable");
    }
    const material = parseGoogleOAuthSecretMaterial(materialRaw);
    if (!material) {
      throw unprocessable("Integration secret material is invalid");
    }
    return {
      clientId: material.clientId,
      clientSecret: material.clientSecret,
    };
  }

  async function storeGithubAppSecret(
    companyId: string,
    integrationId: string,
    material: GitHubAppSecretMaterial,
    actor: CompanyIntegrationActor,
    existingSecretId: string | null,
  ): Promise<string> {
    const value = secretMaterialJson(material);
    const actorRef = { userId: actor.userId, agentId: null as string | null };

    if (existingSecretId) {
      await secrets.rotate(existingSecretId, { value }, actorRef);
      return existingSecretId;
    }

    const created = await secrets.create(
      companyId,
      {
        name: `github-app-${integrationId}`,
        key: `github_app_${integrationId.replace(/-/g, "").slice(0, 24)}`,
        provider: "local_encrypted",
        value,
        description: "GitHub App install material for company integration (managed)",
        managedMode: "paperclip_managed",
      },
      actorRef,
    );
    return created.id;
  }

  async function loadGitHubAppMaterialForIntegration(
    row: typeof companyIntegrations.$inferSelect,
  ): Promise<GitHubAppSecretMaterial> {
    if (!row.secretId) {
      throw unprocessable("Integration secret material is unavailable");
    }
    let materialRaw: string;
    try {
      materialRaw = await secrets.resolveSecretValue(row.companyId, row.secretId, "latest");
    } catch {
      throw unprocessable("Integration secret material is unavailable");
    }
    const material = parseGitHubAppSecretMaterial(materialRaw);
    if (!material) {
      throw unprocessable("Integration secret material is invalid");
    }
    return material;
  }

  function extractGitHubWebhookAppId(payload: Record<string, unknown>): string | null {
    const installation = payload.installation;
    if (installation && typeof installation === "object" && !Array.isArray(installation)) {
      const appId = (installation as { app_id?: unknown }).app_id;
      if (typeof appId === "number" || typeof appId === "string") {
        const normalized = String(appId).trim();
        if (normalized) return normalized;
      }
    }
    return null;
  }

  function extractGitHubWebhookInstallationId(payload: Record<string, unknown>): string | null {
    const installation = payload.installation;
    if (installation && typeof installation === "object" && !Array.isArray(installation)) {
      const installationId = (installation as { id?: unknown }).id;
      if (typeof installationId === "number" || typeof installationId === "string") {
        const normalized = String(installationId).trim();
        if (normalized) return normalized;
      }
    }
    return null;
  }

  async function listConnectedGitHubIntegrations() {
    return db
      .select()
      .from(companyIntegrations)
      .where(
        and(
          eq(companyIntegrations.provider, GITHUB_PROVIDER),
          eq(companyIntegrations.status, "connected"),
        ),
      )
      .orderBy(desc(companyIntegrations.updatedAt));
  }

  async function resolveGitHubIntegrationForWebhook(
    payload: Record<string, unknown>,
    rawBody: Buffer,
    hubSignatureHeader: string,
  ): Promise<typeof companyIntegrations.$inferSelect> {
    const appId = extractGitHubWebhookAppId(payload);
    const installationId = extractGitHubWebhookInstallationId(payload);
    const rows = await listConnectedGitHubIntegrations();

    if (appId) {
      const candidates = rows.filter((row) => asGitHubConfig(row).appId === appId);
      const preferred =
        installationId != null
          ? candidates.find((row) => row.externalRef === installationId) ?? null
          : null;
      const ordered = preferred ? [preferred, ...candidates.filter((row) => row.id !== preferred.id)] : candidates;
      for (const row of ordered) {
        const material = await loadGitHubAppMaterialForIntegration(row);
        if (!material.webhookSecret) continue;
        if (verifyGitHubWebhookSignature(material.webhookSecret, rawBody, hubSignatureHeader)) {
          return row;
        }
      }
      throw unauthorized();
    }

    for (const row of rows) {
      const material = await loadGitHubAppMaterialForIntegration(row);
      if (!material.webhookSecret) continue;
      if (verifyGitHubWebhookSignature(material.webhookSecret, rawBody, hubSignatureHeader)) {
        return row;
      }
    }
    throw unauthorized();
  }

  async function convertManifestCode(
    code: string,
    githubHost: string,
  ): Promise<GitHubManifestConversion> {
    const apiBase = gitHubApiBase(githubHost);
    const url = `${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`;
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw unprocessable(
        `GitHub manifest conversion failed (${response.status})${body ? `: ${body.slice(0, 200)}` : ""}`,
      );
    }
    return (await response.json()) as GitHubManifestConversion;
  }

  return {
    list: async (companyId: string): Promise<CompanyIntegration[]> => {
      const rows = await db
        .select()
        .from(companyIntegrations)
        .where(eq(companyIntegrations.companyId, companyId))
        .orderBy(asc(companyIntegrations.provider), asc(companyIntegrations.createdAt));
      return rows.map(toPublicIntegration);
    },

    get: async (companyId: string, integrationId: string): Promise<CompanyIntegration> => {
      const row = await getIntegrationOrThrow(companyId, integrationId);
      return toPublicIntegration(row);
    },

    create: async (
      companyId: string,
      input: CreateCompanyIntegration,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      if (input.secretId) {
        await assertSecretInCompany(companyId, input.secretId);
      }

      const [row] = await db
        .insert(companyIntegrations)
        .values({
          companyId,
          provider: input.provider,
          status: input.status ?? "connected",
          externalRef: input.externalRef ?? null,
          secretId: input.secretId ?? null,
          config: input.config ?? {},
        })
        .returning();

      return toPublicIntegration(row);
    },

    update: async (
      companyId: string,
      integrationId: string,
      input: UpdateCompanyIntegration,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);

      if (input.secretId) {
        await assertSecretInCompany(companyId, input.secretId);
      }

      const patch: Partial<typeof companyIntegrations.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (input.status !== undefined) patch.status = input.status;
      if (input.externalRef !== undefined) patch.externalRef = input.externalRef;
      if (input.secretId !== undefined) patch.secretId = input.secretId;
      if (input.config !== undefined) patch.config = input.config;

      const [row] = await db
        .update(companyIntegrations)
        .set(patch)
        .where(
          and(
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();
      if (!row) throw notFound("Integration not found");
      return toPublicIntegration(row);
    },

    disconnect: async (
      companyId: string,
      integrationId: string,
      actor: CompanyIntegrationActor,
    ): Promise<CompanyIntegration> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);

      const [row] = await db
        .update(companyIntegrations)
        .set({
          status: "disconnected",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();
      if (!row) throw notFound("Integration not found");
      return toPublicIntegration(row);
    },

    listGrants: async (
      companyId: string,
      integrationId: string,
    ): Promise<AgentIntegrationGrant[]> => {
      await getIntegrationOrThrow(companyId, integrationId);
      const rows = await db
        .select()
        .from(agentIntegrationGrants)
        .where(eq(agentIntegrationGrants.companyIntegrationId, integrationId))
        .orderBy(asc(agentIntegrationGrants.createdAt));
      return rows.map(toPublicGrant);
    },

    setGrants: async (
      companyId: string,
      integrationId: string,
      input: SetAgentIntegrationGrants,
      actor: CompanyIntegrationActor,
    ): Promise<AgentIntegrationGrant[]> => {
      assertCanManage(actor);
      await getIntegrationOrThrow(companyId, integrationId);
      await assertAgentsInCompany(
        companyId,
        input.grants.map((grant) => grant.agentId),
      );

      for (const grant of input.grants) {
        const existing = await db
          .select()
          .from(agentIntegrationGrants)
          .where(
            and(
              eq(agentIntegrationGrants.agentId, grant.agentId),
              eq(agentIntegrationGrants.companyIntegrationId, integrationId),
            ),
          )
          .then((rows) => rows[0] ?? null);

        if (existing) {
          await db
            .update(agentIntegrationGrants)
            .set({ allowed: grant.allowed })
            .where(eq(agentIntegrationGrants.id, existing.id))
            .returning();
        } else {
          await db.insert(agentIntegrationGrants).values({
            agentId: grant.agentId,
            companyIntegrationId: integrationId,
            allowed: grant.allowed,
          }).returning();
        }
      }

      const rows = await db
        .select()
        .from(agentIntegrationGrants)
        .where(eq(agentIntegrationGrants.companyIntegrationId, integrationId))
        .orderBy(asc(agentIntegrationGrants.createdAt));
      return rows.map(toPublicGrant);
    },

    /**
     * Observe-mode credential refs for an agent: connected company integrations
     * with company-wide share by default. Honor explicit deny grants.
     * Never includes secret material.
     */
    listCredentialRefsForAgent: async (
      companyId: string,
      agentId: string,
    ): Promise<CompanyIntegration["credentialRef"][]> => {
      const agent = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) throw notFound("Agent not found");

      const integrations = await db
        .select()
        .from(companyIntegrations)
        .where(
          and(
            eq(companyIntegrations.companyId, companyId),
            eq(companyIntegrations.status, "connected"),
          ),
        );
      if (integrations.length === 0) return [];

      const denyGrants = await db
        .select({ companyIntegrationId: agentIntegrationGrants.companyIntegrationId })
        .from(agentIntegrationGrants)
        .where(
          and(
            eq(agentIntegrationGrants.agentId, agentId),
            eq(agentIntegrationGrants.allowed, false),
          ),
        );
      const deniedIds = new Set(denyGrants.map((grant) => grant.companyIntegrationId));

      return integrations
        .filter((integration) => !deniedIds.has(integration.id))
        .flatMap((integration) => credentialRefsForIntegration(integration));
    },

    /**
     * Resolve a short-lived GitHub App installation token for company-scoped
     * external-object reads. Prefers the connected company install; returns null
     * when absent or unusable so callers can fall back to legacy PAT secrets.
     * Never returns PEM / client secrets.
     */
    resolveGitHubInstallationToken: async (companyId: string): Promise<string | null> => {
      const row = await db
        .select()
        .from(companyIntegrations)
        .where(
          and(
            eq(companyIntegrations.companyId, companyId),
            eq(companyIntegrations.provider, GITHUB_PROVIDER),
            eq(companyIntegrations.status, "connected"),
          ),
        )
        .orderBy(desc(companyIntegrations.updatedAt))
        .then((rows) => rows[0] ?? null);
      if (!row?.secretId || !row.externalRef) return null;

      const config = asGitHubConfig(row);
      let materialRaw: string;
      try {
        materialRaw = await secrets.resolveSecretValue(companyId, row.secretId, "latest");
      } catch {
        return null;
      }

      const material = parseGitHubAppSecretMaterial(materialRaw);
      if (!material) return null;

      try {
        const issued = await createGitHubInstallationAccessToken(material, row.externalRef, {
          githubHost: config.githubHost ?? DEFAULT_GITHUB_HOST,
          fetchFn,
        });
        return issued?.token ?? null;
      } catch {
        return null;
      }
    },

    /**
     * Path B token-issue: mint a short-lived installation token for a run-scoped
     * agent caller. Never returns PEM / client_secret / refresh_token.
     */
    issueCredentialToken: async (
      companyId: string,
      integrationId: string,
      input: IssueIntegrationCredentialToken,
      caller: CredentialTokenIssueActor,
    ): Promise<IssuedCredentialToken> => {
      if (!caller.agentId || caller.companyId !== companyId) {
        throw unauthorized("Run-scoped agent credential required");
      }
      if (!caller.runId) {
        throw forbidden("X-Paperclip-Run-Id is required");
      }
      if (caller.agentId !== input.agentId) {
        throw forbidden("agentId does not match authenticated agent");
      }

      const agent = await db
        .select({ id: agents.id, companyId: agents.companyId })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.companyId, companyId)))
        .then((rows) => rows[0] ?? null);
      if (!agent) throw notFound("Agent not found");

      const run = await db
        .select({
          id: heartbeatRuns.id,
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          finishedAt: heartbeatRuns.finishedAt,
          updatedAt: heartbeatRuns.updatedAt,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, caller.runId),
            eq(heartbeatRuns.companyId, companyId),
            eq(heartbeatRuns.agentId, input.agentId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!run || !isRunActiveOrRecent(run)) {
        throw forbidden("Run is not active for this agent and company");
      }

      const row = await db
        .select()
        .from(companyIntegrations)
        .where(
          and(
            eq(companyIntegrations.id, integrationId),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Integration not found");

      if (row.status !== "connected") {
        throw unprocessable("Integration is not connected");
      }
      if (!row.secretId || !row.externalRef) {
        throw unprocessable("Integration is not ready for credential issue");
      }

      if (row.provider !== GITHUB_PROVIDER && row.provider !== GOOGLE_PROVIDER) {
        throw unprocessable(`Unsupported provider for token issue: ${row.provider}`);
      }

      const requestedAccess: CredentialRefAccessLevel = input.requestedAccess ?? "read";

      if (row.provider === GITHUB_PROVIDER) {
        if (!GITHUB_TOKEN_PURPOSES.has(input.purpose)) {
          throw unprocessable(`Unsupported purpose for provider: ${input.purpose}`);
        }
        const contentsPermission = normalizeContentsPermission(asGitHubConfig(row).contentsPermission);
        if (requestedAccess === "write" && contentsPermission !== "write") {
          throw forbidden("Write access is not enabled for this integration");
        }
      } else {
        if (!GOOGLE_TOKEN_PURPOSES.has(input.purpose)) {
          throw unprocessable(`Unsupported purpose for provider: ${input.purpose}`);
        }
        if (input.purpose === "drive_write") {
          if (requestedAccess !== "write") {
            throw forbidden("drive_write purpose requires requestedAccess write");
          }
          if (normalizeDriveAccess(asGoogleConfig(row).driveAccess) !== "write") {
            throw forbidden("Write access is not enabled for this integration");
          }
        }
        if (input.purpose === "drive_read" && requestedAccess === "write") {
          throw forbidden("drive_read purpose does not support write access");
        }
      }

      // Company-wide share by default; honor explicit deny grants when present.
      const grant = await db
        .select({ allowed: agentIntegrationGrants.allowed })
        .from(agentIntegrationGrants)
        .where(
          and(
            eq(agentIntegrationGrants.agentId, input.agentId),
            eq(agentIntegrationGrants.companyIntegrationId, integrationId),
          ),
        )
        .then((rows) => rows[0] ?? null);
      if (grant && !grant.allowed) {
        throw forbidden("Agent is not allowed to use this integration");
      }

      let materialRaw: string;
      try {
        materialRaw = await secrets.resolveSecretValue(companyId, row.secretId, "latest");
      } catch {
        throw unprocessable("Integration secret material is unavailable");
      }

      if (row.provider === GITHUB_PROVIDER) {
        const material = parseGitHubAppSecretMaterial(materialRaw);
        if (!material) {
          throw unprocessable("Integration secret material is invalid");
        }

        const config = asGitHubConfig(row);
        let issued;
        try {
          issued = await createGitHubInstallationAccessToken(material, row.externalRef, {
            githubHost: config.githubHost ?? DEFAULT_GITHUB_HOST,
            fetchFn,
          });
        } catch {
          issued = null;
        }
        if (!issued) {
          throw unprocessable("Failed to mint installation token");
        }

        return {
          token: issued.token,
          tokenType: "github_installation",
          expiresAt: issued.expiresAt.toISOString(),
          scopes: { contents: requestedAccess },
          provider: row.provider,
          integrationId: row.id,
          externalRef: row.externalRef,
        };
      }

      const googleMaterial = parseGoogleOAuthSecretMaterialWithRefresh(materialRaw);
      if (!googleMaterial) {
        throw unprocessable("Integration secret material is invalid");
      }

      let refreshed;
      try {
        refreshed = await refreshGoogleDriveAccessToken({
          refreshToken: googleMaterial.refreshToken,
          client: {
            clientId: googleMaterial.clientId,
            clientSecret: googleMaterial.clientSecret,
          },
          fetchFn,
        });
      } catch {
        throw unprocessable("Failed to refresh Google access token");
      }

      const expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);
      const driveAccess =
        input.purpose === "drive_write" ? ("write" as const) : ("read" as const);

      return {
        token: refreshed.accessToken,
        tokenType: "google_oauth",
        expiresAt: expiresAt.toISOString(),
        scopes: { drive: driveAccess },
        provider: row.provider,
        integrationId: row.id,
        externalRef: row.externalRef,
      };
    },

    /**
     * Primary connect path: prepare GitHub App manifest for browser form POST.
     * Does not change assignment authority; stores a pending integration row only.
     */
    startGitHubManifest: async (
      companyId: string,
      input: GitHubManifestStart,
      actor: CompanyIntegrationActor,
      publicBaseUrlOverride?: string,
    ): Promise<GitHubManifestStartResult> => {
      assertCanManage(actor);
      const publicBaseUrl = resolvePublicBaseUrl(options, publicBaseUrlOverride);
      const githubHost = normalizeHost(input.githubHost);
      const companyName = await getCompanyName(companyId);
      const state = randomBytes(24).toString("base64url");

      const existing = await findLatestGithubIntegration(companyId);
      if (existing?.status === "connected") {
        throw conflict("GitHub integration is already connected; disconnect before reconnecting");
      }

      const contentsPermission = normalizeContentsPermission(input.contentsPermission);
      const config: GitHubIntegrationConfig = {
        flow: "manifest",
        phase: "awaiting_manifest_callback",
        manifestState: state,
        githubHost,
        apiBaseUrl: gitHubApiBase(githubHost),
        orgLogin: input.orgLogin,
        contentsPermission,
        repos: [],
      };

      let row: typeof companyIntegrations.$inferSelect;
      if (existing) {
        const [updated] = await db
          .update(companyIntegrations)
          .set({
            status: "disconnected",
            externalRef: null,
            config: integrationConfigToJson(config),
            updatedAt: new Date(),
          })
          .where(eq(companyIntegrations.id, existing.id))
          .returning();
        row = updated;
      } else {
        const [created] = await db
          .insert(companyIntegrations)
          .values({
            companyId,
            provider: GITHUB_PROVIDER,
            status: "disconnected",
            externalRef: null,
            secretId: null,
            config: integrationConfigToJson(config),
          })
          .returning();
        row = created;
      }

      const manifest = buildManifest({
        companyId,
        publicBaseUrl,
        companyName,
        contentsPermission,
      });
      // Pass state on the form action URL (not inside manifest.redirect_url).
      const manifestPost = manifestPostUrl(githubHost, input.orgLogin);
      const githubManifestUrl = `${manifestPost}?state=${encodeURIComponent(state)}`;
      const result: GitHubManifestStartResult = {
        integration: toPublicIntegration(row),
        manifest,
        githubManifestUrl,
        state,
      };
      assertNoSecretLeak(result);
      return result;
    },

    /**
     * Exchange one-time manifest `code` for app credentials, store via secrets,
     * and return the install-on-repos URL.
     */
    completeGitHubManifestCallback: async (
      companyId: string,
      input: GitHubManifestCallback,
      actor: CompanyIntegrationActor,
    ): Promise<GitHubManifestCallbackResult> => {
      assertCanManage(actor);

      let row: typeof companyIntegrations.$inferSelect;
      if (input.integrationId) {
        row = await getIntegrationOrThrow(companyId, input.integrationId);
      } else if (input.state) {
        const byState = await findGithubIntegrationByManifestState(companyId, input.state);
        if (!byState) throw notFound("Integration not found for manifest state");
        row = byState;
      } else {
        throw unprocessable("integrationId or state is required");
      }

      if (row.provider !== GITHUB_PROVIDER) {
        throw unprocessable("Integration is not a GitHub integration");
      }

      const config = asGitHubConfig(row);
      if (config.phase !== "awaiting_manifest_callback") {
        throw conflict("GitHub manifest callback is not pending for this integration");
      }
      if (input.state && config.manifestState && input.state !== config.manifestState) {
        throw forbidden("Invalid manifest state");
      }
      if (!input.state && config.manifestState) {
        throw forbidden("Manifest state is required");
      }

      const githubHost = normalizeHost(config.githubHost);
      const conversion = await convertManifestCode(input.code, githubHost);
      if (!conversion.pem?.trim()) {
        throw unprocessable("GitHub manifest conversion did not return a private key");
      }

      const appId = String(conversion.id);
      const appSlug = conversion.slug?.trim() || `app-${appId}`;
      const secretId = await storeGithubAppSecret(
        companyId,
        row.id,
        {
          type: "github_app",
          appId,
          clientId: conversion.client_id ?? null,
          clientSecret: conversion.client_secret ?? null,
          webhookSecret: conversion.webhook_secret ?? null,
          privateKey: conversion.pem,
        },
        actor,
        row.secretId,
      );

      const nextConfig: GitHubIntegrationConfig = {
        ...config,
        flow: "manifest",
        phase: "awaiting_install",
        appId,
        appSlug,
        clientId: conversion.client_id,
        githubHost,
        apiBaseUrl: gitHubApiBase(githubHost),
        manifestState: config.manifestState,
      };

      const [updated] = await db
        .update(companyIntegrations)
        .set({
          secretId,
          status: "disconnected",
          config: integrationConfigToJson(nextConfig),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(companyIntegrations.id, row.id),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();

      const result: GitHubManifestCallbackResult = {
        integration: toPublicIntegration(updated),
        installUrl: installUrl(githubHost, appSlug, config.manifestState),
      };
      assertNoSecretLeak(result);
      return result;
    },

    /**
     * Persist installation id + selected repos after install-on-repos.
     * Marks the integration connected.
     */
    completeGitHubInstall: async (
      companyId: string,
      input: GitHubInstallComplete,
      actor: CompanyIntegrationActor,
    ): Promise<GitHubInstallCompleteResult> => {
      assertCanManage(actor);

      let row: typeof companyIntegrations.$inferSelect;
      if (input.integrationId) {
        row = await getIntegrationOrThrow(companyId, input.integrationId);
      } else if (input.state) {
        const byState = await findGithubIntegrationByManifestState(companyId, input.state);
        if (!byState) throw notFound("Integration not found for setup state");
        row = byState;
      } else {
        // Fallback: latest GitHub integration awaiting install for this company.
        const latest = await findLatestGithubIntegration(companyId);
        if (!latest || asGitHubConfig(latest).phase !== "awaiting_install") {
          throw unprocessable("integrationId or state is required");
        }
        row = latest;
      }

      if (row.provider !== GITHUB_PROVIDER) {
        throw unprocessable("Integration is not a GitHub integration");
      }
      if (!row.secretId) {
        throw unprocessable("GitHub App credentials must be stored before completing install");
      }

      const config = asGitHubConfig(row);
      const nextConfig: GitHubIntegrationConfig = {
        ...config,
        phase: "connected",
        repos: input.repos ?? config.repos ?? [],
        accountLogin: input.accountLogin ?? config.accountLogin,
        manifestState: undefined,
      };

      const [updated] = await db
        .update(companyIntegrations)
        .set({
          status: "connected",
          externalRef: input.installationId,
          config: integrationConfigToJson(nextConfig),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(companyIntegrations.id, row.id),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();

      const result: GitHubInstallCompleteResult = {
        integration: toPublicIntegration(updated),
      };
      assertNoSecretLeak(result);
      return result;
    },

    /**
     * Secondary path: manually configure an existing GitHub App (or GHES).
     * Stores PEM via company secrets; never returns plaintext material.
     */
    configureGitHubManual: async (
      companyId: string,
      input: GitHubManualConfigure,
      actor: CompanyIntegrationActor,
    ): Promise<GitHubManualConfigureResult> => {
      assertCanManage(actor);

      const githubHost = normalizeHost(
        input.githubHost ??
          (input.apiBaseUrl
            ? (() => {
                try {
                  const host = new URL(input.apiBaseUrl).hostname;
                  return host === "api.github.com" ? DEFAULT_GITHUB_HOST : host;
                } catch {
                  return DEFAULT_GITHUB_HOST;
                }
              })()
            : DEFAULT_GITHUB_HOST),
      );
      const apiBaseUrl = input.apiBaseUrl?.trim() || gitHubApiBase(githubHost);

      const existing = await findLatestGithubIntegration(companyId);
      if (existing?.status === "connected") {
        throw conflict("GitHub integration is already connected; disconnect before reconnecting");
      }

      let row: typeof companyIntegrations.$inferSelect;
      if (existing) {
        row = existing;
      } else {
        const [created] = await db
          .insert(companyIntegrations)
          .values({
            companyId,
            provider: GITHUB_PROVIDER,
            status: "disconnected",
            externalRef: null,
            secretId: null,
            config: {},
          })
          .returning();
        row = created;
      }

      const secretId = await storeGithubAppSecret(
        companyId,
        row.id,
        {
          type: "github_app",
          appId: input.appId,
          clientId: input.clientId ?? null,
          clientSecret: null,
          webhookSecret: input.webhookSecret ?? null,
          privateKey: input.privateKey,
        },
        actor,
        row.secretId,
      );

      const nextConfig: GitHubIntegrationConfig = {
        flow: "manual",
        phase: "connected",
        appId: input.appId,
        clientId: input.clientId,
        githubHost,
        apiBaseUrl,
        contentsPermission: normalizeContentsPermission(input.contentsPermission),
        repos: input.repos ?? [],
      };

      const [updated] = await db
        .update(companyIntegrations)
        .set({
          status: "connected",
          externalRef: input.installationId,
          secretId,
          config: integrationConfigToJson(nextConfig),
          updatedAt: new Date(),
        })
        .where(eq(companyIntegrations.id, row.id))
        .returning();

      const result: GitHubManualConfigureResult = {
        integration: toPublicIntegration(updated),
      };
      assertNoSecretLeak(result);
      return result;
    },

    /**
     * Primary connect path for Google Drive: prepare OAuth redirect URL.
     * Uses company-provided OAuth client credentials (stored encrypted) or, if
     * omitted, the platform Paperclip Google OAuth app from server env.
     */
    startGoogleDriveOAuth: async (
      companyId: string,
      input: GoogleDriveOAuthStart,
      actor: CompanyIntegrationActor,
      publicBaseUrlOverride?: string,
    ): Promise<GoogleDriveOAuthStartResult> => {
      assertCanManage(actor);
      const client = resolveGoogleOAuthClientForStart(input);
      const publicBaseUrl = resolvePublicBaseUrl(options, publicBaseUrlOverride);
      const driveAccess = normalizeDriveAccess(input.driveAccess);
      const state = randomBytes(24).toString("base64url");

      const existing = await findLatestGoogleIntegration(companyId);
      if (existing?.status === "connected") {
        throw conflict("Google Drive is already connected; disconnect before reconnecting");
      }

      const config: GoogleDriveIntegrationConfig = {
        phase: "awaiting_oauth_callback",
        oauthState: state,
        oauthClientId: client.clientId,
        driveAccess,
        rootFolderId: input.rootFolderId?.trim() || undefined,
        grantedScopes: GOOGLE_DRIVE_OAUTH_SCOPE_STRING.split(/\s+/).filter(Boolean),
      };

      let row: typeof companyIntegrations.$inferSelect;
      if (existing) {
        const [updated] = await db
          .update(companyIntegrations)
          .set({
            status: "disconnected",
            externalRef: null,
            config: integrationConfigToJson(config),
            updatedAt: new Date(),
          })
          .where(eq(companyIntegrations.id, existing.id))
          .returning();
        row = updated;
      } else {
        const [created] = await db
          .insert(companyIntegrations)
          .values({
            companyId,
            provider: GOOGLE_PROVIDER,
            status: "disconnected",
            externalRef: null,
            secretId: null,
            config: integrationConfigToJson(config),
          })
          .returning();
        row = created;
      }

      const secretId = await storeGoogleOAuthMaterial(
        companyId,
        row.id,
        {
          type: "google_oauth",
          clientId: client.clientId,
          clientSecret: client.clientSecret,
        },
        actor,
        row.secretId,
      );

      const [withSecret] = await db
        .update(companyIntegrations)
        .set({ secretId, updatedAt: new Date() })
        .where(eq(companyIntegrations.id, row.id))
        .returning();
      row = withSecret;

      const authorizationUrl = buildGoogleDriveAuthorizationUrl({
        clientId: client.clientId,
        redirectUri: googleDriveOAuthRedirectUri(publicBaseUrl, companyId),
        state,
      });

      const result: GoogleDriveOAuthStartResult = {
        integration: toPublicIntegration(row),
        authorizationUrl,
        state,
      };
      assertNoSecretLeak(result);
      return result;
    },

    /** Complete Google Drive OAuth after browser redirect. */
    completeGoogleDriveOAuthCallback: async (
      companyId: string,
      input: GoogleDriveOAuthCallback,
      actor: CompanyIntegrationActor,
      publicBaseUrlOverride?: string,
    ): Promise<GoogleDriveOAuthCallbackResult> => {
      assertCanManage(actor);

      const row = await findGoogleIntegrationByOAuthState(companyId, input.state);
      if (!row) {
        throw notFound("Integration not found for OAuth state");
      }
      if (row.provider !== GOOGLE_PROVIDER) {
        throw unprocessable("Integration is not a Google Drive integration");
      }

      const config = asGoogleConfig(row);
      if (config.phase !== "awaiting_oauth_callback") {
        throw conflict("Google Drive OAuth callback is not pending for this integration");
      }
      if (config.oauthState !== input.state) {
        throw forbidden("Invalid OAuth state");
      }

      const client = await loadGoogleOAuthClientFromIntegration(companyId, row);
      const publicBaseUrl = resolvePublicBaseUrl(options, publicBaseUrlOverride);
      const redirectUri = googleDriveOAuthRedirectUri(publicBaseUrl, companyId);

      let exchanged;
      try {
        exchanged = await exchangeGoogleDriveAuthorizationCode({
          code: input.code,
          redirectUri,
          client,
          fetchFn,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "OAuth code exchange failed";
        throw unprocessable(message);
      }

      if (!exchanged.refreshToken) {
        throw unprocessable(
          "Google did not return a refresh token; revoke prior access and reconnect with consent",
        );
      }

      let userInfo;
      try {
        userInfo = await fetchGoogleUserInfo(exchanged.accessToken, fetchFn);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to load Google account profile";
        throw unprocessable(message);
      }

      const secretId = await storeGoogleOAuthMaterial(
        companyId,
        row.id,
        {
          type: "google_oauth",
          clientId: client.clientId,
          clientSecret: client.clientSecret,
          refreshToken: exchanged.refreshToken,
        },
        actor,
        row.secretId,
      );

      const nextConfig: GoogleDriveIntegrationConfig = {
        phase: "connected",
        connectedEmail: userInfo.email,
        googleSubject: userInfo.sub,
        oauthClientId: client.clientId,
        grantedScopes: exchanged.scope.split(/\s+/).filter(Boolean),
        driveAccess: normalizeDriveAccess(config.driveAccess),
        rootFolderId: config.rootFolderId,
        oauthState: undefined,
      };

      const [updated] = await db
        .update(companyIntegrations)
        .set({
          status: "connected",
          externalRef: userInfo.sub,
          secretId,
          config: integrationConfigToJson(nextConfig),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(companyIntegrations.id, row.id),
            eq(companyIntegrations.companyId, companyId),
          ),
        )
        .returning();

      const result: GoogleDriveOAuthCallbackResult = {
        integration: toPublicIntegration(updated),
      };
      assertNoSecretLeak(result);
      return result;
    },

    handleGitHubWebhook: async (input: GitHubWebhookHandleInput): Promise<GitHubWebhookHandleResult> => {
      const hubSignatureHeader = input.hubSignatureHeader?.trim() ?? "";
      if (!hubSignatureHeader) {
        throw unauthorized();
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(input.rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        throw unprocessable("Invalid GitHub webhook JSON payload");
      }

      const row = await resolveGitHubIntegrationForWebhook(payload, input.rawBody, hubSignatureHeader);
      const event = input.githubEvent?.trim() || "unknown";
      const action =
        typeof payload.action === "string" && payload.action.trim().length > 0
          ? payload.action.trim()
          : undefined;

      const result: GitHubWebhookHandleResult = {
        ok: true,
        event,
        integrationId: row.id,
        companyId: row.companyId,
        action,
        deliveryId: input.deliveryId ?? null,
      };
      assertNoSecretLeak(result);
      return result;
    },
  };
}
