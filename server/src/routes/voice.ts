import { Router } from "express";
import multer from "multer";
import type { Db } from "@paperclipai/db";
import { resolveLlmFunding } from "../services/llm-funding.js";
import {
  PhantomTranscriptionError,
  transcribeViaPhantom,
} from "../services/phantom-transcription.js";
import {
  MAX_SPEAK_TEXT_CHARS,
  PhantomSpeechError,
  speakViaPhantom,
} from "../services/phantom-speech.js";
import { assertCompanyAccess } from "./authz.js";

/** Generous for a spoken question — even a few minutes of voice at typical
 * mobile recording bitrates lands well under this. */
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1 },
});

/**
 * Voice for the mobile conversation loop (listen → think → speak).
 *
 * SPEECH_FUNDING_MVP = always platform
 * - STT + TTS always go through Phantom platform credentials
 * - Chat funding (resolveLlmFunding / Connect Provider) is unchanged and does
 *   NOT switch speech to BYOK
 * - Block only when platform speech cannot run (Phantom plugin not configured)
 * - Company Whisper / PlatformLlmCredential plaintext are never used here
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

    // Optional ledger hint only — never gate conversation STT on chat funding.
    const funding = await resolveLlmFunding(db, companyId);
    const platformFundingReason =
      funding.fundingMode === "platform_funded" ? funding.platformFundingReason : undefined;

    try {
      const result = await transcribeViaPhantom({
        db,
        companyId,
        platformFundingReason,
        audioBuffer: file.buffer,
        mimeType: file.mimetype,
        filename: file.originalname,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof PhantomTranscriptionError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      res.status(502).json({ error: "Transcription failed", code: "TRANSCRIBE_FAILED" });
    }
  });

  /**
   * POST /companies/:companyId/voice/speak
   * Body: { text: string, voice?: string }
   * Returns: audio/mpeg binary (OpenAI TTS via Phantom platform path).
   */
  router.post("/companies/:companyId/voice/speak", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) {
      res.status(400).json({ error: "Missing text", code: "TEXT_REQUIRED" });
      return;
    }
    if (text.length > MAX_SPEAK_TEXT_CHARS) {
      res.status(422).json({
        error: `Text exceeds ${MAX_SPEAK_TEXT_CHARS} characters`,
        code: "TEXT_TOO_LONG",
      });
      return;
    }

    const voice =
      typeof req.body?.voice === "string" && req.body.voice.trim()
        ? req.body.voice.trim()
        : undefined;

    try {
      const result = await speakViaPhantom({
        db,
        companyId,
        text,
        voice,
      });
      res.setHeader("Content-Type", result.contentType);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).send(result.audio);
    } catch (err) {
      if (err instanceof PhantomSpeechError) {
        res.status(err.httpStatus).json({ error: err.message, code: err.code });
        return;
      }
      res.status(502).json({ error: "Speech synthesis failed", code: "SPEAK_FAILED" });
    }
  });

  return router;
}
