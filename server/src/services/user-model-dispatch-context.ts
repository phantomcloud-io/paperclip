/**
 * S5: user-model wiring for the dispatch surface (v1). One call site in the
 * heartbeat task-markdown assembly feeds every dispatched runtime
 * (claude-local, acpx-local, hermes), so the rule cannot fork per adapter.
 *
 * v1 rule (founder decision, 2026-08-06): a dispatched agent receives person
 * context ONLY when the company has exactly one active human member, that
 * member is the subject, and the issue's project is neither owned by nor
 * shared with any other company. WHY: buildPaperclipTaskMarkdown output persists verbatim in
 * heartbeat_runs.contextSnapshot (returned whole by
 * GET /heartbeat-runs/:runId) and in heartbeat_run_events adapter.invoke
 * payloads, both readable by ANY company member, plus the company live-events
 * WebSocket and shared-workspace session caches. The context object and the
 * persisted snapshot are the same object, so the audience bound for the
 * artifact itself is the company's active human membership. Multi-human
 * companies compile NOTHING.
 *
 * TWO reach bounds, not one, and this header is not a claim of completeness
 * beyond them. The artifact bound above is where the compiled block lands. The
 * second bound is where its EFFECTS land: a dispatched agent acts on the issue,
 * and issue comments, documents, work products and approvals on a project
 * readable by a user in a different company with no membership in the
 * subject's company at all. The compiled block does not itself cross that
 * boundary, but a comment shaped by it does, and shaping the agent's output is
 * the entire point of injecting person context. So dispatch refuses on either
 * of the TWO ways that happens, each with its own rule name:
 *
 * - "cross_company_grant": the company owns the project and an active
 *   project_company_grants row shares it out (routes/issues.ts
 *   assertCompanyAccessOrProjectGrant -> services/authorization.ts
 *   getActiveProjectGrant; live today, not behind the experimental flag).
 * - "cross_company_project": the issue sits on a project ANOTHER company owns,
 *   which services/issues.ts creates as a normal state. That company reads
 *   every issue on its own project through an ownership branch carrying no
 *   grant predicate, so this one does NOT go away when a grant is revoked.
 *   Checking grant rows alone was a fail-open here.
 *
 * Mirrors how the facilitator refuses every project-bound room outright
 * (conference-room-user-model-context.ts). Fail closed first; loosening this
 * later to bound only the artifact is a safe deliberate change, finding the
 * gap in production is not.
 *
 * Subject identity: issues.createdByUserId, falling back to
 * issues.responsibleUserId. Both are provenance and accountability fields, not
 * read gates: they identify WHOSE model may be consulted, never who may read
 * anything. No derivable subject means no selection at all: with no subject
 * there is also no Person-Private scope to write a receipt into, so that
 * refusal is LOG-ONLY (reason "subject_unresolved") and produces no receipt
 * row. It is also the most frequent dispatch outcome, because every issue-less
 * wake takes it.
 *
 * Not every dispatch refusal is receipted; every refusal that reaches the
 * selection seam is. The seam once carried an identically-shaped
 * "identity_missing" rule that no production caller could produce (this
 * function returns first), so an audit query on it could only ever return zero
 * rows; it was removed rather than documented, and this log-only reason is
 * named "subject_unresolved" so the two can never be conflated again.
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
 * row per compiled selection, including every refusal that reaches the seam,
 * which means every refusal with a subject); logs here carry opaque ids and
 * rule counts only, never statements.
 */
import type { Db } from "@paperclipai/db";
import { renderUserModelForPrompt, selectRelevantInsights } from "./user-model.js";
import type { UserModelDispatchAudience } from "./user-model.js";
import { deriveCompanyHumanAudience, deriveProjectReach } from "./user-model-audience.js";
import { logger } from "../middleware/logger.js";

/**
 * Resolve the dispatch subject from the issue's identity fields: creator
 * first, responsible user as fallback. Returns null when neither exists;
 * callers then compile nothing, log-only, with no receipt (see the module
 * header on why that refusal is named "subject_unresolved").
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
 * Map project reach onto the audience vocabulary, for a subject whose company
 * membership has already proven sole_human_subject. Anything but "none" means
 * readers exist outside the company the membership audience describes, so no
 * company-level proof can bound the reach. The two ways that happens keep
 * separate rule names because they are separate facts to an auditor: the
 * company shared its own project out, versus the issue lives on someone else's
 * project, versus the project row is gone, versus the lookup broke. Same
 * reasoning throughout: a rule name that merges two causes sends whoever reads
 * the receipts to the wrong place.
 */
function projectReachAudience(
  reach: Awaited<ReturnType<typeof deriveProjectReach>>,
): UserModelDispatchAudience {
  if (reach === "granted") return "cross_company_grant";
  if (reach === "foreign") return "cross_company_project";
  if (reach === "unknown_project") return "unknown_project";
  if (reach === "unresolved") return "project_reach_unresolved";
  return "sole_human_subject";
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
    /**
     * The issue's project, if any: consulted for cross-company reach.
     *
     * `string | null` rather than `string | null | undefined` on purpose, and
     * the reason is narrower than it first looks. Omitting the key was already
     * a type error under the wider shape, since the property is required either
     * way; what the wider shape additionally allowed was passing an EXPLICIT
     * `undefined`, which reads as "no project" and short-circuits the reach
     * check to "none". That is the failure worth forbidding at the type level,
     * because it is indistinguishable at the call site from a genuine
     * projectless issue.
     *
     * (What actually let a fixture omit this key during development was
     * server/tsconfig.json excluding src/__tests__ from typechecking, not the
     * type. Note also that createdByUserId and responsibleUserId below are
     * still `| undefined`: they feed subject resolution, where an explicit
     * undefined and a null mean the same thing and both fail closed, so the
     * asymmetry is deliberate rather than an oversight to copy.)
     */
    projectId: string | null;
    /** Heartbeat run id, for log correlation only. */
    runId: string | null;
    createdByUserId: string | null | undefined;
    responsibleUserId: string | null | undefined;
  },
): Promise<string | undefined> {
  const subjectUserId = resolveDispatchSubjectUserId(input);
  if (!subjectUserId) {
    // No subject: nothing to select and no Person-Private scope to receipt
    // into. Observable refusal, LOG ONLY (no receipt row is or can be
    // written), opaque ids only.
    logger.info(
      {
        companyId: input.companyId,
        issueId: input.issueId,
        runId: input.runId,
        reason: "subject_unresolved",
      },
      "user-model: dispatch compiles nothing",
    );
    return undefined;
  }

  const companyAudience = await deriveCompanyHumanAudience(db, {
    companyId: input.companyId,
    subjectUserId,
  });
  // Project reach is only consulted when membership would otherwise OPEN the
  // compile. Two reasons, both deliberate: a company-level refusal is the more
  // fundamental fact and deserves to be the name in the receipt, and this keeps
  // an extra query off every refusing dispatch (the common case) instead of
  // running it on the hot path unconditionally.
  const dispatchAudience: UserModelDispatchAudience =
    companyAudience === "sole_human_subject"
      ? projectReachAudience(
          await deriveProjectReach(db, {
            companyId: input.companyId,
            projectId: input.projectId,
          }),
        )
      : companyAudience;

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
