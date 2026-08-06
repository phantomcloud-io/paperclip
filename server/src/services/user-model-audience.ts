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
 * Fail direction: this helper only ever narrows. A failed lookup or
 * contradictory data (zero active humans while a human subject exists) returns
 * "membership_unresolved", which every consumer treats as compile-nothing
 * (presence fails closed). Logs carry opaque ids only, never statements.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships } from "@paperclipai/db";
import type { UserModelDispatchAudience } from "./user-model.js";
import { logger } from "../middleware/logger.js";

/**
 * The derivation can prove or fail to prove membership states, but it cannot
 * discover a missing identity: callers resolve the subject first and never call
 * this without one, so "identity_missing" is excluded from the result type.
 */
export type CompanyHumanAudience = Exclude<UserModelDispatchAudience, "identity_missing">;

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
