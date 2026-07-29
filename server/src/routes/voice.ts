import { Router } from "express";
import multer from "multer";
import type { Db } from "@paperclipai/db";
import { modelProviderService } from "../services/model-providers.js";
import { resolveLlmFunding } from "../services/llm-funding.js";
import {
  PhantomTranscriptionError,
  transcribeViaPhantom,
} from "../services/phantom-transcription.js";
import { assertCompanyAccess } from "./authz.js";

/** Generous for a spoken question — even a few minutes of voice at typical
 * mobile recording bitrates lands well under this. */
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1 },
});

async function transcribeWithCompanyOpenAi(
  file: { buffer: Buffer; mimetype: string; originalname: string },
  apiKey: string,
): Promise<{ text: string }> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || "audio/m4a" }),
    file.originalname || "audio.m4a",
  );
  form.append("model", "whisper-1");

  const upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    throw new PhantomTranscriptionError(
      "TRANSCRIBE_FAILED",
      detail.slice(0, 300) || "Transcription failed",
      502,
    );
  }
  const data = (await upstream.json()) as { text?: string };
  return { text: (data.text ?? "").trim() };
}

/**
 * Voice input for the mobile app's conference-room mic: uploads a recorded
 * clip, transcribes via derived LLM funding (M2/M4):
 *
 * - platform_funded (trial/Creator) → Phantom /v1/transcription (platform OpenAI)
 * - customer_byok → company OpenAI Whisper when connected
 * - blocked → BYOK_REQUIRED or TRIAL_BUDGET_EXHAUSTED
 *
 * Anthropic-only BYOK returns OPENAI_REQUIRED (Whisper is OpenAI-only).
 */
export function voiceRoutes(db: Db) {
  const router = Router();

  router.post("/companies/:companyId/voice/transcribe", async (req, res) => {
    try {
      await new Promise<void>((resolve, reject) => {
        upload.single("audio")(req, res, (err: unknown) => {
          if (err) reject(err);
          else resolve();
        });
      });
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof multer.MulterError) {
        res.status(422).json({ error: `Audio exceeds ${MAX_AUDIO_BYTES} bytes`, code: "AUDIO_TOO_LARGE" });
        return;
      }
      throw err;
    }
    if (res.headersSent) return;

    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const file = (req as import("express").Request & {
      file?: { buffer: Buffer; mimetype: string; originalname: string };
    }).file;
    if (!file) {
      res.status(400).json({ error: "Missing audio field 'audio'" });
      return;
    }

    const funding = await resolveLlmFunding(db, companyId);

    if (funding.fundingMode === "blocked") {
      if (funding.code === "TRIAL_BUDGET_EXHAUSTED") {
        res.status(402).json({
          error: "Your trial AI budget is used up. Connect a provider or upgrade to keep talking.",
          code: "TRIAL_BUDGET_EXHAUSTED",
        });
        return;
      }
      res.status(422).json({
        error: "Connect a provider under Connect Provider to use voice input.",
        code: "BYOK_REQUIRED",
      });
      return;
    }

    try {
      if (funding.fundingMode === "platform_funded") {
        const result = await transcribeViaPhantom({
          db,
          companyId,
          platformFundingReason: funding.platformFundingReason,
          audioBuffer: file.buffer,
          mimeType: file.mimetype,
          filename: file.originalname,
        });
        res.json(result);
        return;
      }

      const resolved = await modelProviderService(db).resolveConnectedProvider(companyId, "openai");
      if (!resolved) {
        res.status(422).json({
          error: "Connect OpenAI under Connect Provider to use voice input.",
          code: "OPENAI_REQUIRED",
        });
        return;
      }

      const result = await transcribeWithCompanyOpenAi(file, resolved.apiKey);
      res.json(result);
    } catch (err) {
      if (err instanceof PhantomTranscriptionError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      res.status(502).json({ error: "Transcription failed", code: "TRANSCRIBE_FAILED" });
    }
  });

  return router;
}
