import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import type { ModelProviderId } from "@paperclipai/shared";
import { modelProviderStreamProtocol } from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import type { LlmFundingBlockCode, PlatformFundingReason } from "./llm-funding.js";
import { resolveLlmFunding } from "./llm-funding.js";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { splitConversationAndSystem } from "./board-chat-llm-stream.js";
import type { LlmChatMessage } from "./board-chat-llm-stream.js";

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
  /** Resolved hint for Phantom platform-funded chat (trial | creator). */
  platformFundingReason?: PlatformFundingReason;
  /** Paperclip-resolved model intent — Phantom authorizes execution. */
  provider: string;
  model: string;
};

export type PhantomUsageEvent = {
  inputTokens: number;
  outputTokens: number;
  model: string;
  provider: string;
  costUsd: number | null;
};

export type PhantomStreamRoutingResult =
  | { route: "phantom_platform"; platformFundingReason: PlatformFundingReason }
  | { route: "phantom_byok"; provider?: ModelProviderId }
  | { route: "blocked"; code: LlmFundingBlockCode }
  | { route: "direct" };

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

export class PhantomProviderNotConfiguredError extends Error {
  readonly code = "PLATFORM_PROVIDER_NOT_CONFIGURED";
  constructor(provider?: string) {
    super(
      provider
        ? `Platform credential for provider ${provider} is not configured`
        : "Platform provider credential is not configured",
    );
  }
}

export function isPhantomChatRoute(result: PhantomStreamRoutingResult): boolean {
  return result.route === "phantom_platform" || result.route === "phantom_byok";
}

/** User-facing HTTP body for pre-stream funding blocks (no backend product names). */
export function llmFundingBlockedHttpBody(code: LlmFundingBlockCode): {
  error: string;
  code: LlmFundingBlockCode;
} {
  if (code === "TRIAL_BUDGET_EXHAUSTED") {
    return {
      error:
        "Your trial AI budget is used up. Connect a provider under You → Connect Provider to continue.",
      code: "TRIAL_BUDGET_EXHAUSTED",
    };
  }
  return {
    error: "Connect a provider under You → Connect Provider to use AI features.",
    code: "BYOK_REQUIRED",
  };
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
 * Determine chat routing via the authoritative L1 funding resolver.
 * Returns `direct` when Phantom is not configured or BYOK uses a non-Phantom provider.
 */
export async function resolvePhantomRouting(
  db: Db,
  companyId: string,
  resolvedProvider: ModelProviderId | null,
): Promise<PhantomStreamRoutingResult> {
  const config = await readPhantomPluginConfig(db);
  if (!isPhantomConfigReady(config)) return { route: "direct" };

  const funding = await resolveLlmFunding(db, companyId);

  if (funding.fundingMode === "blocked") {
    return { route: "blocked", code: funding.code };
  }

  if (funding.fundingMode === "platform_funded") {
    return {
      route: "phantom_platform",
      platformFundingReason: funding.platformFundingReason,
    };
  }

  // customer_byok — Phantom handles anthropic/openai BYOK only.
  if (resolvedProvider !== null && PHANTOM_LLM_PROVIDER_IDS.has(resolvedProvider)) {
    return { route: "phantom_byok", provider: resolvedProvider };
  }

  return { route: "direct" };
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
 * platform_credential_missing -> PhantomCredentialMissingError,
 * PLATFORM_PROVIDER_NOT_CONFIGURED -> PhantomProviderNotConfiguredError.
 */
export async function streamViaPhantom(input: PhantomStreamInput): Promise<void> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    throw new Error("Phantom plugin is not configured");
  }

  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);
  const tenantName = await resolveCompanyName(input.db, input.companyId);

  // The Phantom platform forwards `messages` verbatim to the resolved provider
  // and only the OpenAI-compatible format tolerates an inline system role. For
  // wire formats without one (anthropic), fold any ephemeral system-role message
  // into the top-level `system` field the platform already forwards, so the
  // directive is delivered rather than rejected as an invalid role. OpenAI keeps
  // it inline after history (the post-history diagnostic placement).
  const foldSystemInline =
    modelProviderStreamProtocol(input.provider) === "openai_chat_completions";
  const { conversation, systemExtras } = foldSystemInline
    ? { conversation: input.messages, systemExtras: [] as string[] }
    : splitConversationAndSystem(input.messages);
  const system = systemExtras.length
    ? [input.systemPrompt, ...systemExtras].join("\n\n")
    : input.systemPrompt;

  const requestBody: Record<string, unknown> = {
    applicationId: config.applicationClientId,
    tenantId: input.companyId,
    tenantName,
    system,
    messages: conversation.map((m) => ({ role: m.role, content: m.content })),
    provider: input.provider,
    model: input.model,
  };
  if (input.platformFundingReason) {
    requestBody.platformFundingReason = input.platformFundingReason;
  }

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
    if (code === "PLATFORM_PROVIDER_NOT_CONFIGURED") {
      throw new PhantomProviderNotConfiguredError(input.provider);
    }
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
        if (code === "PLATFORM_PROVIDER_NOT_CONFIGURED") {
          throw new PhantomProviderNotConfiguredError(input.provider);
        }
        if (code === "platform_credential_missing") throw new PhantomCredentialMissingError();
        const msg = typeof payload.message === "string" ? payload.message : "Phantom stream error";
        throw new Error(msg);
      }
    }
  }
}
