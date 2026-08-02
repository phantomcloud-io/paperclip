import type { RoomRecommendationKind, RoomRecommendationPayload } from "./conference-room-recommendations.js";

export const CONVERSATION_MODES = [
  "discussion",
  "brainstorm",
  "decision",
  "incident",
  "review",
] as const;

export type ConversationMode = (typeof CONVERSATION_MODES)[number];

/** Modes shipped in v1 — others reserved for later rollout. */
export const V1_CONVERSATION_MODES = ["discussion", "brainstorm"] as const;

export type V1ConversationMode = (typeof V1_CONVERSATION_MODES)[number];

export function isConversationMode(value: string): value is ConversationMode {
  return (CONVERSATION_MODES as readonly string[]).includes(value);
}

export function isV1ConversationMode(value: string): value is V1ConversationMode {
  return (V1_CONVERSATION_MODES as readonly string[]).includes(value);
}

export function conversationModeLabel(mode: ConversationMode | string): string {
  switch (mode) {
    case "brainstorm":
      return "Brainstorm";
    case "decision":
      return "Decision";
    case "incident":
      return "Incident";
    case "review":
      return "Review";
    default:
      return "Discussion";
  }
}

export function conversationModeIcon(mode: ConversationMode | string): string {
  switch (mode) {
    case "brainstorm":
      return "💡";
    case "decision":
      return "✅";
    case "incident":
      return "🚨";
    case "review":
      return "📚";
    default:
      return "💬";
  }
}

export function isStructuralRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  return recommendation?.kind === "organization_change";
}

export function isExecutionRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  const kind = recommendation?.kind;
  if (kind === "organization_change") return false;
  return !kind || kind === "task" || kind === "staff_team";
}

export function isCaptureRecommendation(
  recommendation: Pick<RoomRecommendationPayload, "kind"> | null | undefined,
): boolean {
  const kind = recommendation?.kind;
  return kind === "knowledge_update" || kind === "brainstorm_summary";
}

export function filterRecommendationForMode(
  recommendation: RoomRecommendationPayload | null,
  mode: ConversationMode | string,
): RoomRecommendationPayload | null {
  if (!recommendation) return null;
  if (
    mode === "brainstorm" &&
    isExecutionRecommendation(recommendation) &&
    !isStructuralRecommendation(recommendation)
  ) {
    return null;
  }
  return recommendation;
}

export function recommendationKindLabel(
  kind: RoomRecommendationKind | undefined,
): string {
  if (kind === "knowledge_update") return "Knowledge update";
  if (kind === "brainstorm_summary") return "Brainstorm summary";
  if (kind === "staff_team") return "Team proposal";
  if (kind === "organization_change") return "";
  return "Recommendation";
}

export const END_BRAINSTORM_USER_MESSAGE =
  "End this brainstorm session and produce a structured Brainstorm Summary.";

/** Default brainstorm session length when entering brainstorm mode. */
export const BRAINSTORM_SESSION_DURATION_MS = 30 * 60 * 1000;

/** Extension window when operator clicks Extend (+15 minutes). */
export const BRAINSTORM_SESSION_EXTEND_MS = 15 * 60 * 1000;

/** Show extend control when remaining time falls below this threshold. */
export const BRAINSTORM_EXTEND_THRESHOLD_MS = 5 * 60 * 1000;

export function resolveBrainstormExpiresAtMs(
  modeExpiresAt: Date | string | null | undefined,
  modeStartedAt: Date | string | null | undefined,
): number | null {
  if (modeExpiresAt) {
    const expiresMs = new Date(modeExpiresAt).getTime();
    if (!Number.isNaN(expiresMs)) return expiresMs;
  }
  if (modeStartedAt) {
    const startedMs = new Date(modeStartedAt).getTime();
    if (!Number.isNaN(startedMs)) return startedMs + BRAINSTORM_SESSION_DURATION_MS;
  }
  return null;
}

export function formatBrainstormCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
