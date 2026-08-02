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
  PhantomTranscriptionError,
  transcribeViaPhantom,
} from "../services/phantom-transcription.js";

describe("transcribeViaPhantom", () => {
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

  it("uses applicationClientId as applicationId in multipart body", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ text: "hello" }),
    });
    global.fetch = fetchMock;

    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ name: "BENA" }]),
          }),
        }),
      }),
    };

    await transcribeViaPhantom({
      db: db as never,
      companyId: "672d8f2e-818f-4dc6-be40-5a1a0972891c",
      platformFundingReason: "creator",
      audioBuffer: Buffer.from("audio"),
      mimeType: "audio/m4a",
      filename: "clip.m4a",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://phantom.example/v1/transcription",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer token-abc",
        }),
      }),
    );
    const body = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("applicationId")).toBe("paperclip-proxy");
    expect(body.get("tenantId")).toBe("672d8f2e-818f-4dc6-be40-5a1a0972891c");
    expect(body.get("platformFundingReason")).toBe("creator");
    expect(body.get("speechFunding")).toBe("platform");
    expect(body.get("language")).toBe("en");
  });

  it("always sends speechFunding=platform without requiring platformFundingReason", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ text: "hi" }),
    });
    global.fetch = fetchMock;

    await transcribeViaPhantom({
      db: {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as never,
      companyId: "c1",
      audioBuffer: Buffer.from("audio"),
      mimeType: "audio/m4a",
      filename: "clip.m4a",
    });

    const body = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("speechFunding")).toBe("platform");
    expect(body.get("platformFundingReason")).toBeNull();
  });

  it("maps customer_byok to SPEECH_PLATFORM_BLOCKED for MVP speech path", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      json: async () => ({ error: "customer_byok", message: "BYOK" }),
    });

    await expect(
      transcribeViaPhantom({
        db: {
          select: vi.fn().mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([]),
              }),
            }),
          }),
        } as never,
        companyId: "c1",
        audioBuffer: Buffer.from("x"),
        mimeType: "audio/m4a",
        filename: "a.m4a",
      }),
    ).rejects.toMatchObject({ code: "SPEECH_PLATFORM_BLOCKED", httpStatus: 502 });
  });

  it("maps trial_exhausted to TRIAL_BUDGET_EXHAUSTED", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ error: "trial_exhausted", message: "spent" }),
    });

    await expect(
      transcribeViaPhantom({
        db: {
          select: vi.fn().mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([]),
              }),
            }),
          }),
        } as never,
        companyId: "c1",
        platformFundingReason: "trial",
        audioBuffer: Buffer.from("x"),
        mimeType: "audio/m4a",
        filename: "a.m4a",
      }),
    ).rejects.toMatchObject({ code: "TRIAL_BUDGET_EXHAUSTED", httpStatus: 402 });
  });

  it("throws when phantom plugin is not configured", async () => {
    mocks.isPhantomConfigReady.mockReturnValue(false);
    mocks.readPhantomPluginConfig.mockResolvedValue(null);

    await expect(
      transcribeViaPhantom({
        db: {} as never,
        companyId: "c1",
        platformFundingReason: "creator",
        audioBuffer: Buffer.from("x"),
        mimeType: "audio/m4a",
        filename: "a.m4a",
      }),
    ).rejects.toBeInstanceOf(PhantomTranscriptionError);
  });
});
