import type { Db } from "@paperclipai/db";
import { and, desc, eq } from "drizzle-orm";
import { companies, companyRuntimeProviders } from "@paperclipai/db";
import {
  DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER,
  type CompanyRuntimeProvider,
  type RuntimeProviderId,
} from "@paperclipai/shared";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";

const PAPERCLIP_APPLICATION_ID = "paperclip";
const PHANTOM_RUNTIME_PROVIDER_IDS = new Set<RuntimeProviderId>([
  "cursor",
  "codex",
  "claude_code",
]);

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

type PhantomRuntimeProviderPolicyBody = {
  version: 1;
  providerClass: "agent_runtime_provider";
  provider: RuntimeProviderId;
  runtimeProviderVersion: 1;
  supportsModelSelection: false;
  agentRuntimeSlug: string;
  credentialRef: {
    provider: "paperclip";
    integrationId: string;
    kind: "agent_runtime_api_key";
    externalRef: null;
    purpose: "agent_runtime";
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

export function buildRuntimeProviderPolicyBody(
  provider: CompanyRuntimeProvider,
): PhantomRuntimeProviderPolicyBody | null {
  if (provider.status !== "connected") return null;
  if (!PHANTOM_RUNTIME_PROVIDER_IDS.has(provider.provider as RuntimeProviderId)) return null;

  const vendor = provider.provider as RuntimeProviderId;
  const agentRuntimeSlug =
    provider.config.agentRuntimeSlug?.trim()
    || DEFAULT_AGENT_RUNTIME_SLUG_BY_RUNTIME_PROVIDER[vendor];

  return {
    version: 1,
    providerClass: "agent_runtime_provider",
    provider: vendor,
    runtimeProviderVersion: 1,
    supportsModelSelection: false,
    agentRuntimeSlug,
    credentialRef: {
      provider: "paperclip",
      integrationId: provider.id,
      kind: "agent_runtime_api_key",
      externalRef: null,
      purpose: "agent_runtime",
    },
    requireByok: true,
    allowAppOverride: false,
    status: "active",
  };
}

async function resolveDefaultRuntimeProvider(
  db: Db,
  companyId: string,
): Promise<CompanyRuntimeProvider | null> {
  const rows = await db
    .select()
    .from(companyRuntimeProviders)
    .where(
      and(
        eq(companyRuntimeProviders.companyId, companyId),
        eq(companyRuntimeProviders.status, "connected"),
      ),
    )
    .orderBy(desc(companyRuntimeProviders.isDefault), desc(companyRuntimeProviders.updatedAt));

  const preferred =
    rows.find((row) => row.isDefault && PHANTOM_RUNTIME_PROVIDER_IDS.has(row.provider as RuntimeProviderId))
    ?? rows.find((row) => PHANTOM_RUNTIME_PROVIDER_IDS.has(row.provider as RuntimeProviderId))
    ?? null;

  if (!preferred?.secretId) return null;

  const config = (preferred.config ?? {}) as CompanyRuntimeProvider["config"];

  return {
    id: preferred.id,
    companyId: preferred.companyId,
    provider: preferred.provider,
    status: preferred.status,
    secretId: preferred.secretId,
    config,
    isDefault: preferred.isDefault,
    createdAt: preferred.createdAt,
    updatedAt: preferred.updatedAt,
    credentialRef: {
      provider: preferred.provider,
      integrationId: preferred.id,
      kind: "agent_runtime_api_key",
      externalRef: null,
      purpose: "agent_runtime",
    },
  };
}

async function resolveCompanyName(db: Db, companyId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  return row?.name?.trim() || undefined;
}

export async function syncPhantomRuntimeProviderPolicyForCompany(
  db: Db,
  companyId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ synced: boolean; reason?: string }> {
  const config = await readPhantomPluginConfig(db);
  if (!isPhantomConfigReady(config)) {
    return { synced: false, reason: "phantom_plugin_unconfigured" };
  }

  const defaultProvider = await resolveDefaultRuntimeProvider(db, companyId);
  const tenantName = await resolveCompanyName(db, companyId);
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);

  if (!defaultProvider) {
    const response = await fetchImpl(`${baseUrl}/v1/internal/application-tenant-ous/runtime-provider-policy`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-runtime-provider-sync",
      },
      body: JSON.stringify({
        applicationId: PAPERCLIP_APPLICATION_ID,
        tenantId: companyId,
        tenantName,
      }),
    });
    if (!response.ok) {
      throw new Error(`Phantom runtime provider policy delete failed with status ${response.status}`);
    }
    return { synced: true, reason: "policy_removed" };
  }

  const policy = buildRuntimeProviderPolicyBody(defaultProvider);
  if (!policy) {
    return { synced: false, reason: "unsupported_default_provider" };
  }

  const response = await fetchImpl(`${baseUrl}/v1/internal/application-tenant-ous/runtime-provider-policy`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Phantom-Source": "paperclip-runtime-provider-sync",
    },
    body: JSON.stringify({
      applicationId: PAPERCLIP_APPLICATION_ID,
      tenantId: companyId,
      tenantName,
      policy,
    }),
  });
  if (!response.ok) {
    throw new Error(`Phantom runtime provider policy sync failed with status ${response.status}`);
  }

  return { synced: true, reason: "policy_upserted" };
}
