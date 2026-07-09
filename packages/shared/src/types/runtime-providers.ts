import type { RuntimeProviderId, RuntimeProviderStatus } from "../constants.js";
import type { CredentialRef } from "./company-integrations.js";

export interface RuntimeProviderConfig {
  /** Override Phantom agent catalog slug when product needs a non-default binding. */
  agentRuntimeSlug?: string;
}

export interface CompanyRuntimeProvider {
  id: string;
  companyId: string;
  provider: RuntimeProviderId | string;
  status: RuntimeProviderStatus | string;
  secretId: string | null;
  config: RuntimeProviderConfig;
  isDefault: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
  credentialRef: CredentialRef;
}

export function toRuntimeProviderCredentialRef(input: {
  id: string;
  provider: RuntimeProviderId | string;
}): CredentialRef {
  return {
    provider: input.provider,
    integrationId: input.id,
    kind: "agent_runtime_api_key",
    externalRef: null,
    purpose: "agent_runtime",
  };
}

export function runtimeProviderDisplayName(provider: RuntimeProviderId | string): string {
  if (provider === "cursor") return "Cursor";
  if (provider === "codex") return "Codex";
  if (provider === "claude_code") return "Claude Code";
  return provider;
}
