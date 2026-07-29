import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import type { ModelProviderId } from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";
import type { LlmChatMessage } from "./board-chat-llm-stream.js";

const PAPERCLIP_APPLICATION_ID = "paperclip";
const PHANTOM_LLM_PROVIDER_IDS = new Set<ModelProviderId>(["anthropic", "openai"]);

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

export type PhantomStreamInput = {
  db: Db;
  companyId: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  signal?: AbortSignal;
  onChunk: (text: string) => void;
  onUsage?: (usage: PhantomUsageEvent) => void;
};

export type PhantomUsageEvent = {
  inputTokens: number;
  outputTokens: number;
  model: string;
  provider: string;
  costUsd: number | null;
};

export type PhantomStreamRoutingResult =
  | { route: "phantom_trial" }
  | { route: "phantom_byok"; provider: ModelProviderId }
  | { route: "direct"; resolvedLlm: unknown };

export class PhantomTrialExhaustedError extends Error {
  readonly code = "TRIAL_EXHAUSTED";
  constructor() {
    super("Trial balance exhausted");
  }
}

export class PhantomCredentialMissingError extends Error {
  readonly code = "PLATFORM_CREDENTIAL_MISSING";
  constructor() {
    super("Platform LLM credential not configured");
  }
}

function isPhantomConfigReady(
  config: PhantomPluginConfig | null | undefined,
): config is Required<Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">> {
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

async function authenticateApplicationClient(
  config: Required<Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">>,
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

async function resolveCompanyName(db: Db, companyId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.name?.trim() || undefined;
}

/**
 * Determine routing: phantom (trial or BYOK) vs direct.
 * Returns null when Phantom plugin is not configured (direct path).
 *
 * TODO(M3): Align with `resolveLlmFunding` from `./llm-funding.ts` (L1 locks).
 * Today this only checks plugin config + connected anthropic/openai — it does
 * not enforce trialEndsAt, billingExempt/Creator, or trial budget remaining.
 * Chat/facilitator should map:
 *   customer_byok → phantom_byok
 *   platform_funded → phantom_trial (platform_funded + reason)
 *   blocked → Connect Provider / TRIAL_BUDGET_EXHAUSTED UX (not silent phantom_trial)
 */
export async function resolvePhantomRouting(
  db: Db,
  companyId: string,
  resolvedProvider: ModelProviderId | null,
): Promise<"phantom_trial" | "phantom_byok" | "direct"> {
  const config = await readPhantomPluginConfig(db);
  if (!isPhantomConfigReady(config)) return "direct";

  // Phantom routes if: provider is anthropic/openai, OR no provider is connected
  if (resolvedProvider !== null && PHANTOM_LLM_PROVIDER_IDS.has(resolvedProvider)) {
    return "phantom_byok";
  }
  if (resolvedProvider === null) {
    return "phantom_trial";
  }
  // bedrock or other non-Phantom provider: direct
  return "direct";
}

/**
 * Returns true when the Phantom plugin is installed and fully configured.
 * Used by budget gates to ensure trial behavior is absent on unconfigured instances.
 */
export async function isPhantomPluginConfigured(db: Db): Promise<boolean> {
  const config = await readPhantomPluginConfig(db);
  return isPhantomConfigReady(config);
}

/**
 * Stream a chat request via Phantom /v1/chat/stream.
 * Calls onChunk for each text delta and onUsage with the terminal usage event.
 * Maps Phantom errors trial_exhausted -> PhantomTrialExhaustedError,
 * platform_credential_missing -> PhantomCredentialMissingError.
 */
export async function streamViaPhantom(input: PhantomStreamInput): Promise<void> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    throw new Error("Phantom plugin is not configured");
  }

  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);
  const tenantName = await resolveCompanyName(input.db, input.companyId);

  const requestBody: Record<string, unknown> = {
    applicationId: PAPERCLIP_APPLICATION_ID,
    tenantId: input.companyId,
    tenantName,
    system: input.systemPrompt,
    messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
  };

  const response = await fetch(`${baseUrl}/v1/chat/stream`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-Phantom-Source": "paperclip-board-chat",
    },
    body: JSON.stringify(requestBody),
    signal: input.signal,
  });

  if (!response.ok) {
    let errorBody: { error?: string; message?: string } = {};
    try {
      errorBody = (await response.json()) as typeof errorBody;
    } catch {
      // ignore parse errors
    }
    const code = errorBody.error ?? "";
    if (code === "trial_exhausted") throw new PhantomTrialExhaustedError();
    if (code === "platform_credential_missing") throw new PhantomCredentialMissingError();
    throw new Error(
      `Phantom chat stream failed with status ${response.status}${errorBody.message ? `: ${errorBody.message}` : ""}`,
    );
  }

  if (!response.body) {
    throw new Error("Phantom chat stream returned no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (input.signal?.aborted) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (payload.type === "chunk" && typeof payload.text === "string" && payload.text.length > 0) {
        input.onChunk(payload.text);
      } else if (payload.type === "usage" && input.onUsage) {
        input.onUsage({
          inputTokens: typeof payload.inputTokens === "number" ? payload.inputTokens : 0,
          outputTokens: typeof payload.outputTokens === "number" ? payload.outputTokens : 0,
          model: typeof payload.model === "string" ? payload.model : "unknown",
          provider: typeof payload.provider === "string" ? payload.provider : "unknown",
          costUsd: typeof payload.costUsd === "number" ? payload.costUsd : null,
        });
      } else if (payload.type === "error") {
        const code = typeof payload.code === "string" ? payload.code : "";
        if (code === "trial_exhausted") throw new PhantomTrialExhaustedError();
        if (code === "platform_credential_missing") throw new PhantomCredentialMissingError();
        const msg = typeof payload.message === "string" ? payload.message : "Phantom stream error";
        throw new Error(msg);
      }
    }
  }
}
