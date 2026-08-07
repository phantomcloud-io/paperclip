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
 * project-scoped surface must ALSO consult deriveProjectGrantReach below. The
 * facilitator does the equivalent without this helper by classifying every
 * project-bound room multi_human outright.
 *
 * Fail direction: this module only ever narrows. A failed lookup or
 * contradictory data (zero active humans while a human subject exists) returns
 * "membership_unresolved"; a failed grant lookup returns
 * "grant_reach_unresolved". Every consumer treats both as compile-nothing
 * (presence fails closed). Logs carry opaque ids only, never statements.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, projectCompanyGrants } from "@paperclipai/db";
import type { UserModelDispatchAudience } from "./user-model.js";
import { logger } from "../middleware/logger.js";

/**
 * What company_memberships alone can prove. The cross-company grant states are
 * excluded because this derivation cannot see project_company_grants at all:
 * they come from deriveProjectGrantReach, and a consumer that needs them must
 * ask for them.
 */
export type CompanyHumanAudience = Exclude<
  UserModelDispatchAudience,
  "cross_company_grant" | "grant_reach_unresolved"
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
 * Can anyone OUTSIDE the project's owning company read this project?
 *
 * Dispatch-only today. The facilitator never needs it because it refuses every
 * project-bound room outright; dispatch cannot do the same, because the whole
 * point of a dispatched task is that it acts on a project's issue.
 *
 * Deliberately broader than the read gate it mirrors. authorization.ts
 * getActiveProjectGrant asks "may THIS user read this project" and is keyed by
 * (projectId, userId). Here the question is "could ANY user outside the
 * subject's company read what this task produces", and the readers are not
 * known at dispatch time, so the predicate drops the userId and keys on the
 * project alone. Same status vocabulary as the gate ("active"; revoke writes
 * "revoked", invitations sit at "pending"), so a revoked or never-accepted
 * grant does not narrow anything.
 *
 * Returns:
 * - "none": no active grant, so the project's readers are bounded by the
 *   owning company's membership and the caller's company audience stands.
 * - "granted": at least one active grant, so reach exceeds the company and no
 *   company-membership audience can bound it.
 * - "unresolved": the lookup failed. Underivable reach fails closed.
 */
export type ProjectGrantReach = "none" | "granted" | "unresolved";

export async function deriveProjectGrantReach(
  db: Db,
  input: { projectId: string | null | undefined },
): Promise<ProjectGrantReach> {
  // No project means no project-scoped sharing surface to widen the audience.
  if (!input.projectId) return "none";

  try {
    const activeGrants = await db
      .select({ id: projectCompanyGrants.id })
      .from(projectCompanyGrants)
      .where(
        and(
          eq(projectCompanyGrants.projectId, input.projectId),
          eq(projectCompanyGrants.status, "active"),
        ),
      )
      .limit(1);
    return activeGrants.length > 0 ? "granted" : "none";
  } catch (error) {
    // Presence fails closed: unknown reach compiles to nothing. Logged here
    // because the seam's own log line reports the omission rule, not why the
    // reach was unknowable.
    logger.warn(
      { projectId: input.projectId, err: error },
      "user-model: project grant reach lookup failed",
    );
    return "unresolved";
  }
}
