import type { Db } from "@paperclipai/db";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";

export type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

export function isPhantomConfigReady(
  config: PhantomPluginConfig | null | undefined,
): config is Required<
  Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
> {
  return Boolean(
    config?.phantomApiUrl?.trim()
      && config?.applicationClientId?.trim()
      && config?.applicationClientSecret?.trim(),
  );
}

export async function readPhantomPluginConfig(db: Db): Promise<PhantomPluginConfig | null> {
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

export async function authenticatePhantomApplicationClient(
  config: Required<
    Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">
  >,
): Promise<string> {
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


/** Phantom request `applicationId` must match the ApplicationClient used for token auth.

 * WHY = clientId (not product slug `paperclip`): OU path + Tools Policy inject
 * hang off `/applications/{ApplicationClient.clientId}/{tenant}`. Remapping
 * identity to `paperclip` (api#334 / paperclip#189 era) created an orphan tree
 * that never inherits Applications-page inject on Proxy Mobile.
 */
export function phantomApplicationId(
  config: Required<Pick<PhantomPluginConfig, "applicationClientId">>,
): string {
  return config.applicationClientId.trim();
}

export function phantomApiBaseUrl(
  config: Required<Pick<PhantomPluginConfig, "phantomApiUrl">>,
): string {
  return config.phantomApiUrl.replace(/\/+$/, "");
}
