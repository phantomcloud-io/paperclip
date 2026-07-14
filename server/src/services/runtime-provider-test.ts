import type { RuntimeProviderId } from "@paperclipai/shared";

export type RuntimeProviderTestResult = {
  ok: boolean;
  message: string;
  detail?: Record<string, unknown>;
};

/**
 * Live "test connection" for an agent runtime provider BYOK key: hits the vendor's
 * lightweight key-info / list endpoint and reports whether the key authenticates.
 * Provider-agnostic dispatch on `provider`; never logs or returns the key itself.
 */
export async function testRuntimeProviderKey(
  provider: RuntimeProviderId | string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RuntimeProviderTestResult> {
  const key = apiKey?.trim();
  if (!key) {
    return { ok: false, message: "No API key is configured for this provider." };
  }

  switch (provider) {
    case "cursor":
      return probe(fetchImpl, "Cursor", "https://api.cursor.com/v0/me", {
        Authorization: `Bearer ${key}`,
      });
    case "codex":
      return probe(fetchImpl, "OpenAI", "https://api.openai.com/v1/models", {
        Authorization: `Bearer ${key}`,
      });
    case "claude_code":
      return probe(fetchImpl, "Anthropic", "https://api.anthropic.com/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      });
    default:
      return { ok: false, message: `Connection test is not supported for "${provider}".` };
  }
}

async function probe(
  fetchImpl: typeof fetch,
  vendor: string,
  url: string,
  headers: Record<string, string>,
): Promise<RuntimeProviderTestResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: controller.signal,
    });
    if (response.ok) {
      return { ok: true, message: `${vendor} key is valid.`, detail: { status: response.status } };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        message: `${vendor} rejected the key (invalid or expired).`,
        detail: { status: response.status },
      };
    }
    return {
      ok: false,
      message: `Could not verify the ${vendor} key (HTTP ${response.status}).`,
      detail: { status: response.status },
    };
  } catch (err) {
    const reason = err instanceof Error && err.name === "AbortError" ? "timed out" : "network error";
    return { ok: false, message: `Could not reach ${vendor} (${reason}).` };
  } finally {
    clearTimeout(timeout);
  }
}
