import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { resolvePhantomRouting, streamViaPhantom } from "./stream-via-phantom.js";

const mockPluginRegistryService = vi.hoisted(() => ({
  getByKey: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("./plugin-registry.js", () => ({
  pluginRegistryService: vi.fn(() => mockPluginRegistryService),
}));

function makeDb(connectedProviders: Array<{ provider: string }> = []) {
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(connectedProviders),
    then: vi.fn((fn: (v: unknown[]) => unknown) => Promise.resolve(fn(connectedProviders))),
  };
  return {
    select: vi.fn().mockReturnValue(selectChain),
  };
}

function makeDbWithCompanyName(companyName: string | null) {
  const rows = companyName === null ? [] : [{ name: companyName }];
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(rows),
  };
  return {
    select: vi.fn().mockReturnValue(selectChain),
  };
}

function configurePlugin(apiUrl = "https://phantom.example.com") {
  mockPluginRegistryService.getByKey.mockResolvedValue({ id: "plugin-1" });
  mockPluginRegistryService.getConfig.mockResolvedValue({
    configJson: {
      phantomApiUrl: apiUrl,
      applicationClientId: "client-id",
      applicationClientSecret: "client-secret",
    },
  });
}

function unconfiguredPlugin() {
  mockPluginRegistryService.getByKey.mockResolvedValue(null);
  mockPluginRegistryService.getConfig.mockResolvedValue(null);
}

function emptySseBody() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

describe("resolvePhantomRouting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes phantom_byok when plugin configured and provider is anthropic", async () => {
    configurePlugin();
    const db = makeDb([{ provider: "anthropic" }]) as any;
    const result = await resolvePhantomRouting(db, "company-1", "anthropic");
    expect(result).toBe("phantom_byok");
  });

  it("routes phantom_byok when plugin configured and provider is openai", async () => {
    configurePlugin();
    const db = makeDb([{ provider: "openai" }]) as any;
    const result = await resolvePhantomRouting(db, "company-1", "openai");
    expect(result).toBe("phantom_byok");
  });

  it("routes phantom_trial when plugin configured and no provider connected", async () => {
    configurePlugin();
    const db = makeDb([]) as any;
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toBe("phantom_trial");
  });

  it("routes direct when no plugin configured (no behavior change)", async () => {
    unconfiguredPlugin();
    const db = makeDb([]) as any;
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toBe("direct");
  });

  it("routes direct for bedrock provider even when plugin is configured", async () => {
    configurePlugin();
    const db = makeDb([{ provider: "bedrock" }]) as any;
    const result = await resolvePhantomRouting(db, "company-1", "bedrock");
    expect(result).toBe("direct");
  });

  it("routes direct when plugin config is incomplete (missing secret)", async () => {
    mockPluginRegistryService.getByKey.mockResolvedValue({ id: "plugin-1" });
    mockPluginRegistryService.getConfig.mockResolvedValue({
      configJson: {
        phantomApiUrl: "https://phantom.example.com",
        applicationClientId: "client-id",
        // missing applicationClientSecret
      },
    });
    const db = makeDb([]) as any;
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toBe("direct");
  });
});

describe("streamViaPhantom", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configurePlugin();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes tenantName (company name) on /v1/chat/stream", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(_input);
      if (url.endsWith("/v1/auth/application/token")) {
        return new Response(JSON.stringify({ accessToken: "token-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/chat/stream")) {
        return new Response(emptySseBody(), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const db = makeDbWithCompanyName("Acme Corp") as any;
    await streamViaPhantom({
      db,
      companyId: "company-uuid-1",
      systemPrompt: "You are helpful.",
      messages: [{ role: "user", content: "hi" }],
      onChunk: () => {},
    });

    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/stream"));
    expect(streamCall).toBeDefined();
    const body = JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.tenantId).toBe("company-uuid-1");
    expect(body.tenantName).toBe("Acme Corp");
    expect(body.applicationId).toBe("paperclip");
  });

  it("omits blank tenantName when company name is missing", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(_input);
      if (url.endsWith("/v1/auth/application/token")) {
        return new Response(JSON.stringify({ accessToken: "token-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/chat/stream")) {
        return new Response(emptySseBody(), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const db = makeDbWithCompanyName("   ") as any;
    await streamViaPhantom({
      db,
      companyId: "company-uuid-2",
      systemPrompt: "You are helpful.",
      messages: [{ role: "user", content: "hi" }],
      onChunk: () => {},
    });

    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/stream"));
    const body = JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.tenantId).toBe("company-uuid-2");
    expect(body).not.toHaveProperty("tenantName");
  });
});
