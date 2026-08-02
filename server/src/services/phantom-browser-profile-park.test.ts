import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { attemptPhantomBrowserProfilePark } from "./phantom-browser-profile-park.js";

vi.mock("./phantom-application-auth.js", () => ({
  readPhantomPluginConfig: vi.fn(),
  isPhantomConfigReady: vi.fn(),
  authenticatePhantomApplicationClient: vi.fn(),
  phantomApiBaseUrl: vi.fn(),
}));

import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";

describe("attemptPhantomBrowserProfilePark", () => {
  const fetchMock = vi.fn();
  const prevFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.mocked(readPhantomPluginConfig).mockResolvedValue({} as any);
    vi.mocked(isPhantomConfigReady).mockReturnValue(true);
    vi.mocked(authenticatePhantomApplicationClient).mockResolvedValue("app-jwt");
    vi.mocked(phantomApiBaseUrl).mockReturnValue("https://phantom.example.com");
  });

  afterEach(() => {
    globalThis.fetch = prevFetch;
  });

  it("skips when Phantom is not configured", async () => {
    vi.mocked(isPhantomConfigReady).mockReturnValue(false);
    const out = await attemptPhantomBrowserProfilePark({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(out).toEqual({ ok: false, reason: "phantom_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("POSTs Nest park and maps parked + generationId", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        profileId: "default-v1",
        customerId: 6,
        parked: true,
        supervisorSessionStopped: true,
        supervisorStopNotNeeded: false,
        persistenceMode: "profile_v1",
        generationId: "gen-1",
        blobStorageTargetId: 1,
      }),
    });

    const out = await attemptPhantomBrowserProfilePark({
      db: {} as any,
      profileId: "default-v1",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://phantom.example.com/v1/browser-profiles/default-v1/park",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer app-jwt",
        }),
      }),
    );
    expect(out).toEqual({
      ok: true,
      profileId: "default-v1",
      customerId: 6,
      parked: true,
      supervisorSessionStopped: true,
      supervisorStopNotNeeded: false,
      persistenceMode: "profile_v1",
      generationId: "gen-1",
      blobStorageTargetId: 1,
    });
  });

  it("maps Nest HTTP errors", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ code: "BROWSER_PROFILE_REVOKED" }),
    });
    const out = await attemptPhantomBrowserProfilePark({
      db: {} as any,
      profileId: "default-v1",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.reason).toBe("phantom_park_error");
      expect(out.status).toBe(403);
    }
  });
});
