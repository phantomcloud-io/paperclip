import { Router } from "express";
import multer from "multer";
import type { Db } from "@paperclipai/db";
import { modelProviderService } from "../services/model-providers.js";
import { assertCompanyAccess } from "./authz.js";

/** Generous for a spoken question — even a few minutes of voice at typical
 * mobile recording bitrates lands well under this. */
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1 },
});

/**
 * Voice input for the mobile app's "ask the CEO" mic: uploads a recorded
 * clip, transcribes it via the company's own connected OpenAI key (Whisper
 * is OpenAI-only regardless of which provider the company uses for chat),
 * and returns the text. The client feeds that text into the existing
 * board-chat/facilitator-stream flow — this route only transcribes.
 *
 * BYOK: the audio is sent to OpenAI using the company's own stored key,
 * the same way chat completions already are — never a Paperclip-funded key.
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

    const resolved = await modelProviderService(db).resolveConnectedProvider(companyId, "openai");
    if (!resolved) {
      res.status(422).json({
        error: "Connect OpenAI in Company Settings to use voice input.",
        code: "OPENAI_REQUIRED",
      });
      return;
    }

    try {
      const form = new FormData();
      form.append(
        "file",
        new Blob([new Uint8Array(file.buffer)], { type: file.mimetype || "audio/m4a" }),
        file.originalname || "audio.m4a",
      );
      form.append("model", "whisper-1");

      const upstream = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${resolved.apiKey}` },
        body: form,
      });
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => "");
        res.status(502).json({
          error: "Transcription failed",
          code: "TRANSCRIBE_FAILED",
          detail: detail.slice(0, 300),
        });
        return;
      }
      const data = (await upstream.json()) as { text?: string };
      res.json({ text: (data.text ?? "").trim() });
    } catch {
      res.status(502).json({ error: "Transcription failed", code: "TRANSCRIBE_FAILED" });
    }
  });

  return router;
}
