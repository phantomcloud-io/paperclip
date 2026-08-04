import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  attemptPhantomLiveSessionsList,
  resetPhantomLiveSessionsListCacheForTests,
} from "./phantom-browser-live-sessions.js";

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

describe("attemptPhantomLiveSessionsList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    resetPhantomLiveSessionsListCacheForTests();
  });

  it("returns phantom_not_configured when plugin config is absent", async () => {
    unconfiguredPlugin();
    const result = await attemptPhantomLiveSessionsList({ db: {} as any });
    expect(result).toEqual({ ok: false, reason: "phantom_not_configured" });
  });

  it("mints Application JWT then GETs Nest live inventory", async () => {
    configurePlugin();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/auth/application/token")) {
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
      }
      if (
        url ===
        "https://phantom.example.com/v1/applications/client-id/browser-sessions/live?profileId=default-v1"
      ) {
        expect(init?.method).toBe("GET");
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer app-token");
        return new Response(
          JSON.stringify({
            listedAt: "2026-08-01T12:00:00.000Z",
            sessions: [
              {
                logicalSessionId: "sess-1",
                profileId: "default-v1",
                status: "ACTIVE",
                startedAt: "2026-08-01T11:00:00.000Z",
                lastActivityAt: "2026-08-01T11:30:00.000Z",
                viewerConnected: true,
                agentAttached: false,
                runtimeId: "42",
                source: "supervisor",
              },
              {
                // reject forged local source
                logicalSessionId: "bad",
                profileId: "default-v1",
                status: "ACTIVE",
                startedAt: "2026-08-01T11:00:00.000Z",
                lastActivityAt: "2026-08-01T11:30:00.000Z",
                viewerConnected: false,
                agentAttached: false,
                runtimeId: "42",
                source: "proxy_local_ws",
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await attemptPhantomLiveSessionsList({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(result).toEqual({
      ok: true,
      listedAt: "2026-08-01T12:00:00.000Z",
      sessions: [
        {
          logicalSessionId: "sess-1",
          profileId: "default-v1",
          status: "ACTIVE",
          startedAt: "2026-08-01T11:00:00.000Z",
          lastActivityAt: "2026-08-01T11:30:00.000Z",
          viewerConnected: true,
          agentAttached: false,
          runtimeId: "42",
          source: "supervisor",
        },
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fail closed on Nest non-OK (no silent local inventory)", async () => {
    configurePlugin();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1/auth/application/token")) {
          return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "supervisor unreachable" }), {
          status: 503,
        });
      }),
    );

    const result = await attemptPhantomLiveSessionsList({ db: {} as any });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("phantom_live_sessions_error");
      expect(result.status).toBe(503);
    }
  });

  it("coalesces concurrent + TTL-cached Nest inventory calls", async () => {
    configurePlugin();
    let nestHits = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/auth/application/token")) {
        return new Response(JSON.stringify({ accessToken: "app-token" }), { status: 200 });
      }
      if (url.includes("/browser-sessions/live")) {
        nestHits += 1;
        return new Response(
          JSON.stringify({ listedAt: "2026-08-01T12:00:00.000Z", sessions: [] }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const [a, b] = await Promise.all([
      attemptPhantomLiveSessionsList({ db: {} as any }),
      attemptPhantomLiveSessionsList({ db: {} as any }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(nestHits).toBe(1);

    const c = await attemptPhantomLiveSessionsList({ db: {} as any });
    expect(c.ok).toBe(true);
    expect(nestHits).toBe(1);
  });
});
