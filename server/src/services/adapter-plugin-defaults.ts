import type { Db } from "@paperclipai/db";
import type { AdapterConfigSchema, ServerAdapterModule } from "@paperclipai/adapter-utils";
import { pluginRegistryService } from "./plugin-registry.js";

function isBlank(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  return false;
}

/**
 * Strip plugin-owned connection defaults from adapter config schema so agent
 * hire/edit forms do not repeat instance-wide plugin settings.
 */
export function filterConfigSchemaForAgentUi(
  adapter: Pick<ServerAdapterModule, "defaultsFromPlugin">,
  schema: AdapterConfigSchema,
): AdapterConfigSchema {
  const keys = adapter.defaultsFromPlugin?.keys;
  if (!Array.isArray(keys) || keys.length === 0) return schema;

  const hidden = new Set(keys.map((key) => key.trim()).filter((key) => key.length > 0));
  if (hidden.size === 0) return schema;

  return {
    fields: schema.fields.filter((field) => !hidden.has(field.key)),
  };
}

/**
 * Merge installed plugin instance config into adapter config for keys the
 * adapter declares via `defaultsFromPlugin`. Agent values always win.
 *
 * Phantom facade adapters receive connection settings (phantomApiUrl,
 * applicationClientId, applicationClientSecret) from the Phantom Agent
 * plugin instance config — not from process environment variables.
 */
export async function mergeAdapterDefaultsFromPlugin(
  db: Db,
  adapter: Pick<ServerAdapterModule, "defaultsFromPlugin" | "type">,
  config: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const spec = adapter.defaultsFromPlugin;
  if (!spec?.pluginId?.trim() || !Array.isArray(spec.keys) || spec.keys.length === 0) {
    return config;
  }

  const keys = spec.keys.map((key) => key.trim()).filter((key) => key.length > 0);
  if (keys.length === 0) return config;

  const needsDefault = keys.some((key) => isBlank(config[key]));
  if (!needsDefault) return config;

  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(spec.pluginId.trim());
  if (!plugin) return config;

  const row = await registry.getConfig(plugin.id);
  const pluginConfig =
    row?.configJson && typeof row.configJson === "object" && !Array.isArray(row.configJson)
      ? (row.configJson as Record<string, unknown>)
      : null;
  if (!pluginConfig) return config;

  const merged = { ...config };
  for (const key of keys) {
    if (!isBlank(merged[key])) continue;
    const fromPlugin = pluginConfig[key];
    if (isBlank(fromPlugin)) continue;
    merged[key] = fromPlugin;
  }
  return merged;
}
