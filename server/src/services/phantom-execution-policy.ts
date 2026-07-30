import type { Db } from "@paperclipai/db";
import { findServerAdapter } from "../adapters/registry.js";
import { pluginRegistryService } from "./plugin-registry.js";

export const PHANTOM_AGENT_PLUGIN_KEY = "phantomagent.plugin-paperclip";

/** Local adapters that spawn CLIs on the Paperclip host (not Phantom / Model Provider). */
export const LOCAL_WORKER_ADAPTER_TYPES = new Set([
  "acpx_local",
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "grok_local",
  "hermes_local",
  "opencode_local",
  "pi_local",
]);

/**
 * Explicit overrides when local adapter id does not follow `{base}_local` → `{base}_phantom_agent`.
 * Prefer these first; convention candidates still follow as fallbacks.
 */
const LOCAL_ADAPTER_PHANTOM_FACADE_OVERRIDES: Record<string, string[]> = {
  cursor: ["cursor_phantom_agent"],
  // Facade package registers `claude_code_phantom_agent`, not `claude_phantom_agent`.
  claude_local: ["claude_code_phantom_agent", "claude_phantom_agent"],
};

export function phantomFacadeCandidatesForLocalAdapter(localAdapterType: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (type: string) => {
    if (!type || seen.has(type)) return;
    seen.add(type);
    candidates.push(type);
  };

  for (const override of LOCAL_ADAPTER_PHANTOM_FACADE_OVERRIDES[localAdapterType] ?? []) {
    push(override);
  }
  if (localAdapterType.endsWith("_local")) {
    const base = localAdapterType.slice(0, -"_local".length);
    if (base) push(`${base}_phantom_agent`);
  }
  return candidates;
}

export function isLocalWorkerAdapter(adapterType: string): boolean {
  return LOCAL_WORKER_ADAPTER_TYPES.has(adapterType);
}

export function phantomFacadeForLocalAdapter(localAdapterType: string): string | null {
  for (const candidate of phantomFacadeCandidatesForLocalAdapter(localAdapterType)) {
    if (findServerAdapter(candidate)) return candidate;
  }
  return null;
}

export async function isPhantomAgentPluginReady(db: Db): Promise<boolean> {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(PHANTOM_AGENT_PLUGIN_KEY);
  if (!plugin) return false;

  const configRow = await registry.getConfig(plugin.id);
  const configJson = configRow?.configJson;
  if (!configJson || typeof configJson !== "object" || Array.isArray(configJson)) {
    return false;
  }

  const cfg = configJson as Record<string, unknown>;
  return Boolean(
    typeof cfg.phantomApiUrl === "string"
      && cfg.phantomApiUrl.trim()
      && typeof cfg.applicationClientId === "string"
      && cfg.applicationClientId.trim(),
  );
}

export type PhantomWorkerAdapterResolution =
  | { ok: true; adapterType: string; remappedFrom: string | null }
  | { ok: false; message: string; resultJson: Record<string, unknown> };

export async function resolvePhantomWorkerAdapter(
  db: Db,
  input: { adapterType: string; role?: string | null },
): Promise<PhantomWorkerAdapterResolution> {
  if (!isLocalWorkerAdapter(input.adapterType)) {
    return { ok: true, adapterType: input.adapterType, remappedFrom: null };
  }

  // Proxy/CEO may still execute assigned issues (worker behavior). Conference Room
  // advisor chat uses the Model Provider stream lane and does not need this path.
  const phantomReady = await isPhantomAgentPluginReady(db);
  if (!phantomReady) {
    return { ok: true, adapterType: input.adapterType, remappedFrom: null };
  }

  const facade = phantomFacadeForLocalAdapter(input.adapterType);
  if (facade) {
    return { ok: true, adapterType: facade, remappedFrom: input.adapterType };
  }

  return {
    ok: false,
    message: `Local adapter "${input.adapterType}" is disabled when Phantom Agent is configured. Switch this agent to a Phantom facade adapter.`,
    resultJson: {
      configurationIncomplete: {
        reason: "local_adapter_blocked_phantom_configured",
        adapterType: input.adapterType,
        remediation:
          "Update the agent adapter in Company Settings to the matching Phantom facade (e.g. hermes_phantom_agent, cursor_phantom_agent).",
      },
    },
  };
}
