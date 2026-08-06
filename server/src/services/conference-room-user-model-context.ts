/**
 * S2: user-model wiring for the live facilitator path. Shared by both
 * facilitator turn call sites (the stream route and the advisor-handoff turn)
 * so the derivation and the fail directions cannot drift apart.
 *
 * Fail directions (doctrine, PROXY_USER_MODEL.md, never confused):
 * - ABSENCE fails open, observably: an empty selection or a store-read failure
 *   logs ("user-model: empty" / "user-model: unavailable") and the turn
 *   proceeds WITHOUT person context. Silent absence is the SOUL.md lesson.
 * - PRESENCE fails closed: authorization-relevant uncertainty (room kind,
 *   act-on-behalf) compiles to nothing. The boundary rules live inside
 *   selectRelevantInsights; this module's job is to pass honest inputs and to
 *   pass undefined rather than a guess when a lookup is underivable.
 *
 * v1 audience honesty: person context compiles ONLY in solo-human companies.
 * Rooms have no real ACLs today (owners/admins read projectless rooms without
 * a member row, and any eligible company member auto-joins on first access),
 * so the only audience bound this schema can promise is the company's active
 * human membership. Multi-human companies compile nothing until real room
 * ACLs exist (default down).
 *
 * Receipt persistence is inside the selection seam (a Person-Private receipt
 * row per compiled selection); logs here carry opaque ids and rule counts
 * only, never statements.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships } from "@paperclipai/db";
import { renderUserModelForPrompt, selectRelevantInsights } from "./user-model.js";
import { logger } from "../middleware/logger.js";

export type FacilitatorRoomKind = "private" | "multi_human";
export { resolveFacilitatorActOnBehalfForCompile } from "./user-model-actbehalf-compile.js";


/**
 * Derive whether this facilitator turn may treat the room as a private Proxy
 * thread or must assume other humans can read it. Stored room data cannot
 * answer this: rooms.kind is "conference" for BOTH private threads and the
 * default company room, and room_members rows do NOT bound the audience of a
 * projectless room, because
 *
 * - assertRoomAccess short-circuits for owners/admins BEFORE any member row
 *   exists (services/conference-rooms.ts), so they read projectless rooms
 *   with no membership trace at all, and
 * - tryAutoJoinDefaultRoomMember seats ANY eligible company member into ANY
 *   projectless room on first access, so a one-member room becomes a
 *   two-member room with no state change the subject ever approved.
 *
 * The audience bound is therefore the COMPANY's active human membership
 * (company_memberships, principalType "user", status "active"; the same
 * predicate the membership-role and assignability paths use):
 *
 * - Project-bound rooms (roomProjectId set) classify multi_human outright:
 *   they are the with-people surface, and cross-company grant holders can
 *   read them without any membership in the room's company at all.
 * - A projectless room is private ONLY when the room's company has exactly
 *   one active human member and it is the acting user. Any other usable
 *   result (a second active human anywhere in the company, or a lone active
 *   human that is not the actor) is multi_human, member rows notwithstanding.
 * - Missing actor identity, a failed membership lookup, or a lookup that
 *   contradicts the acting human's presence (zero active humans) yields
 *   undefined, so the selection seam fails closed (room_kind_unknown).
 */
export async function deriveFacilitatorRoomKind(
  db: Db,
  input: {
    companyId: string;
    roomProjectId: string | null;
    actorUserId: string | null | undefined;
  },
): Promise<FacilitatorRoomKind | undefined> {
  if (input.roomProjectId != null) return "multi_human";
  if (!input.actorUserId) return undefined;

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
    // here because the seam's own log line only reports room_kind_unknown,
    // not why the audience was unknowable.
    logger.warn(
      { companyId: input.companyId, err: error },
      "user-model: audience lookup failed",
    );
    return undefined;
  }

  if (activeHumanMembers.length === 0) {
    // A human is acting, so zero active human memberships is contradictory
    // data, not a solo company. Underivable, so the seam fails closed.
    return undefined;
  }
  if (
    activeHumanMembers.length === 1
    && activeHumanMembers[0]?.principalId === input.actorUserId
  ) {
    return "private";
  }
  return "multi_human";
}

/**
 * Select + render the approved user model for one facilitator turn. Returns
 * the markdown block, or undefined when the turn proceeds without person
 * context (empty model, boundary omission, or store failure). Logs included
 * insight ids (opaque) and omission rule counts on every turn.
 */
export async function loadUserModelMarkdownForFacilitatorTurn(
  db: Db,
  input: {
    companyId: string;
    roomId: string;
    /** Subject: the human whose turn this is (route/handoff actor.userId). */
    userId: string;
    roomKind: FacilitatorRoomKind | undefined;
    /** True when this turn can post into other rooms (act-on-behalf catalog loaded). */
    actOnBehalf: boolean;
  },
): Promise<string | undefined> {
  let selection;
  try {
    selection = await selectRelevantInsights(db, {
      companyId: input.companyId,
      userId: input.userId,
      surface: "facilitator",
      context: {
        ...(input.roomKind ? { roomKind: input.roomKind } : {}),
        actOnBehalf: input.actOnBehalf,
      },
    });
  } catch (error) {
    // Absence fails open, observably: a store-read (or receipt-write) failure
    // never breaks the turn, and never passes silently.
    logger.warn(
      { companyId: input.companyId, roomId: input.roomId, err: error },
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
    roomId: input.roomId,
    includedIds: selection.included.map((item) => item.id),
    omissionRuleCounts,
    roomKind: input.roomKind ?? null,
    actOnBehalf: input.actOnBehalf,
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
