import { and, eq, or } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import { readIssueIdFromWakeContext } from "./execution-safety.js";

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

type HeartbeatRunRow = {
  id: string;
  contextSnapshot: unknown;
};

/** Resolve issue/project attribution for ledger ingest on a heartbeat run. */
export async function resolveLedgerScopeForRun(
  db: Db,
  companyId: string,
  run: HeartbeatRunRow,
) {
  const context = parseObject(run.contextSnapshot);
  const contextIssueId = readIssueIdFromWakeContext(context);
  const contextProjectId = readNonEmptyString(context.projectId);

  if (!contextIssueId) {
    const linkedIssue = await db
      .select({
        id: issues.id,
        projectId: issues.projectId,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          or(eq(issues.executionRunId, run.id), eq(issues.checkoutRunId, run.id)),
        ),
      )
      .then((rows) => rows[0] ?? null);

    return {
      issueId: linkedIssue?.id ?? null,
      projectId: linkedIssue?.projectId ?? contextProjectId,
    };
  }

  const issue = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
    })
    .from(issues)
    .where(and(eq(issues.id, contextIssueId), eq(issues.companyId, companyId)))
    .then((rows) => rows[0] ?? null);

  return {
    issueId: issue?.id ?? contextIssueId,
    projectId: issue?.projectId ?? contextProjectId,
  };
}
