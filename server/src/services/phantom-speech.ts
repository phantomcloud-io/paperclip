import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";
import { SPEECH_FUNDING_MVP } from "./speech-funding-mvp.js";

export { SPEECH_FUNDING_MVP };

/** Proxy default OpenAI TTS voice until a picker ships. */
export const DEFAULT_SPEECH_VOICE = "nova";
export const DEFAULT_SPEECH_MODEL = "gpt-4o-mini-tts";

/** OpenAI TTS input limit; reject earlier with a clear 400. */
export const MAX_SPEAK_TEXT_CHARS = 4096;

export class PhantomSpeechError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = "PhantomSpeechError";
  }
}

export type PhantomSpeakInput = {
  db: Db;
  companyId: string;
  text: string;
  voice?: string;
  model?: string;
};

export type PhantomSpeakResult = {
  audio: Buffer;
  contentType: string;
};

async function resolveCompanyNameFromDb(db: Db, companyId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.name?.trim() || undefined;
}

/**
 * Platform-funded TTS via Phantom POST /v1/speech.
 * Returns mpeg (or upstream audio) bytes for the mobile client to play.
 *
 * Requires a sibling Phantom speech endpoint that honors speechFunding=platform
 * even when the tenant has a BYOK model-provider policy (chat funding unchanged).
 */
export async function speakViaPhantom(input: PhantomSpeakInput): Promise<PhantomSpeakResult> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    throw new PhantomSpeechError(
      "PLATFORM_CREDENTIAL_MISSING",
      "Included AI speech is not configured.",
      502,
    );
  }

  const token = await authenticatePhantomApplicationClient(config);
  const baseUrl = phantomApiBaseUrl(config);
  const tenantName = await resolveCompanyNameFromDb(input.db, input.companyId);
  const voice = input.voice?.trim() || DEFAULT_SPEECH_VOICE;
  const model = input.model?.trim() || DEFAULT_SPEECH_MODEL;

  const upstream = await fetch(`${baseUrl}/v1/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "audio/mpeg, application/octet-stream, application/json",
      "Content-Type": "application/json",
      "X-Phantom-Source": "paperclip-voice",
    },
    body: JSON.stringify({
      applicationId: config.applicationClientId,
      tenantId: input.companyId,
      ...(tenantName ? { tenantName } : {}),
      // SPEECH_FUNDING_MVP — always platform; ignore chat BYOK
      speechFunding: SPEECH_FUNDING_MVP,
      text: input.text,
      voice,
      model,
    }),
  });

  const contentType = upstream.headers.get("content-type") ?? "";

  if (!upstream.ok) {
    let body: { error?: string; message?: string } = {};
    if (contentType.includes("application/json")) {
      try {
        body = (await upstream.json()) as typeof body;
      } catch {
        body = {};
      }
    } else {
      const detail = await upstream.text().catch(() => "");
      body = { message: detail.slice(0, 300) };
    }

    const errorCode = typeof body.error === "string" ? body.error : "";
    const detail = typeof body.message === "string" ? body.message : "";

    if (errorCode === "trial_exhausted") {
      throw new PhantomSpeechError(
        "TRIAL_BUDGET_EXHAUSTED",
        "Your trial AI budget is used up.",
        402,
      );
    }
    if (
      errorCode === "platform_credential_missing" ||
      errorCode === "PLATFORM_PROVIDER_NOT_CONFIGURED"
    ) {
      throw new PhantomSpeechError(
        "PLATFORM_CREDENTIAL_MISSING",
        "Included AI speech is not configured.",
        502,
      );
    }
    if (errorCode === "customer_byok") {
      // Phantom speech must allow platform TTS under BYOK; surface as unavailable until then.
      throw new PhantomSpeechError(
        "SPEECH_PLATFORM_BLOCKED",
        "Voice reply is temporarily unavailable.",
        502,
      );
    }
    if (errorCode === "speak_failed" || errorCode === "tts_failed") {
      // Preserve OpenAI/provider detail so mobile dogfood can see the real fail reason.
      throw new PhantomSpeechError(
        "SPEAK_FAILED",
        detail.trim() || "Speech synthesis failed",
        502,
      );
    }
    throw new PhantomSpeechError(
      "SPEAK_FAILED",
      detail || "Speech synthesis failed",
      upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502,
    );
  }

  const audio = Buffer.from(await upstream.arrayBuffer());
  if (!audio.length) {
    throw new PhantomSpeechError("SPEAK_FAILED", "Speech synthesis returned empty audio", 502);
  }

  const resolvedType = contentType.split(";")[0]?.trim() || "audio/mpeg";
  // Prefer audio/*; if Phantom mistakenly returns JSON success, fail closed.
  if (resolvedType.includes("json")) {
    throw new PhantomSpeechError("SPEAK_FAILED", "Speech synthesis returned unexpected payload", 502);
  }

  return {
    audio,
    contentType: resolvedType.startsWith("audio/") ? resolvedType : "audio/mpeg",
  };
}
