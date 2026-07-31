import { describe, expect, it, vi, beforeEach } from "vitest";
import { attemptPhantomBrowserProfileRevoke } from "./phantom-browser-profile-revoke.js";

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

describe("attemptPhantomBrowserProfileRevoke", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("returns phantom_not_configured when plugin config is absent", async () => {
    unconfiguredPlugin();
    const result = await attemptPhantomBrowserProfileRevoke({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(result).toEqual({ ok: false, reason: "phantom_not_configured" });
  });

  it("mints Application JWT then POSTs Nest Lane D revoke", async () => {
    configurePlugin();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/auth/application/token")) {
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
      }
      if (url.endsWith("/v1/browser-profiles/default-v1/revoke")) {
        expect(init?.method).toBe("POST");
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer app-token");
        return new Response(
          JSON.stringify({
            profileId: "default-v1",
            customerId: 1,
            revoked: true,
            blobDeleted: true,
            materialsCleared: 0,
            viewerGrantsInvalidated: 0,
            supervisorSessionStopped: false,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await attemptPhantomBrowserProfileRevoke({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(result).toMatchObject({
      ok: true,
      profileId: "default-v1",
      customerId: 1,
      revoked: true,
      blobDeleted: true,
      supervisorSessionStopped: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fail closed on Nest non-OK", async () => {
    configurePlugin();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1/auth/application/token")) {
          return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: "BROWSER_PROFILE_REVOKE_FORBIDDEN" }), {
          status: 403,
        });
      }),
    );

    const result = await attemptPhantomBrowserProfileRevoke({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("phantom_revoke_error");
      expect(result.status).toBe(403);
    }
  });
});
