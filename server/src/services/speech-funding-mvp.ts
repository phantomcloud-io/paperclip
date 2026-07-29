/**
 * SPEECH_FUNDING_MVP = always platform
 *
 * Conversation STT + TTS always use Phantom → PlatformLlmCredential(openai).
 * Connect Provider keys do NOT switch speech to BYOK (chat funding L1 unchanged).
 * Revisit when a Stripe speech SKU / included-minutes meter exists.
 */
export const SPEECH_FUNDING_MVP = "platform" as const;
