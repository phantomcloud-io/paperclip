import type { RoomRecommendationPayload } from "@paperclipai/shared";

/** Room-scoped project focus after organization_change Accept. */
export type RoomWorkingContext = {
  projectId?: string;
  setAt: string;
  sourceMessageId?: string;
};

const WORKING_CONTEXT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function readWorkingContext(
  metadata: Record<string, unknown> | null | undefined,
): RoomWorkingContext | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata.workingContext;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const setAt = typeof row.setAt === "string" ? row.setAt.trim() : "";
  if (!setAt) return null;
  return {
    projectId: typeof row.projectId === "string" ? row.projectId.trim() || undefined : undefined,
    setAt,
    sourceMessageId:
      typeof row.sourceMessageId === "string" ? row.sourceMessageId.trim() || undefined : undefined,
  };
}

export function writeWorkingContext(
  metadata: Record<string, unknown> | null | undefined,
  context: RoomWorkingContext,
): Record<string, unknown> {
  return {
    ...(metadata && typeof metadata === "object" ? metadata : {}),
    workingContext: context,
  };
}

export function isWorkingContextFresh(context: RoomWorkingContext | null | undefined): boolean {
  if (!context?.projectId?.trim()) return false;
  const setAtMs = Date.parse(context.setAt);
  if (Number.isNaN(setAtMs)) return false;
  return Date.now() - setAtMs <= WORKING_CONTEXT_TTL_MS;
}

/**
 * Fresh Working Context project id when present — sync, no Personal fallback.
 * Prefer resolveTurnHomeProject for turn roots that need Personal default.
 */
export function resolveFreshWorkingContextProjectId(
  roomMetadata: Record<string, unknown> | null | undefined,
): string | null {
  const context = readWorkingContext(roomMetadata);
  if (!isWorkingContextFresh(context)) return null;
  return context?.projectId?.trim() || null;
}

/** Use room focus project when a task recommendation omits projectName. */
export function resolveProjectIdFromWorkingContext(
  recommendation: Pick<RoomRecommendationPayload, "projectName">,
  roomMetadata: Record<string, unknown> | null | undefined,
): string | null {
  if (recommendation.projectName?.trim()) return null;
  return resolveFreshWorkingContextProjectId(roomMetadata);
}

/** Prompt block so the facilitator keeps follow-up work in the focused project. */
export function formatWorkingContextForPrompt(input: {
  projectId: string;
  projectName?: string | null;
}): string {
  const name = input.projectName?.trim() || input.projectId;
  return [
    "Working Context (authoritative — current focus for this room):",
    `- Current project: ${name}`,
    `- projectId: ${input.projectId}`,
    "- Prefer this project for new task recommendations (set projectName to match) unless the founder clearly switched topics.",
    "- Do not ask where work belongs if this home still fits.",
  ].join("\n");
}
