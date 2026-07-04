import type {
  CredentialRefKind,
  IntegrationProvider,
  IntegrationStatus,
} from "../constants.js";

/**
 * Observe-mode credential reference. Never includes secret material —
 * only provider, integration id, kind, and external installation/account ref.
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
