import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolvePhantomRouting } from "./stream-via-phantom.js";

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
