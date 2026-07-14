import type { ModelProviderId } from "@paperclipai/shared";

export type ModelProviderTestResult = {
  ok: boolean;
  message: string;
  detail?: Record<string, unknown>;
};

/**
 * Live "test connection" for a Model Provider BYOK key: hits the vendor's
 * lightweight model-list endpoint and reports whether the key authenticates.
 * Provider-agnostic dispatch; never logs or returns the key itself.
 */
export async function testModelProviderKey(
  provider: ModelProviderId | string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelProviderTestResult> {
  const key = apiKey?.trim();
  if (!key) {
    return { ok: false, message: "No API key is configured for this provider." };
  }

  switch (provider) {
    case "openai":
      return probe(fetchImpl, "OpenAI", "https://api.openai.com/v1/models", {
        Authorization: `Bearer ${key}`,
      });
    case "anthropic":
      return probe(fetchImpl, "Anthropic", "https://api.anthropic.com/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      });
    case "bedrock":
      // Bedrock auth is AWS SigV4 (access key + secret + region), not a bearer key —
      // a real probe needs request signing. Not supported here yet.
      return {
        ok: false,
        message: "Connection test for AWS Bedrock is not supported yet (requires SigV4 signing).",
      };
    default:
      return { ok: false, message: `Connection test is not supported for "${provider}".` };
  }
}

async function probe(
  fetchImpl: typeof fetch,
  vendor: string,
  url: string,
  headers: Record<string, string>,
): Promise<ModelProviderTestResult> {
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
