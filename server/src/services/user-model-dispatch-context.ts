/**
 * S5: user-model wiring for the dispatch surface (v1). One call site in the
 * heartbeat task-markdown assembly feeds every dispatched runtime
 * (claude-local, acpx-local, hermes), so the rule cannot fork per adapter.
 *
 * v1 rule (founder decision, 2026-08-06): a dispatched agent receives person
 * context ONLY when the company has exactly one active human member and that
 * member is the subject. WHY: buildPaperclipTaskMarkdown output persists
 * verbatim in heartbeat_runs.contextSnapshot (returned whole by
 * GET /heartbeat-runs/:runId) and in heartbeat_run_events adapter.invoke
 * payloads, both readable by ANY company member, plus the company live-events
 * WebSocket and shared-workspace session caches. The context object and the
 * persisted snapshot are the same object, so the only audience bound dispatch
 * can promise is the company's active human membership. Multi-human companies
 * compile NOTHING.
 *
 * Subject identity: issues.createdByUserId, falling back to
 * issues.responsibleUserId. Both are provenance and accountability fields, not
 * read gates: they identify WHOSE model may be consulted, never who may read
 * anything. No derivable subject means no selection at all
 * ("identity_missing"): with no subject there is also no Person-Private home
 * for a receipt row, so that refusal is observable in logs only.
 *
 * Fail directions (doctrine, PROXY_USER_MODEL.md, same as the facilitator
 * wiring, never confused):
 * - ABSENCE fails open, observably: an empty selection or a store-read failure
 *   logs ("user-model: empty" / "user-model: unavailable") and the task
 *   proceeds WITHOUT person context.
 * - PRESENCE fails closed: any authorization-lookup uncertainty (failed or
 *   contradictory membership derivation) compiles to nothing, receipted
 *   inside the selection seam under a named omission rule.
 *
 * Receipt persistence is inside the selection seam (a Person-Private receipt
 * row per compiled selection, including every refusal with a subject); logs
 * here carry opaque ids and rule counts only, never statements.
 */
import type { Db } from "@paperclipai/db";
import { renderUserModelForPrompt, selectRelevantInsights } from "./user-model.js";
import { deriveCompanyHumanAudience } from "./user-model-audience.js";
import { logger } from "../middleware/logger.js";

/**
 * Resolve the dispatch subject from the issue's identity fields: creator
 * first, responsible user as fallback. Returns null when neither exists;
 * callers then compile nothing ("identity_missing").
 */
export function resolveDispatchSubjectUserId(issue: {
  createdByUserId: string | null | undefined;
  responsibleUserId: string | null | undefined;
}): string | null {
  const creator = issue.createdByUserId?.trim();
  if (creator) return creator;
  const responsible = issue.responsibleUserId?.trim();
  if (responsible) return responsible;
  return null;
}

/**
 * Select + render the approved user model for one dispatched task. Returns the
 * markdown block, or undefined when the task proceeds without person context
 * (missing identity, boundary omission, empty model, or store failure). Logs
 * included insight ids (opaque) and omission rule counts on every dispatch.
 */
export async function loadUserModelMarkdownForDispatch(
  db: Db,
  input: {
    companyId: string;
    /** Dispatched issue id; recorded as the receipt's task linkage (taskHint). */
    issueId: string | null;
    /** Heartbeat run id, for log correlation only. */
    runId: string | null;
    createdByUserId: string | null | undefined;
    responsibleUserId: string | null | undefined;
  },
): Promise<string | undefined> {
  const subjectUserId = resolveDispatchSubjectUserId(input);
  if (!subjectUserId) {
    // No subject: nothing to select and no Person-Private scope to receipt
    // into. Observable refusal, log only, opaque ids only.
    logger.info(
      {
        companyId: input.companyId,
        issueId: input.issueId,
        runId: input.runId,
        reason: "identity_missing",
      },
      "user-model: dispatch compiles nothing",
    );
    return undefined;
  }

  const dispatchAudience = await deriveCompanyHumanAudience(db, {
    companyId: input.companyId,
    subjectUserId,
  });

  let selection;
  try {
    selection = await selectRelevantInsights(db, {
      companyId: input.companyId,
      userId: subjectUserId,
      surface: "dispatch",
      context: {
        dispatchAudience,
        ...(input.issueId ? { taskHint: input.issueId } : {}),
      },
    });
  } catch (error) {
    // Absence fails open, observably: a store-read (or receipt-write) failure
    // never breaks the dispatch, and never passes silently.
    logger.warn(
      { companyId: input.companyId, issueId: input.issueId, runId: input.runId, err: error },
      "user-model: unavailable",
    );
    return undefined;
  }

  const omissionRuleCounts: Record<string, number> = {};
  for (const omission of selection.omissions) {
    omissionRuleCounts[omission.rule] = (omissionRuleCounts[omission.rule] ?? 0) + 1;
  }
  const logContext = {
    companyId: input.companyId,
    issueId: input.issueId,
    runId: input.runId,
    includedIds: selection.included.map((item) => item.id),
    omissionRuleCounts,
    dispatchAudience,
  };

  const markdown = renderUserModelForPrompt(selection);
  if (!markdown.trim()) {
    // Selection succeeded but compiled to nothing: empty model, or a boundary
    // rule omitted everything (presence failed closed inside the seam).
    logger.info(logContext, "user-model: empty");
    return undefined;
  }
  logger.info(logContext, "user-model: compiled");
  return markdown;
}
