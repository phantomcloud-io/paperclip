import type { PaperclipConfig } from "../config/schema.js";
import { normalizeHostnameInput } from "../config/hostnames.js";
import { readConfig, resolveConfigPath, writeConfig } from "../config/store.js";

export function ensureAllowedHostnameInConfig(
  config: PaperclipConfig,
  host: string,
): { added: boolean; hostname: string } {
  const normalized = normalizeHostnameInput(host);
  const current = new Set(
    (config.server.allowedHostnames ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean),
  );
  const existed = current.has(normalized);
  current.add(normalized);
  config.server.allowedHostnames = Array.from(current).sort();
  return { added: !existed, hostname: normalized };
}

export function persistAllowedHostname(configPath: string | undefined, host: string): boolean {
  const config = readConfig(configPath);
  if (!config) return false;
  const { added, hostname } = ensureAllowedHostnameInConfig(config, host);
  if (!added) return false;
  config.$meta.updatedAt = new Date().toISOString();
  config.$meta.source = "configure";
  writeConfig(config, configPath);
  return true;
}
