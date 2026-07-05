import type { ModelProviderId, ModelProviderStatus } from "../constants.js";
import {
  DEFAULT_API_BASE_BY_PROVIDER,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDER_STREAM_PROTOCOL,
  type ModelProviderStreamProtocol,
} from "../constants.js";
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
  return provider;
}

export function modelProviderStreamProtocol(
  provider: ModelProviderId | string,
): ModelProviderStreamProtocol | null {
  if (!(MODEL_PROVIDER_IDS as readonly string[]).includes(provider)) return null;
  return MODEL_PROVIDER_STREAM_PROTOCOL[provider as ModelProviderId];
}

export function modelProviderSupportsChatStream(provider: ModelProviderId | string): boolean {
  return modelProviderStreamProtocol(provider) !== null;
}

export function defaultApiBaseUrlForModelProvider(provider: ModelProviderId | string): string | undefined {
  if (!(MODEL_PROVIDER_IDS as readonly string[]).includes(provider)) return undefined;
  return DEFAULT_API_BASE_BY_PROVIDER[provider as ModelProviderId];
}
