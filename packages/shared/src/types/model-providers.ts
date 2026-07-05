import type { ModelProviderId, ModelProviderStatus } from "../constants.js";
import { CHAT_STREAM_MODEL_PROVIDER_IDS, type ChatStreamModelProviderId } from "../constants.js";
import type { CredentialRef } from "./company-integrations.js";

export interface ModelProviderConfig {
  defaultModel?: string;
  /** AWS region for Bedrock (non-secret). */
  awsRegion?: string;
}

export interface CompanyModelProvider {
  id: string;
  companyId: string;
  provider: ModelProviderId | string;
  status: ModelProviderStatus | string;
  secretId: string | null;
  config: ModelProviderConfig;
  isDefault: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
  credentialRef: CredentialRef;
}

export function toModelProviderCredentialRef(input: {
  id: string;
  provider: ModelProviderId | string;
}): CredentialRef {
  return {
    provider: input.provider,
    integrationId: input.id,
    kind: "llm_api_key",
    externalRef: null,
    purpose: "llm",
  };
}

export function modelProviderDisplayName(provider: ModelProviderId | string): string {
  if (provider === "anthropic") return "Anthropic";
  if (provider === "openai") return "OpenAI";
  if (provider === "bedrock") return "AWS Bedrock";
  if (provider === "cursor") return "Cursor";
  return provider;
}

export function isChatStreamModelProvider(
  provider: ModelProviderId | string,
): provider is ChatStreamModelProviderId {
  return (CHAT_STREAM_MODEL_PROVIDER_IDS as readonly string[]).includes(provider);
}
