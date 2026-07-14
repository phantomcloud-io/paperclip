import { describe, expect, it, vi } from "vitest";
import { testRuntimeProviderKey } from "./runtime-provider-test.js";

function fakeFetch(status: number) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return { ok: status >= 200 && status < 300, status } as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("testRuntimeProviderKey", () => {
  it("validates a cursor key against api.cursor.com/v0/me with a bearer token", async () => {
    const { impl, calls } = fakeFetch(200);
    const result = await testRuntimeProviderKey("cursor", "cur_abc", impl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe("https://api.cursor.com/v0/me");
    expect(calls[0].headers.Authorization).toBe("Bearer cur_abc");
  });

  it("validates codex against the OpenAI key (bearer)", async () => {
    const { impl, calls } = fakeFetch(200);
    const result = await testRuntimeProviderKey("codex", "sk-openai", impl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe("https://api.openai.com/v1/models");
  });

  it("validates claude_code against the Anthropic key (x-api-key + version)", async () => {
    const { impl, calls } = fakeFetch(200);
    const result = await testRuntimeProviderKey("claude_code", "sk-ant", impl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe("https://api.anthropic.com/v1/models");
    expect(calls[0].headers["x-api-key"]).toBe("sk-ant");
    expect(calls[0].headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("reports an invalid key on 401", async () => {
    const { impl } = fakeFetch(401);
    const result = await testRuntimeProviderKey("cursor", "bad", impl);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/rejected the key/i);
  });

  it("fails closed on an empty key without calling the vendor", async () => {
    const { impl, calls } = fakeFetch(200);
    const result = await testRuntimeProviderKey("cursor", "   ", impl);
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("returns not-supported for an unknown provider", async () => {
    const { impl } = fakeFetch(200);
    const result = await testRuntimeProviderKey("windsurf", "x", impl);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/not supported/i);
  });

  it("reports a network error when fetch throws", async () => {
    const impl = vi.fn(async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    const result = await testRuntimeProviderKey("cursor", "k", impl);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/could not reach cursor/i);
  });
});
