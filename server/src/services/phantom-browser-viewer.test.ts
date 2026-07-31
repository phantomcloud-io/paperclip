import { describe, expect, it, vi, beforeEach } from "vitest";
import { attemptPhantomBrowserViewerMint } from "./phantom-browser-viewer.js";

const mockPluginRegistryService = vi.hoisted(() => ({
  getByKey: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("./plugin-registry.js", () => ({
  pluginRegistryService: vi.fn(() => mockPluginRegistryService),
}));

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

describe("attemptPhantomBrowserViewerMint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("returns phantom_not_configured when plugin config is absent", async () => {
    unconfiguredPlugin();
    const db = {} as any;
    const result = await attemptPhantomBrowserViewerMint({
      db,
      companyId: "co-1",
      sessionId: "sess-1",
      profileId: "profile-1",
      host: "legalzoom.com",
      siteBindingIds: ["site-legalzoom"],
    });
    expect(result).toEqual({ ok: false, reason: "phantom_not_configured" });
  });

  it("returns phantom_viewer_not_available on Phantom 404", async () => {
    configurePlugin();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1/auth/application/token")) {
          return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
        }
        if (url.endsWith("/v1/applications/client-id/browser-sessions/viewer")) {
          return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const result = await attemptPhantomBrowserViewerMint({
      db: {} as any,
      companyId: "co-1",
      sessionId: "sess-1",
      profileId: "profile-1",
      host: "legalzoom.com",
      siteBindingIds: ["site-legalzoom"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("phantom_viewer_not_available");
    }
  });

  it("returns relay token when Phantom mint succeeds", async () => {
    configurePlugin();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/auth/application/token")) {
        return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
      }
      if (url.endsWith("/v1/applications/client-id/browser-sessions/viewer")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body.startUrl).toBe("https://www.google.com/");
        expect(body.host).toBe("drive.google.com");
        return new Response(
          JSON.stringify({ relayToken: "relay-abc", expiresAt: "2026-08-01T00:00:00.000Z" }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await attemptPhantomBrowserViewerMint({
      db: {} as any,
      companyId: "co-1",
      sessionId: "sess-1",
      profileId: "default-v1",
      host: "drive.google.com",
      siteBindingIds: ["site-drive-google-com"],
      startUrl: "https://www.google.com/",
    });
    expect(result).toEqual({
      ok: true,
      relayToken: "relay-abc",
      expiresAt: "2026-08-01T00:00:00.000Z",
    });
  });
});
