import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  readPhantomPluginConfig: vi.fn(),
  authenticatePhantomApplicationClient: vi.fn(),
  isPhantomConfigReady: vi.fn(),
}));

vi.mock("../services/phantom-application-auth.js", () => ({
  readPhantomPluginConfig: mocks.readPhantomPluginConfig,
  authenticatePhantomApplicationClient: mocks.authenticatePhantomApplicationClient,
  isPhantomConfigReady: mocks.isPhantomConfigReady,
  phantomApiBaseUrl: (config: { phantomApiUrl: string }) =>
    config.phantomApiUrl.replace(/\/+$/, ""),
}));

import {
  PhantomSpeechError,
  speakViaPhantom,
  SPEECH_FUNDING_MVP,
} from "../services/phantom-speech.js";

function dbStub(name?: string) {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(name ? [{ name }] : []),
        }),
      }),
    }),
  };
}

describe("speakViaPhantom", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isPhantomConfigReady.mockReturnValue(true);
    mocks.readPhantomPluginConfig.mockResolvedValue({
      phantomApiUrl: "https://phantom.example",
      applicationClientId: "paperclip-proxy",
      applicationClientSecret: "secret",
    });
    mocks.authenticatePhantomApplicationClient.mockResolvedValue("token-abc");
  });

  it("POSTs /v1/speech with speechFunding=platform and applicationClientId", async () => {
    const audioBytes = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === "content-type" ? "audio/mpeg" : null),
      },
      arrayBuffer: async () => audioBytes.buffer.slice(
        audioBytes.byteOffset,
        audioBytes.byteOffset + audioBytes.byteLength,
      ),
    });
    global.fetch = fetchMock;

    const result = await speakViaPhantom({
      db: dbStub("BENA") as never,
      companyId: "672d8f2e-818f-4dc6-be40-5a1a0972891c",
      text: "Hello from Proxy",
      voice: "nova",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://phantom.example/v1/speech",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer token-abc",
          "Content-Type": "application/json",
        }),
      }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body).toMatchObject({
      applicationId: "paperclip-proxy",
      tenantId: "672d8f2e-818f-4dc6-be40-5a1a0972891c",
      tenantName: "BENA",
      speechFunding: SPEECH_FUNDING_MVP,
      text: "Hello from Proxy",
      voice: "nova",
      model: "gpt-4o-mini-tts",
    });
    expect(result.contentType).toBe("audio/mpeg");
    expect(Buffer.compare(result.audio, audioBytes)).toBe(0);
  });

  it("throws when phantom plugin is not configured", async () => {
    mocks.isPhantomConfigReady.mockReturnValue(false);
    mocks.readPhantomPluginConfig.mockResolvedValue(null);

    await expect(
      speakViaPhantom({
        db: {} as never,
        companyId: "c1",
        text: "hi",
      }),
    ).rejects.toBeInstanceOf(PhantomSpeechError);
  });

  it("maps customer_byok to SPEECH_PLATFORM_BLOCKED (Phantom must allow platform speech)", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      headers: {
        get: () => "application/json",
      },
      json: async () => ({ error: "customer_byok", message: "BYOK policy" }),
    });

    await expect(
      speakViaPhantom({
        db: dbStub() as never,
        companyId: "c1",
        text: "hi",
      }),
    ).rejects.toMatchObject({ code: "SPEECH_PLATFORM_BLOCKED", httpStatus: 502 });
  });
});
