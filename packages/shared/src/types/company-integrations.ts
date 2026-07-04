import type {
  CredentialRefAccessLevel,
  CredentialRefKind,
  CredentialRefPurpose,
  GitHubContentsPermission,
  IntegrationProvider,
  IntegrationStatus,
} from "../constants.js";

/**
 * Non-secret execution capability reference for Phantom run-task metadata.
 *
 * Emitted on run metadata as:
 * `{ tenantId, identity?, credentialRefs: CredentialRef[] }`
 *
 * Never includes secret material — only provider, integration id, kind,
 * purpose, optional requestedAccess, and external installation/account ref.
 * Path B Credential Resolver turns these into short-lived runtime secrets.
 */
export interface CredentialRef {
  provider: IntegrationProvider | string;
  integrationId: string;
  kind: CredentialRefKind | string;
  externalRef: string | null;
  /** Required resolve purpose (e.g. `git` | `api`). GitHub install defaults to `git`. */
  purpose: CredentialRefPurpose | string;
  /**
   * Optional access level. When omitted, resolvers treat as `read` (least privilege).
   * Write requires explicit agent/run config and company integration write permission.
   */
  requestedAccess?: CredentialRefAccessLevel;
}

export interface CompanyIntegration {
  id: string;
  companyId: string;
  provider: IntegrationProvider | string;
  status: IntegrationStatus | string;
  externalRef: string | null;
  /** FK to company_secrets for encrypted install material; never plaintext. */
  secretId: string | null;
  config: Record<string, unknown>;
  createdAt: Date | string;
  updatedAt: Date | string;
  /** Derived observe-mode reference; no secrets. */
  credentialRef: CredentialRef;
}

export interface AgentIntegrationGrant {
  id: string;
  agentId: string;
  companyIntegrationId: string;
  allowed: boolean;
  createdAt: Date | string;
}

export function defaultCredentialRefKind(
  provider: IntegrationProvider | string,
): CredentialRefKind | string {
  if (provider === "github") return "github_app_installation";
  if (provider === "google_drive") return "oauth_connection";
  return "oauth_connection";
}

/** Default purpose for emitted credentialRefs (GitHub install → `git`). */
export function defaultCredentialRefPurpose(
  provider: IntegrationProvider | string,
): CredentialRefPurpose | string {
  if (provider === "github") return "git";
  return "api";
}

export function toCredentialRef(input: {
  id: string;
  provider: IntegrationProvider | string;
  externalRef: string | null;
  kind?: CredentialRefKind | string;
  purpose?: CredentialRefPurpose | string;
  requestedAccess?: CredentialRefAccessLevel;
}): CredentialRef {
  const ref: CredentialRef = {
    provider: input.provider,
    integrationId: input.id,
    kind: input.kind ?? defaultCredentialRefKind(input.provider),
    externalRef: input.externalRef,
    purpose: input.purpose ?? defaultCredentialRefPurpose(input.provider),
  };
  if (input.requestedAccess) {
    ref.requestedAccess = input.requestedAccess;
  }
  return ref;
}

/** Short-lived token returned by Path B token-issue API (never durable). */
export interface IssuedCredentialToken {
  token: string;
  tokenType: string;
  expiresAt: string;
  scopes: { contents: CredentialRefAccessLevel };
  provider: IntegrationProvider | string;
  integrationId: string;
  externalRef: string | null;
}

/** Non-secret GitHub App metadata stored in company_integrations.config. */
export interface GitHubIntegrationConfig {
  flow?: "manifest" | "manual";
  phase?: "awaiting_manifest_callback" | "awaiting_install" | "connected";
  appId?: string;
  appSlug?: string;
  clientId?: string;
  apiBaseUrl?: string;
  githubHost?: string;
  repos?: string[];
  accountLogin?: string;
  manifestState?: string;
  orgLogin?: string;
  /**
   * Repository contents permission requested at connect time.
   * `read` (default) — clone/browse only.
   * `write` — direct push allowed by the GitHub App (no PR required).
   */
  contentsPermission?: GitHubContentsPermission;
}

export interface GitHubManifestStartResult {
  integration: CompanyIntegration;
  /** GitHub App manifest JSON for browser form POST. */
  manifest: Record<string, unknown>;
  /** URL to POST the manifest form to (user or org settings/apps/new). */
  githubManifestUrl: string;
  /** CSRF/state token echoed on callback. */
  state: string;
}

export interface GitHubManifestCallbackResult {
  integration: CompanyIntegration;
  /** Redirect operator here to install the app on org/repos. */
  installUrl: string;
}

export interface GitHubInstallCompleteResult {
  integration: CompanyIntegration;
}

export interface GitHubManualConfigureResult {
  integration: CompanyIntegration;
}
