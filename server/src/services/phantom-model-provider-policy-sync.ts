import type { Db } from "@paperclipai/db";
import { and, desc, eq } from "drizzle-orm";
import { companyModelProviders } from "@paperclipai/db";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  normalizeModelForProvider,
  type CompanyModelProvider,
  type ModelProviderId,
} from "@paperclipai/shared";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";

const PAPERCLIP_APPLICATION_ID = "paperclip";
const PHANTOM_LLM_PROVIDER_IDS = new Set<ModelProviderId>(["anthropic", "openai"]);

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

type PhantomModelProviderPolicyBody = {
  version: 1;
  providerClass: "model_provider";
  provider: "anthropic" | "openai";
  model: string;
  credentialRef: {
    provider: "paperclip";
    integrationId: string;
    kind: "llm_api_key";
    externalRef: null;
    purpose: "llm";
  };
  requireByok: true;
  allowAppOverride: false;
  status: "active";
};

function isPhantomConfigReady(config: PhantomPluginConfig | null | undefined): config is Required<
  Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
> {
  return Boolean(
    config?.phantomApiUrl?.trim()
      && config?.applicationClientId?.trim()
      && config?.applicationClientSecret?.trim(),
  );
}

async function readPhantomPluginConfig(db: Db): Promise<PhantomPluginConfig | null> {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(PHANTOM_AGENT_PLUGIN_KEY);
  if (!plugin) return null;
  const configRow = await registry.getConfig(plugin.id);
  const configJson = configRow?.configJson;
  if (!configJson || typeof configJson !== "object" || Array.isArray(configJson)) {
    return null;
  }
  return configJson as PhantomPluginConfig;
}

async function authenticateApplicationClient(config: Required<
  Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
>): Promise<string> {
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/v1/auth/application/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      clientId: config.applicationClientId,
      clientSecret: config.applicationClientSecret,
    }),
  });
  if (!response.ok) {
    throw new Error(`Phantom application auth failed with status ${response.status}`);
  }
  const body = (await response.json()) as { accessToken?: unknown };
  if (typeof body.accessToken !== "string" || !body.accessToken.trim()) {
    throw new Error("Phantom application auth returned no accessToken");
  }
  return body.accessToken.trim();
}

function buildPolicyBody(provider: CompanyModelProvider): PhantomModelProviderPolicyBody | null {
  if (provider.status !== "connected") return null;
  if (provider.provider !== "anthropic" && provider.provider !== "openai") return null;

  const vendor = provider.provider;
  const model = normalizeModelForProvider(
    vendor,
    provider.config.defaultModel ?? DEFAULT_MODEL_BY_PROVIDER[vendor],
  );

  return {
    version: 1,
    providerClass: "model_provider",
    provider: vendor,
    model,
    credentialRef: {
      provider: "paperclip",
      integrationId: provider.id,
      kind: "llm_api_key",
      externalRef: null,
      purpose: "llm",
    },
    requireByok: true,
    allowAppOverride: false,
    status: "active",
  };
}

async function resolveDefaultLlmProvider(
  db: Db,
  companyId: string,
): Promise<CompanyModelProvider | null> {
  const rows = await db
    .select()
    .from(companyModelProviders)
    .where(
      and(
        eq(companyModelProviders.companyId, companyId),
        eq(companyModelProviders.status, "connected"),
      ),
    )
    .orderBy(desc(companyModelProviders.isDefault), desc(companyModelProviders.updatedAt));

  const preferred =
    rows.find((row) => row.isDefault && PHANTOM_LLM_PROVIDER_IDS.has(row.provider as ModelProviderId))
    ?? rows.find((row) => PHANTOM_LLM_PROVIDER_IDS.has(row.provider as ModelProviderId))
    ?? null;

  if (!preferred?.secretId) return null;

  return {
    id: preferred.id,
    companyId: preferred.companyId,
    provider: preferred.provider,
    status: preferred.status,
    secretId: preferred.secretId,
    config: (preferred.config ?? {}) as CompanyModelProvider["config"],
    isDefault: preferred.isDefault,
    createdAt: preferred.createdAt,
    updatedAt: preferred.updatedAt,
    credentialRef: {
      provider: preferred.provider,
      integrationId: preferred.id,
      kind: "llm_api_key",
      externalRef: null,
      purpose: "llm",
    },
  };
}

export async function syncPhantomModelProviderPolicyForCompany(
  db: Db,
  companyId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ synced: boolean; reason?: string }> {
  const config = await readPhantomPluginConfig(db);
  if (!isPhantomConfigReady(config)) {
    return { synced: false, reason: "phantom_plugin_unconfigured" };
  }

  const defaultProvider = await resolveDefaultLlmProvider(db, companyId);
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);

  if (!defaultProvider) {
    const response = await fetchImpl(`${baseUrl}/v1/internal/application-tenant-ous/model-provider-policy`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-model-provider-sync",
      },
      body: JSON.stringify({
        applicationId: PAPERCLIP_APPLICATION_ID,
        tenantId: companyId,
      }),
    });
    if (!response.ok) {
      throw new Error(`Phantom model provider policy delete failed with status ${response.status}`);
    }
    return { synced: true, reason: "policy_removed" };
  }

  const policy = buildPolicyBody(defaultProvider);
  if (!policy) {
    return { synced: false, reason: "unsupported_default_provider" };
  }

  const response = await fetchImpl(`${baseUrl}/v1/internal/application-tenant-ous/model-provider-policy`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Phantom-Source": "paperclip-model-provider-sync",
    },
    body: JSON.stringify({
      applicationId: PAPERCLIP_APPLICATION_ID,
      tenantId: companyId,
      policy,
    }),
  });
  if (!response.ok) {
    throw new Error(`Phantom model provider policy sync failed with status ${response.status}`);
  }

  return { synced: true, reason: "policy_upserted" };
}
