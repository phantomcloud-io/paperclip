import type {
  CredentialRefKind,
  IntegrationProvider,
  IntegrationStatus,
} from "../constants.js";

/**
 * Observe-mode credential reference for Phantom run-task metadata.
 *
 * Emitted on run metadata as:
 * `{ tenantId, identity?, credentialRefs: CredentialRef[] }`
 *
 * Never includes secret material — only provider, integration id, kind,
 * and external installation/account ref. Phantom may observe these in v1;
 * broker resolution is out of scope.
 */
export interface CredentialRef {
  provider: IntegrationProvider | string;
  integrationId: string;
  kind: CredentialRefKind | string;
  externalRef: string | null;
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

export function toCredentialRef(input: {
  id: string;
  provider: IntegrationProvider | string;
  externalRef: string | null;
  kind?: CredentialRefKind | string;
}): CredentialRef {
  return {
    provider: input.provider,
    integrationId: input.id,
    kind: input.kind ?? defaultCredentialRefKind(input.provider),
    externalRef: input.externalRef,
  };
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
