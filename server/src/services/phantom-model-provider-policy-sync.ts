import type { Db } from "@paperclipai/db";
import { and, desc, eq } from "drizzle-orm";
import { companies, companyModelProviders } from "@paperclipai/db";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  normalizeModelForProvider,
  type CompanyModelProvider,
  type ModelProviderId,
} from "@paperclipai/shared";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";

const PAPERCLIP_APPLICATION_ID = "paperclip";
// Providers Phantom can broker as Shape-B agent-runtime credentials today.
// Provider-agnostic: adding a provider here (e.g. "bedrock") is data-only.
const PHANTOM_LLM_PROVIDER_IDS = new Set<ModelProviderId>(["anthropic", "openai"]);

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

type PhantomModelProviderPolicyBody = {
  version: 1;
  providerClass: "model_provider";
  provider: ModelProviderId;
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

/** CTO-004: the full multi-provider policy set synced to Phantom. */
export type PhantomModelProviderPolicySet = {
  policies: PhantomModelProviderPolicyBody[];
  defaultProvider: ModelProviderId | null;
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
  if (!PHANTOM_LLM_PROVIDER_IDS.has(provider.provider as ModelProviderId)) return null;

  const vendor = provider.provider as ModelProviderId;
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

/**
 * CTO-004: build the full set of Phantom model-provider policies from every
 * connected supported provider (not just the default). Provider-agnostic — one
 * policy per connected provider, plus the default for inference routing.
 */
export function buildModelProviderPolicySet(
  providers: readonly CompanyModelProvider[],
): PhantomModelProviderPolicySet {
  const policies: PhantomModelProviderPolicyBody[] = [];
  let defaultProvider: ModelProviderId | null = null;
  for (const provider of providers) {
    const body = buildPolicyBody(provider);
    if (!body) continue;
    policies.push(body);
    if (provider.isDefault && defaultProvider == null) {
      defaultProvider = body.provider;
    }
  }
  if (defaultProvider == null && policies.length > 0) {
    defaultProvider = policies[0].provider;
  }
  return { policies, defaultProvider };
}

async function resolveConnectedLlmProviders(
  db: Db,
  companyId: string,
): Promise<CompanyModelProvider[]> {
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

  return rows
    .filter(
      (row) =>
        PHANTOM_LLM_PROVIDER_IDS.has(row.provider as ModelProviderId) && Boolean(row.secretId),
    )
    .map((row) => ({
      id: row.id,
      companyId: row.companyId,
      provider: row.provider,
      status: row.status,
      secretId: row.secretId,
      config: (row.config ?? {}) as CompanyModelProvider["config"],
      isDefault: row.isDefault,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      credentialRef: {
        provider: row.provider,
        integrationId: row.id,
        kind: "llm_api_key",
        externalRef: null,
        purpose: "llm",
      },
    }));
}

async function resolveCompanyName(db: Db, companyId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  return row?.name?.trim() || undefined;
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

  const providers = await resolveConnectedLlmProviders(db, companyId);
  const { policies, defaultProvider } = buildModelProviderPolicySet(providers);
  const tenantName = await resolveCompanyName(db, companyId);
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);

  if (policies.length === 0) {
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
        tenantName,
      }),
    });
    if (!response.ok) {
      throw new Error(`Phantom model provider policy delete failed with status ${response.status}`);
    }
    return { synced: true, reason: "policy_removed" };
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
      tenantName,
      policies,
      defaultProvider,
    }),
  });
  if (!response.ok) {
    throw new Error(`Phantom model provider policy sync failed with status ${response.status}`);
  }

  return { synced: true, reason: "policy_upserted" };
}
