import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveLlmFunding: vi.fn(),
  transcribeViaPhantom: vi.fn(),
  speakViaPhantom: vi.fn(),
  assertCompanyAccess: vi.fn(),
}));

vi.mock("../services/llm-funding.js", () => ({
  resolveLlmFunding: mocks.resolveLlmFunding,
}));

vi.mock("../services/phantom-transcription.js", () => ({
  PhantomTranscriptionError: class PhantomTranscriptionError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly httpStatus: number,
    ) {
      super(message);
      this.name = "PhantomTranscriptionError";
    }
  },
  transcribeViaPhantom: mocks.transcribeViaPhantom,
}));

vi.mock("../services/phantom-speech.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/phantom-speech.js")>();
  return {
    ...actual,
    speakViaPhantom: mocks.speakViaPhantom,
  };
});

vi.mock("../routes/authz.js", () => ({
  assertCompanyAccess: mocks.assertCompanyAccess,
}));

import { voiceRoutes } from "../routes/voice.js";
import { errorHandler } from "../middleware/index.js";
import { PhantomTranscriptionError } from "../services/phantom-transcription.js";
import { PhantomSpeechError } from "../services/phantom-speech.js";

const COMPANY_ID = "672d8f2e-818f-4dc6-be40-5a1a0972891c";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [COMPANY_ID],
    } as never;
    next();
  });
  app.use("/api", voiceRoutes({} as never));
  app.use(errorHandler);
  return app;
}

describe("voice routes — SPEECH_FUNDING_MVP always platform", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertCompanyAccess.mockImplementation(() => undefined);
    mocks.resolveLlmFunding.mockResolvedValue({
      fundingMode: "customer_byok",
    });
    mocks.transcribeViaPhantom.mockResolvedValue({ text: "hello" });
    mocks.speakViaPhantom.mockResolvedValue({
      audio: Buffer.from([1, 2, 3, 4]),
      contentType: "audio/mpeg",
    });
  });

  describe("POST /voice/transcribe", () => {
    it("always calls Phantom even when chat funding is customer_byok", async () => {
      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/transcribe`)
        .attach("audio", Buffer.from("fake-audio"), {
          filename: "clip.m4a",
          contentType: "audio/m4a",
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ text: "hello" });
      expect(mocks.transcribeViaPhantom).toHaveBeenCalledTimes(1);
      expect(mocks.transcribeViaPhantom).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: COMPANY_ID,
          platformFundingReason: undefined,
        }),
      );
      // Chat BYOK must not require company Whisper / OpenAI connect for speech.
      expect(mocks.resolveLlmFunding).toHaveBeenCalled();
    });

    it("passes platformFundingReason hint when chat is platform_funded", async () => {
      mocks.resolveLlmFunding.mockResolvedValue({
        fundingMode: "platform_funded",
        platformFundingReason: "creator",
      });

      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/transcribe`)
        .attach("audio", Buffer.from("fake-audio"), {
          filename: "clip.m4a",
          contentType: "audio/m4a",
        });

      expect(res.status).toBe(200);
      expect(mocks.transcribeViaPhantom).toHaveBeenCalledWith(
        expect.objectContaining({
          platformFundingReason: "creator",
        }),
      );
    });

    it("still works when chat funding is blocked (BYOK_REQUIRED) — speech is platform", async () => {
      mocks.resolveLlmFunding.mockResolvedValue({
        fundingMode: "blocked",
        code: "BYOK_REQUIRED",
      });

      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/transcribe`)
        .attach("audio", Buffer.from("fake-audio"), {
          filename: "clip.m4a",
          contentType: "audio/m4a",
        });

      expect(res.status).toBe(200);
      expect(mocks.transcribeViaPhantom).toHaveBeenCalledTimes(1);
    });

    it("surfaces Phantom plugin-not-configured as PLATFORM_CREDENTIAL_MISSING", async () => {
      mocks.transcribeViaPhantom.mockRejectedValue(
        new PhantomTranscriptionError(
          "PLATFORM_CREDENTIAL_MISSING",
          "Included AI transcription is not configured.",
          502,
        ),
      );

      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/transcribe`)
        .attach("audio", Buffer.from("fake-audio"), {
          filename: "clip.m4a",
          contentType: "audio/m4a",
        });

      expect(res.status).toBe(502);
      expect(res.body.code).toBe("PLATFORM_CREDENTIAL_MISSING");
    });
  });

  describe("POST /voice/speak", () => {
    it("always calls speakViaPhantom and returns audio/mpeg binary", async () => {
      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/speak`)
        .send({ text: "What's on the plan today?", voice: "nova" })
        .buffer()
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => callback(null, Buffer.concat(chunks)));
        });

      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/audio\/mpeg/);
      expect(Buffer.isBuffer(res.body)).toBe(true);
      expect(Buffer.compare(res.body as Buffer, Buffer.from([1, 2, 3, 4]))).toBe(0);
      expect(mocks.speakViaPhantom).toHaveBeenCalledTimes(1);
      expect(mocks.speakViaPhantom).toHaveBeenCalledWith({
        db: expect.anything(),
        companyId: COMPANY_ID,
        text: "What's on the plan today?",
        voice: "nova",
      });
      // Speak never consults chat funding for gating.
      expect(mocks.resolveLlmFunding).not.toHaveBeenCalled();
    });

    it("rejects empty text", async () => {
      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/speak`)
        .send({ text: "   " });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("TEXT_REQUIRED");
      expect(mocks.speakViaPhantom).not.toHaveBeenCalled();
    });

    it("maps PhantomSpeechError to JSON error response", async () => {
      mocks.speakViaPhantom.mockRejectedValue(
        new PhantomSpeechError(
          "PLATFORM_CREDENTIAL_MISSING",
          "Included AI speech is not configured.",
          502,
        ),
      );

      const res = await request(createApp())
        .post(`/api/companies/${COMPANY_ID}/voice/speak`)
        .send({ text: "Hello" });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({
        error: "Included AI speech is not configured.",
        code: "PLATFORM_CREDENTIAL_MISSING",
      });
    });
  });
});
