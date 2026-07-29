import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import type { PlatformFundingReason } from "./llm-funding.js";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";

export class PhantomTranscriptionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = "PhantomTranscriptionError";
  }
}

export type PhantomTranscribeInput = {
  db: Db;
  companyId: string;
  platformFundingReason: PlatformFundingReason;
  audioBuffer: Buffer;
  mimeType: string;
  filename: string;
  model?: string;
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
 * Platform-funded Whisper STT via Phantom /v1/transcription.
 * Phantom holds the platform OpenAI key — Paperclip never sees plaintext.
 */
export async function transcribeViaPhantom(input: PhantomTranscribeInput): Promise<{ text: string }> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    throw new PhantomTranscriptionError(
      "PLATFORM_CREDENTIAL_MISSING",
      "Included AI transcription is not configured.",
      502,
    );
  }

  const token = await authenticatePhantomApplicationClient(config);
  const baseUrl = phantomApiBaseUrl(config);
  const tenantName = await resolveCompanyNameFromDb(input.db, input.companyId);

  const form = new FormData();
  form.append(
    "audio",
    new Blob([new Uint8Array(input.audioBuffer)], { type: input.mimeType || "audio/m4a" }),
    input.filename || "audio.m4a",
  );
  form.append("applicationId", config.applicationClientId);
  form.append("tenantId", input.companyId);
  if (tenantName) form.append("tenantName", tenantName);
  form.append("platformFundingReason", input.platformFundingReason);
  form.append("model", input.model?.trim() || "whisper-1");

  const upstream = await fetch(`${baseUrl}/v1/transcription`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "X-Phantom-Source": "paperclip-voice",
    },
    body: form,
  });

  let body: { error?: string; message?: string; text?: string } = {};
  try {
    body = (await upstream.json()) as typeof body;
  } catch {
    body = {};
  }

  const errorCode = typeof body.error === "string" ? body.error : "";
  const detail = typeof body.message === "string" ? body.message : "";

  if (!upstream.ok) {
    if (errorCode === "trial_exhausted") {
      throw new PhantomTranscriptionError(
        "TRIAL_BUDGET_EXHAUSTED",
        "Your trial AI budget is used up.",
        402,
      );
    }
    if (errorCode === "platform_credential_missing") {
      throw new PhantomTranscriptionError(
        "PLATFORM_CREDENTIAL_MISSING",
        "Included AI transcription is not configured.",
        502,
      );
    }
    if (errorCode === "customer_byok") {
      throw new PhantomTranscriptionError(
        "OPENAI_REQUIRED",
        "Connect OpenAI under Connect Provider to use voice input.",
        422,
      );
    }
    if (errorCode === "transcribe_failed") {
      throw new PhantomTranscriptionError(
        "TRANSCRIBE_FAILED",
        "Transcription failed",
        502,
      );
    }
    throw new PhantomTranscriptionError(
      "TRANSCRIBE_FAILED",
      detail || "Transcription failed",
      upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502,
    );
  }

  return { text: (body.text ?? "").trim() };
}
