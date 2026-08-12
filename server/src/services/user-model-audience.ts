/**
 * Shared company-audience derivation for the user-model selection seam. ONE
 * implementation serves both consumers (S2 facilitator, S5 dispatch) so the
 * membership predicate and the fail directions cannot drift apart:
 *
 * - deriveFacilitatorRoomKind (conference-room-user-model-context.ts) maps the
 *   result onto its room-kind vocabulary.
 * - loadUserModelMarkdownForDispatch (user-model-dispatch-context.ts) passes
 *   the result straight into context.dispatchAudience.
 *
 * The audience bound is the COMPANY's active human membership
 * (company_memberships, principalType "user", status "active"; the same
 * predicate the membership-role and assignability paths use). Rooms and tasks
 * have no narrower real ACL today, so the only promise this schema can make is
 * company-wide (v1 audience honesty, see conference-room-user-model-context.ts
 * for the room-side reasoning and PROXY_USER_MODEL.md for doctrine).
 *
 * Company membership is NOT the whole reach story on every surface, and this
 * module owns both halves so a consumer cannot narrow on one and forget the
 * other. project_company_grants lets a user in a DIFFERENT company read a
 * shared project's issues with no membership in the owning company at all
 * (services/authorization.ts getActiveProjectGrant, the entire cross-company
 * surface). deriveCompanyHumanAudience cannot see that, by construction: it
 * only counts company_memberships rows. Consumers whose artifact lands on a
 * project-scoped surface must ALSO consult deriveProjectReach below. The
 * facilitator does the equivalent without this helper by classifying every
 * project-bound room multi_human outright.
 *
 * Fail direction: this module only ever narrows. A failed lookup or
 * contradictory data (zero active humans while a human subject exists) returns
 * "membership_unresolved"; a failed grant lookup returns
 * "project_reach_unresolved"; a project whose row cannot be found returns
 * "unknown_project". Every consumer treats all of them as compile-nothing
 * (presence fails closed). Logs carry opaque ids only, never statements.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, projectCompanyGrants, projects } from "@paperclipai/db";
import type { UserModelDispatchAudience } from "./user-model.js";
import { logger } from "../middleware/logger.js";

/**
 * What company_memberships alone can prove. The cross-company grant states are
 * excluded because this derivation cannot see project_company_grants at all:
 * they come from deriveProjectReach, and a consumer that needs them must
 * ask for them.
 */
export type CompanyHumanAudience = Exclude<
  UserModelDispatchAudience,
  "cross_company_grant" | "cross_company_project" | "unknown_project" | "project_reach_unresolved"
>;

/**
 * Classify the company's active human membership against a known subject:
 *
 * - "sole_human_subject": exactly one active human member and it is the
 *   subject. The only state that ever opens a compile.
 * - "multi_human_company": two or more active human members.
 * - "subject_mismatch": a lone active human who is not the subject.
 * - "membership_unresolved": the lookup failed, or returned zero active
 *   humans, which contradicts a human subject existing at all. Underivable,
 *   so consumers fail closed.
 */
export async function deriveCompanyHumanAudience(
  db: Db,
  input: { companyId: string; subjectUserId: string },
): Promise<CompanyHumanAudience> {
  let activeHumanMembers: Array<{ principalId: string }>;
  try {
    activeHumanMembers = await db
      .select({ principalId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
        ),
      );
  } catch (error) {
    // Presence fails closed: an unknown audience compiles to nothing. Logged
    // here because the seam's own log line only reports the omission rule,
    // not why the audience was unknowable.
    logger.warn(
      { companyId: input.companyId, err: error },
      "user-model: audience lookup failed",
    );
    return "membership_unresolved";
  }

  if (activeHumanMembers.length === 0) {
    // A human subject exists, so zero active human memberships is
    // contradictory data, not a solo company. Underivable: fail closed.
    return "membership_unresolved";
  }
  if (activeHumanMembers.length > 1) {
    return "multi_human_company";
  }
  return activeHumanMembers[0]?.principalId === input.subjectUserId
    ? "sole_human_subject"
    : "subject_mismatch";
}

/**
 * Can anyone outside `companyId` read what happens on this project?
 *
 * Note the subject of that question: it is the SUBJECT'S company, not the
 * project's owner. Those differ, and the difference is the whole reason this
 * function takes companyId at all. Two independent ways a project escapes a
 * company's membership bound, and checking only the first is a fail-open:
 *
 * 1. The company owns the project and shared it out. An active
 *    project_company_grants row lets a user in another company read the
 *    project's issues (services/authorization.ts getActiveProjectGrant).
 *
 * 2. The project belongs to somebody else entirely. services/issues.ts lets a
 *    company create issues on a FOREIGN project while it holds a grant, so
 *    `issues.companyId = A` with a B-owned projectId is a normal persisted
 *    state. Company B then reads every issue on the project it owns through
 *    companySharedProjectVisibilityCondition's ownership branch, which carries
 *    NO grant predicate at all. So B's read does not depend on A's grant, and
 *    revoking that grant does not take it away: the lean revoke policy
 *    explicitly lets in-flight issues finish, and heartbeat never consults
 *    grants. Checking grant rows alone would report "none" for a revoked
 *    grant on a foreign project and open the compile while B still reads
 *    everything the dispatched agent writes.
 *
 * Dispatch-only today. The facilitator never needs it because it refuses every
 * project-bound room outright; dispatch cannot do the same, because the whole
 * point of a dispatched task is that it acts on a project's issue.
 *
 * The grant half is deliberately broader than the read gate it mirrors.
 * getActiveProjectGrant asks "may THIS user read this project" and is keyed by
 * (projectId, userId). Here the question is "could ANY user outside companyId
 * read what this task produces", and the readers are not known at dispatch
 * time, so the predicate drops the userId and keys on the project alone. Same
 * status vocabulary as the gate ("active"; revoke writes "revoked",
 * invitations sit at "pending"), so a revoked or never-accepted grant does not
 * narrow anything on a project the company owns.
 *
 * Returns:
 * - "none": companyId owns the project and no active grant shares it, so the
 *   project's readers are bounded by that company's membership.
 * - "granted": companyId owns the project but an active grant shares it out.
 * - "foreign": the project belongs to a different company, whose members read
 *   it by ownership regardless of any grant's status.
 * - "unknown_project": the issue names a project with no row. Ownership cannot
 *   be established, so reach is unknown.
 * - "unresolved": the lookup itself failed.
 *
 * The last two are kept apart deliberately, for the same reason "granted" and
 * "foreign" are: they are different facts to whoever reads the receipts. A
 * failed lookup says the query broke; a missing project row says the issue
 * points at something that no longer exists. Collapsing them would send an
 * operator to inspect a healthy database while orphaned issue rows go unfound.
 */
export type ProjectReach = "none" | "granted" | "foreign" | "unknown_project" | "unresolved";

export async function deriveProjectReach(
  db: Db,
  input: { companyId: string; projectId: string | null },
): Promise<ProjectReach> {
  // No project means no project-scoped surface to widen the audience.
  if (!input.projectId) return "none";

  try {
    // One query answers both halves: who owns the project, and whether any
    // active grant shares it. limit(1) is safe with the join because ownership
    // is identical on every joined row and one active grant is enough.
    const rows = await db
      .select({
        projectCompanyId: projects.companyId,
        activeGrantId: projectCompanyGrants.id,
      })
      .from(projects)
      .leftJoin(
        projectCompanyGrants,
        and(
          eq(projectCompanyGrants.projectId, projects.id),
          eq(projectCompanyGrants.status, "active"),
        ),
      )
      .where(eq(projects.id, input.projectId))
      .limit(1);

    const row = rows[0];
    // The issue names a project that does not exist: ownership is unprovable,
    // so reach is unknown rather than empty. Distinct from a failed lookup:
    // this query succeeded and told us the project is gone.
    if (!row) return "unknown_project";
    if (row.projectCompanyId !== input.companyId) return "foreign";
    return row.activeGrantId ? "granted" : "none";
  } catch (error) {
    // Presence fails closed: unknown reach compiles to nothing. Logged here
    // because the seam's own log line reports the omission rule, not why the
    // reach was unknowable.
    logger.warn(
      { companyId: input.companyId, projectId: input.projectId, err: error },
      "user-model: project reach lookup failed",
    );
    return "unresolved";
  }
}
