import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  isPhantomChatRoute,
  llmFundingBlockedHttpBody,
  resolvePhantomRouting,
  streamViaPhantom,
} from "./stream-via-phantom.js";

const mockPluginRegistryService = vi.hoisted(() => ({
  getByKey: vi.fn(),
  getConfig: vi.fn(),
}));

const mockResolveLlmFunding = vi.hoisted(() => vi.fn());

vi.mock("./plugin-registry.js", () => ({
  pluginRegistryService: vi.fn(() => mockPluginRegistryService),
}));

vi.mock("./llm-funding.js", () => ({
  resolveLlmFunding: mockResolveLlmFunding,
}));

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

describe("llmFundingBlockedHttpBody", () => {
  it("returns TRIAL_BUDGET_EXHAUSTED copy without backend product names", () => {
    const body = llmFundingBlockedHttpBody("TRIAL_BUDGET_EXHAUSTED");
    expect(body.code).toBe("TRIAL_BUDGET_EXHAUSTED");
    expect(body.error).toMatch(/Connect Provider/i);
    expect(body.error).not.toMatch(/Paperclip/i);
  });

  it("returns BYOK_REQUIRED copy without backend product names", () => {
    const body = llmFundingBlockedHttpBody("BYOK_REQUIRED");
    expect(body.code).toBe("BYOK_REQUIRED");
    expect(body.error).toMatch(/Connect Provider/i);
    expect(body.error).not.toMatch(/Paperclip/i);
  });
});

describe("isPhantomChatRoute", () => {
  it("is true for phantom_platform and phantom_byok", () => {
    expect(isPhantomChatRoute({ route: "phantom_platform", platformFundingReason: "trial" })).toBe(
      true,
    );
    expect(isPhantomChatRoute({ route: "phantom_byok", provider: "openai" })).toBe(true);
  });

  it("is false for blocked and direct", () => {
    expect(isPhantomChatRoute({ route: "blocked", code: "BYOK_REQUIRED" })).toBe(false);
    expect(isPhantomChatRoute({ route: "direct" })).toBe(false);
  });
});

describe("resolvePhantomRouting", () => {
  const db = {} as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("routes phantom_byok when funding is customer_byok and provider is anthropic", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({ fundingMode: "customer_byok" });
    const result = await resolvePhantomRouting(db, "company-1", "anthropic");
    expect(result).toEqual({ route: "phantom_byok", provider: "anthropic" });
  });

  it("routes phantom_byok when funding is customer_byok and provider is openai", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({ fundingMode: "customer_byok" });
    const result = await resolvePhantomRouting(db, "company-1", "openai");
    expect(result).toEqual({ route: "phantom_byok", provider: "openai" });
  });

  it("routes phantom_platform (trial) when platform_funded with trial reason", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({
      fundingMode: "platform_funded",
      platformFundingReason: "trial",
    });
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({
      route: "phantom_platform",
      platformFundingReason: "trial",
    });
  });

  it("routes phantom_platform (creator) when platform_funded with creator reason", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({
      fundingMode: "platform_funded",
      platformFundingReason: "creator",
    });
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({
      route: "phantom_platform",
      platformFundingReason: "creator",
    });
  });

  it("routes blocked when trial budget exhausted", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({
      fundingMode: "blocked",
      code: "TRIAL_BUDGET_EXHAUSTED",
    });
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({ route: "blocked", code: "TRIAL_BUDGET_EXHAUSTED" });
  });

  it("routes blocked when BYOK required", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({
      fundingMode: "blocked",
      code: "BYOK_REQUIRED",
    });
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({ route: "blocked", code: "BYOK_REQUIRED" });
  });

  it("routes direct when no plugin configured", async () => {
    unconfiguredPlugin();
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({ route: "direct" });
    expect(mockResolveLlmFunding).not.toHaveBeenCalled();
  });

  it("routes direct for bedrock BYOK even when plugin is configured", async () => {
    configurePlugin();
    mockResolveLlmFunding.mockResolvedValue({ fundingMode: "customer_byok" });
    const result = await resolvePhantomRouting(db, "company-1", "bedrock");
    expect(result).toEqual({ route: "direct" });
  });

  it("routes direct when plugin config is incomplete", async () => {
    mockPluginRegistryService.getByKey.mockResolvedValue({ id: "plugin-1" });
    mockPluginRegistryService.getConfig.mockResolvedValue({
      configJson: {
        phantomApiUrl: "https://phantom.example.com",
        applicationClientId: "client-id",
      },
    });
    const result = await resolvePhantomRouting(db, "company-1", null);
    expect(result).toEqual({ route: "direct" });
    expect(mockResolveLlmFunding).not.toHaveBeenCalled();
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

  // Regression: a trailing role:"system" turn-directive must not be forwarded
  // verbatim on wire formats that reject an inline system role. anthropic (via
  // Phantom) rejects it -> fold into the top-level `system`. openai tolerates it
  // -> keep inline so the post-history diagnostic placement survives.
  function stubStreamFetch() {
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
    return fetchMock;
  }

  function streamBodyFrom(fetchMock: ReturnType<typeof stubStreamFetch>) {
    const streamCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/v1/chat/stream"),
    );
    return JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as {
      system: string;
      messages: Array<{ role: string; content: string }>;
    };
  }

  it("folds a trailing system directive into top-level system for anthropic (never forwards role:system)", async () => {
    const fetchMock = stubStreamFetch();
    const db = makeDbWithCompanyName("Acme Corp") as any;
    await streamViaPhantom({
      db,
      companyId: "company-uuid-1",
      systemPrompt: "You are helpful.",
      messages: [
        { role: "user", content: "[Ben]: plan the launch" },
        { role: "system", content: "TURN-DIRECTIVE: apply the approved guidance" },
      ],
      provider: "anthropic",
      model: "claude-sonnet-4",
      onChunk: () => {},
    });

    const body = streamBodyFrom(fetchMock);
    // No system role crosses the boundary (Anthropic Messages would 400 on it).
    expect(body.messages.some((m) => m.role === "system")).toBe(false);
    expect(body.messages).toEqual([{ role: "user", content: "[Ben]: plan the launch" }]);
    // The directive is preserved in the dedicated top-level system field.
    expect(body.system).toContain("You are helpful.");
    expect(body.system).toContain("TURN-DIRECTIVE: apply the approved guidance");
  });

  it("keeps a trailing system directive inline for openai (post-history placement preserved)", async () => {
    const fetchMock = stubStreamFetch();
    const db = makeDbWithCompanyName("Acme Corp") as any;
    await streamViaPhantom({
      db,
      companyId: "company-uuid-1",
      systemPrompt: "You are helpful.",
      messages: [
        { role: "user", content: "[Ben]: plan the launch" },
        { role: "system", content: "TURN-DIRECTIVE: apply the approved guidance" },
      ],
      provider: "openai",
      model: "gpt-4o-mini",
      onChunk: () => {},
    });

    const body = streamBodyFrom(fetchMock);
    // Inline after history: the directive stays the last message, role system.
    const last = body.messages[body.messages.length - 1]!;
    expect(last.role).toBe("system");
    expect(last.content).toBe("TURN-DIRECTIVE: apply the approved guidance");
    // Top-level system is unchanged (directive is NOT double-folded).
    expect(body.system).toBe("You are helpful.");
  });

  it("includes tenantName and applicationClientId on /v1/chat/stream", async () => {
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
      provider: "openai",
      model: "gpt-4o",
      platformFundingReason: "trial",
      onChunk: () => {},
    });

    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/stream"));
    expect(streamCall).toBeDefined();
    const body = JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.tenantId).toBe("company-uuid-1");
    expect(body.tenantName).toBe("Acme Corp");
    expect(body.applicationId).toBe("client-id");
    expect(body.platformFundingReason).toBe("trial");
    expect(body.provider).toBe("openai");
    expect(body.model).toBe("gpt-4o");
  });

  it("carries preferred model intent gpt-4.1 (not gpt-4o) in stream body", async () => {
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
      platformFundingReason: "trial",
      provider: "openai",
      model: "gpt-4.1",
      onChunk: () => {},
    });

    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/stream"));
    const body = JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.provider).toBe("openai");
    expect(body.model).toBe("gpt-4.1");
    expect(body.model).not.toBe("gpt-4o");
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
      provider: "openai",
      model: "gpt-4.1",
      onChunk: () => {},
    });

    const streamCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/stream"));
    const body = JSON.parse(String(streamCall?.[1]?.body ?? "{}")) as Record<string, unknown>;
    expect(body.tenantId).toBe("company-uuid-2");
    expect(body).not.toHaveProperty("tenantName");
    expect(body.provider).toBe("openai");
    expect(body.model).toBe("gpt-4.1");
  });
});
