import {
  computeHeartbeatDurationMs,
  incrementGovernanceEvent,
  recordHeartbeatDuration,
} from "../metrics/cogs-metrics.js";
import type { heartbeatRuns } from "@paperclipai/db";

function readWakeReason(contextSnapshot: Record<string, unknown> | null): string {
  if (!contextSnapshot || typeof contextSnapshot !== "object") return "unknown";
  const wakeReason = contextSnapshot.wakeReason;
  return typeof wakeReason === "string" && wakeReason.trim().length > 0 ? wakeReason : "unknown";
}

export function recordTerminalHeartbeatRunCogsMetric(
  run: typeof heartbeatRuns.$inferSelect,
) {
  const durationMs = computeHeartbeatDurationMs({
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    createdAt: run.createdAt,
    contextSnapshot:
      run.contextSnapshot && typeof run.contextSnapshot === "object"
        ? (run.contextSnapshot as Record<string, unknown>)
        : null,
  });
  if (durationMs === null) return;

  recordHeartbeatDuration({
    companyId: run.companyId,
    agentId: run.agentId,
    wakeReason: readWakeReason(
      run.contextSnapshot && typeof run.contextSnapshot === "object"
        ? (run.contextSnapshot as Record<string, unknown>)
        : null,
    ),
    durationMs,
  });
}

export function recordApprovalGovernanceEvent(companyId: string) {
  incrementGovernanceEvent({ companyId, eventType: "approval" });
}

export function recordInteractionGovernanceEvent(input: {
  companyId: string;
  kind: string;
}) {
  incrementGovernanceEvent({
    companyId: input.companyId,
    eventType:
      input.kind === "request_confirmation" || input.kind === "request_checkbox_confirmation"
        ? "board_confirmation"
        : "interaction",
  });
}

export function recordExecutionStageGovernanceEvent(companyId: string) {
  incrementGovernanceEvent({ companyId, eventType: "execution_stage" });
}
