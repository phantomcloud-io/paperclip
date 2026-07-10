import type { IssueRecoveryActionKind } from "@paperclipai/shared";
import type { RecoveryDetailLevel } from "./recovery-detail-level";

/** Server-authored bodies we translate in founder mode (semantics unchanged server-side). */
export const SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY =
  "Paperclip needs a disposition before this issue can continue.";
export const SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY =
  "Paperclip could not resolve this issue's missing disposition automatically. The issue is blocked on a recovery owner.";

const PRESENTATION_TITLE_ALIASES: Record<string, { founder: string; operator: string }> = {
  "missing issue disposition": {
    founder: "The AI needs guidance on what to do next",
    operator: "Missing issue disposition",
  },
  "missing disposition recovery blocked": {
    founder: "We couldn't resolve this automatically",
    operator: "Missing disposition recovery blocked",
  },
};

export type RecoveryCardVisualState =
  | "needed"
  | "in_progress"
  | "observe_only"
  | "escalated"
  | "resolved";

const FOUNDER_STATE_LABEL: Record<RecoveryCardVisualState, string> = {
  needed: "ACTION NEEDED",
  in_progress: "WORKING ON IT",
  observe_only: "WATCHING",
  escalated: "NEEDS YOUR INPUT",
  resolved: "RESOLVED",
};

const FOUNDER_KIND_HEADLINE: Record<IssueRecoveryActionKind, string> = {
  missing_disposition:
    "This task finished, but the AI didn't choose what should happen next. Pick an action below.",
  stranded_assigned_issue:
    "The AI stopped working on this task unexpectedly. You can retry or choose how to continue.",
  workspace_validation:
    "Paperclip couldn't verify this task's workspace. Fix the workspace link before continuing.",
  configuration_validation:
    "Required setup is missing for this task. Add the missing configuration, then try again.",
  active_run_watchdog:
    "The active run has gone quiet. Paperclip is watching and will step in if needed.",
  issue_graph_liveness:
    "This task lost its next step. Choose how you'd like to continue.",
};

const FOUNDER_SYSTEM_NOTICE_BODY: Record<string, string> = {
  [SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY]:
    "The AI finished a work session but didn't update the task status. Choose what should happen next using the options on this task.",
  [SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY]:
    "Paperclip tried once to fix this automatically and still needs a human decision. Use the recovery card below to choose the next step.",
};

const FOUNDER_SYSTEM_NOTICE_WHY: Record<string, string> = {
  [SUCCESSFUL_RUN_HANDOFF_REQUIRED_BODY]:
    "This occasionally happens when an agent completes work in chat but doesn't mark the task complete, blocked, or ready for review.",
  [SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_BODY]:
    "The automatic retry also finished without recording a valid task status.",
};

function normalizeTitle(title: string) {
  return title.trim().toLowerCase();
}

export function presentationTitleForDetailLevel(
  title: string | null | undefined,
  detailLevel: RecoveryDetailLevel,
): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const mapped = PRESENTATION_TITLE_ALIASES[normalizeTitle(trimmed)];
  if (!mapped) return trimmed;
  return detailLevel === "operator" ? mapped.operator : mapped.founder;
}

export function systemNoticeBodyForDetailLevel(
  body: string,
  detailLevel: RecoveryDetailLevel,
): string {
  if (detailLevel === "operator") return body;
  return FOUNDER_SYSTEM_NOTICE_BODY[body.trim()] ?? body;
}

export function systemNoticeWhyForDetailLevel(
  body: string,
  detailLevel: RecoveryDetailLevel,
): string | null {
  if (detailLevel === "operator") return null;
  return FOUNDER_SYSTEM_NOTICE_WHY[body.trim()] ?? null;
}

export function recoveryCardStateLabel(
  cardState: RecoveryCardVisualState,
  operatorLabel: string,
  detailLevel: RecoveryDetailLevel,
): string {
  if (detailLevel === "operator") return operatorLabel;
  return FOUNDER_STATE_LABEL[cardState] ?? operatorLabel;
}

export function recoveryKindHeadline(
  kind: IssueRecoveryActionKind,
  operatorHeadline: string,
  detailLevel: RecoveryDetailLevel,
): string {
  if (detailLevel === "operator") return operatorHeadline;
  return FOUNDER_KIND_HEADLINE[kind] ?? operatorHeadline;
}

export function recoveryDetailsToggleLabel(detailLevel: RecoveryDetailLevel): string {
  return detailLevel === "operator" ? "Details" : "Technical details";
}

export function showRecoveryKindChip(detailLevel: RecoveryDetailLevel): boolean {
  return detailLevel === "operator";
}

export function showRecoveryTechnicalMetadata(detailLevel: RecoveryDetailLevel): boolean {
  return detailLevel === "operator";
}
