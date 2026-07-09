/** Admin/board override to execute against a blocked issue. */
export function readForceExecuteFlag(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (contextSnapshot?.forceExecute === true) return true;
  if (payload?.forceExecute === true) return true;
  return false;
}

export function shouldBlockBillableExecutionForIssue(input: {
  issueStatus: string | null | undefined;
  forceExecute: boolean;
}): boolean {
  return input.issueStatus === "blocked" && !input.forceExecute;
}

export function issueBlockedExecutionMessage(issueId: string): string {
  return `Issue ${issueId} is blocked; execution was not started`;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readIssueIdFromWakeContext(context: Record<string, unknown>): string | null {
  const paperclipWake = context.paperclipWake;
  const wakeIssueId =
    paperclipWake != null &&
    typeof paperclipWake === "object" &&
    !Array.isArray(paperclipWake) &&
    typeof (paperclipWake as { issue?: { id?: unknown } }).issue?.id === "string"
      ? readNonEmptyString((paperclipWake as { issue: { id: string } }).issue.id)
      : null;

  return (
    readNonEmptyString(context.issueId) ??
    readNonEmptyString(context.taskId) ??
    wakeIssueId
  );
}
