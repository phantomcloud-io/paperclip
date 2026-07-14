import { describe, expect, it, vi } from "vitest";
import { testModelProviderKey } from "./model-provider-test.js";

function fakeFetch(status: number) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return { ok: status >= 200 && status < 300, status } as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("testModelProviderKey", () => {
  it("validates openai against /v1/models (bearer)", async () => {
    const { impl, calls } = fakeFetch(200);
    const r = await testModelProviderKey("openai", "sk-o", impl);
    expect(r.ok).toBe(true);
    expect(calls[0].url).toBe("https://api.openai.com/v1/models");
    expect(calls[0].headers.Authorization).toBe("Bearer sk-o");
  });

  it("validates anthropic against /v1/models (x-api-key + version)", async () => {
    const { impl, calls } = fakeFetch(200);
    const r = await testModelProviderKey("anthropic", "sk-a", impl);
    expect(r.ok).toBe(true);
    expect(calls[0].headers["x-api-key"]).toBe("sk-a");
    expect(calls[0].headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("reports invalid on 401", async () => {
    const { impl } = fakeFetch(401);
    const r = await testModelProviderKey("openai", "bad", impl);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/rejected the key/i);
  });

  it("fails closed on empty key without calling the vendor", async () => {
    const { impl, calls } = fakeFetch(200);
    const r = await testModelProviderKey("openai", "  ", impl);
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("returns not-supported for bedrock (SigV4)", async () => {
    const { impl, calls } = fakeFetch(200);
    const r = await testModelProviderKey("bedrock", "akid", impl);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/bedrock/i);
    expect(calls).toHaveLength(0);
  });
});
