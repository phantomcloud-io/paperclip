/**
 * Per-user model store (Person-Private): observations, insights, selection.
 *
 * Doctrine: proxy-mobile docs/PROXY_USER_MODEL.md (objects, promotion rules,
 * authorization model, approval gate). Three kinds of row live in
 * user_model_items, all scoped to (companyId, userId):
 *   observation: behavioral evidence with provenance; liberal, cheap.
 *   insight: an evidenced claim about the person; conservative.
 *   receipt: audit of one compiled selection (included ids + omission rules).
 *
 * APPROVAL GATE (the load-bearing invariant): nothing becomes status "active"
 * autonomously. Every path to "active" runs through requireSubjectActor: an
 * explicit actor userId equal to the subject userId of the row. Reflection (S3)
 * may only propose; tier bookkeeping (assessTier / reassessInsightTier) moves
 * tier, never status. Nothing reaches a prompt unapproved.
 *
 * Scope class is Person-Private: stricter than Company-Private, readable and
 * writable only by the subject user and the user-model machinery acting for
 * them (reflection and compile paths). Server logs carry opaque ids only,
 * never statements.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { userModelItems } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

export type UserModelItemRow = typeof userModelItems.$inferSelect;

export type UserModelSourceKind =
  | "room_message"
  | "recommendation_disposition"
  | "run"
  | "external_transcript";

export type UserModelSource = {
  kind: UserModelSourceKind;
  /** Id of the room message / disposition / run the evidence came from. */
  id?: string;
  /** ISO timestamp of when the evidence happened. */
  at: string;
};

export type UserModelTier = "tentative" | "probable" | "confirmed";
export type UserModelTemporalScope = "temporary" | "evolving" | "durable";

export type UserModelObservationPayload = {
  text: string;
  source: UserModelSource;
};

export type UserModelInsightPayload = {
  statement: string;
  /** Open string with a small starter set (decision_pattern, intervention, ...). */
  category: string;
  temporalScope: UserModelTemporalScope;
  /** Observation row ids backing this claim. Sycophancy guard: never empty. */
  evidenceIds: string[];
  /** How agents should act differently. Sycophancy guard: never empty. */
  implication: string;
  /** What future observation would weaken this claim. Sycophancy guard: never empty. */
  falsifier: string;
  tier: UserModelTier;
  firstObservedAt: string;
  /** Set only when the subject explicitly approves activation. Not tier confirmation. */
  approvedAt?: string;
  /**
   * Set only by an explicit user confirmation action (S4 surface). Never set by
   * this service or any autonomous path; assessTier only reads it.
   */
  userConfirmedAt?: string;
  /**
   * TODO(S6): intervention insights confirm by recorded outcome success, not by
   * the user agreeing they sound right. S6 wires outcome tracking and sets this;
   * nothing sets it today, so intervention insights cap at "probable".
   */
  outcomeConfirmedAt?: string;
  /** Rejected proposals persist only to suppress re-proposal until this instant. */
  suppressUntil?: string;
};

export const USER_MODEL_SELECTION_BUDGET = 8;
export const USER_MODEL_REJECTION_SUPPRESSION_DAYS = 90;

export type UserModelValidationCode =
  | "missing_evidence"
  | "missing_implication"
  | "missing_falsifier"
  | "missing_statement"
  | "missing_text"
  | "invalid_source"
  | "not_found"
  | "wrong_kind"
  | "invalid_status";

export class UserModelValidationError extends Error {
  constructor(
    public readonly code: UserModelValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "UserModelValidationError";
  }
}

/** Thrown when a mutation's actor is not the subject user of the row. */
export class UserModelAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserModelAuthorizationError";
  }
}

const SOURCE_KINDS: readonly UserModelSourceKind[] = [
  "room_message",
  "recommendation_disposition",
  "run",
  "external_transcript",
];

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

function requireNonEmpty(value: unknown, code: UserModelValidationCode, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new UserModelValidationError(code, `${label} is required`);
  }
  return trimmed;
}

function validateSource(source: UserModelSource): UserModelSource {
  if (!source || !SOURCE_KINDS.includes(source.kind) || !source.at) {
    throw new UserModelValidationError(
      "invalid_source",
      "observation source requires a known kind and an at timestamp",
    );
  }
  return { kind: source.kind, ...(source.id ? { id: source.id } : {}), at: source.at };
}

// ---------------------------------------------------------------------------
// Observations: liberal, cheap, never user-facing
// ---------------------------------------------------------------------------

export async function recordObservation(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    text: string;
    source: UserModelSource;
  },
): Promise<UserModelItemRow> {
  const payload: UserModelObservationPayload = {
    text: requireNonEmpty(input.text, "missing_text", "observation text"),
    source: validateSource(input.source),
  };
  const [row] = await db
    .insert(userModelItems)
    .values({
      companyId: input.companyId,
      userId: input.userId,
      kind: "observation",
      status: "recorded",
      payload: payload as Record<string, unknown>,
    })
    .returning();
  return row!;
}

// ---------------------------------------------------------------------------
// Insights: proposed by reflection, activated only by the subject
// ---------------------------------------------------------------------------

/**
 * Create a "proposed" insight. Sycophancy guards (doctrine, all three required):
 * evidence links (no orphan claims), implication (it must change what some agent
 * does), falsifier (what future observation would weaken it). Rejected here,
 * not downstream: an unguarded proposal must never exist as a row.
 *
 * Re-proposal suppression against rejected rows (suppressUntil) is enforced by
 * the S3 reflection matcher, which owns individuation; this seam stores.
 */
export async function proposeInsight(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    statement: string;
    category: string;
    temporalScope: UserModelTemporalScope;
    evidenceIds: string[];
    implication: string;
    falsifier: string;
    now?: Date;
  },
): Promise<UserModelItemRow> {
  const statement = requireNonEmpty(input.statement, "missing_statement", "insight statement");
  if (!Array.isArray(input.evidenceIds) || input.evidenceIds.length === 0) {
    throw new UserModelValidationError(
      "missing_evidence",
      "an insight requires at least one evidence observation id",
    );
  }
  const implication = requireNonEmpty(
    input.implication,
    "missing_implication",
    "insight implication",
  );
  const falsifier = requireNonEmpty(input.falsifier, "missing_falsifier", "insight falsifier");

  const payload: UserModelInsightPayload = {
    statement,
    category: input.category.trim() || "fact",
    temporalScope: input.temporalScope,
    evidenceIds: [...input.evidenceIds],
    implication,
    falsifier,
    tier: "tentative",
    firstObservedAt: nowIso(input.now),
  };
  const [row] = await db
    .insert(userModelItems)
    .values({
      companyId: input.companyId,
      userId: input.userId,
      kind: "insight",
      status: "proposed",
      payload: payload as Record<string, unknown>,
    })
    .returning();
  return row!;
}

async function loadItemById(db: Db, id: string): Promise<UserModelItemRow> {
  const rows = await db.select().from(userModelItems).where(eq(userModelItems.id, id));
  const row = rows[0];
  if (!row) {
    throw new UserModelValidationError("not_found", "user model item not found");
  }
  return row;
}

/**
 * APPROVAL GATE. The actor must be the subject user of the row: person-scoped
 * mutations are subject-only, and in particular there is no autonomous path to
 * status "active". No job, default, or system actor passes this check.
 */
function requireSubjectActor(row: UserModelItemRow, actor: string, action: string): void {
  if (!actor || actor !== row.userId) {
    throw new UserModelAuthorizationError(
      `${action} requires the subject user as actor; insights are Person-Private`,
    );
  }
}

function requireInsight(row: UserModelItemRow): UserModelInsightPayload {
  if (row.kind !== "insight") {
    throw new UserModelValidationError("wrong_kind", "expected an insight row");
  }
  return row.payload as UserModelInsightPayload;
}

function requireStatus(row: UserModelItemRow, allowed: readonly string[], action: string): void {
  if (!allowed.includes(row.status)) {
    throw new UserModelValidationError(
      "invalid_status",
      `${action} requires status ${allowed.join(" or ")}, found ${row.status}`,
    );
  }
}

/** Activate a proposed insight. Only the subject user may do this (approval gate). */
export async function activateInsight(
  db: Db,
  id: string,
  actor: string,
  opts?: { now?: Date },
): Promise<UserModelItemRow> {
  const row = await loadItemById(db, id);
  const payload = requireInsight(row);
  requireSubjectActor(row, actor, "activateInsight");
  requireStatus(row, ["proposed"], "activateInsight");

  const nextPayload: UserModelInsightPayload = { ...payload, approvedAt: nowIso(opts?.now) };
  await db
    .update(userModelItems)
    .set({
      status: "active",
      payload: nextPayload as Record<string, unknown>,
      updatedAt: opts?.now ?? new Date(),
    })
    .where(eq(userModelItems.id, row.id));
  return { ...row, status: "active", payload: nextPayload as Record<string, unknown> };
}

/**
 * Apply subject edits and activate as a new revision. System revision keeps
 * history: the edited claim becomes a new "active" row and the old row becomes
 * "superseded" pointing at it (supersededBy = newer revision). The sycophancy
 * guards hold for the edited payload too.
 */
export async function editAndActivateInsight(
  db: Db,
  id: string,
  actor: string,
  edits: {
    statement?: string;
    category?: string;
    temporalScope?: UserModelTemporalScope;
    implication?: string;
    falsifier?: string;
    now?: Date;
  },
): Promise<UserModelItemRow> {
  const row = await loadItemById(db, id);
  const payload = requireInsight(row);
  requireSubjectActor(row, actor, "editAndActivateInsight");
  requireStatus(row, ["proposed", "active"], "editAndActivateInsight");

  const merged: UserModelInsightPayload = {
    ...payload,
    statement: requireNonEmpty(
      edits.statement ?? payload.statement,
      "missing_statement",
      "insight statement",
    ),
    category: (edits.category ?? payload.category).trim() || payload.category,
    temporalScope: edits.temporalScope ?? payload.temporalScope,
    implication: requireNonEmpty(
      edits.implication ?? payload.implication,
      "missing_implication",
      "insight implication",
    ),
    falsifier: requireNonEmpty(
      edits.falsifier ?? payload.falsifier,
      "missing_falsifier",
      "insight falsifier",
    ),
    approvedAt: nowIso(edits.now),
  };
  if (!Array.isArray(merged.evidenceIds) || merged.evidenceIds.length === 0) {
    throw new UserModelValidationError(
      "missing_evidence",
      "an insight requires at least one evidence observation id",
    );
  }

  // One transaction: the new revision and the superseding of the old row are a
  // single system-revision step. A failure between the two writes must not
  // leave two active revisions (or an orphaned insert) behind.
  return db.transaction(async (tx) => {
    const [revision] = await tx
      .insert(userModelItems)
      .values({
        companyId: row.companyId,
        userId: row.userId,
        kind: "insight",
        status: "active",
        payload: merged as Record<string, unknown>,
      })
      .returning();
    await tx
      .update(userModelItems)
      .set({
        status: "superseded",
        supersededBy: revision!.id,
        updatedAt: edits.now ?? new Date(),
      })
      .where(eq(userModelItems.id, row.id));
    return revision!;
  });
}

/**
 * Reject a proposal. The row persists as "rejected" only to suppress
 * re-proposal until payload.suppressUntil (default 90 days), then S6 hygiene
 * hard-deletes it.
 */
export async function rejectInsight(
  db: Db,
  id: string,
  actor: string,
  opts?: { suppressUntil?: string; now?: Date },
): Promise<UserModelItemRow> {
  const row = await loadItemById(db, id);
  const payload = requireInsight(row);
  requireSubjectActor(row, actor, "rejectInsight");
  requireStatus(row, ["proposed"], "rejectInsight");

  const base = (opts?.now ?? new Date()).getTime();
  const suppressUntil =
    opts?.suppressUntil ??
    new Date(base + USER_MODEL_REJECTION_SUPPRESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const nextPayload: UserModelInsightPayload = { ...payload, suppressUntil };
  await db
    .update(userModelItems)
    .set({
      status: "rejected",
      payload: nextPayload as Record<string, unknown>,
      updatedAt: opts?.now ?? new Date(),
    })
    .where(eq(userModelItems.id, row.id));
  return { ...row, status: "rejected", payload: nextPayload as Record<string, unknown> };
}

/**
 * User-initiated HARD DELETE of an insight, including its whole superseded
 * lineage chain (walked through supersededBy in both directions).
 *
 * Why hard delete when the store otherwise keeps history: the subject's
 * personal-data removal right beats never-delete hygiene (doctrine; PARA's
 * never-delete rule does not apply to personal data the subject asks to
 * remove). Observations are NOT deleted here: they are evidence with
 * provenance, not claims, and other insights may cite them. Receipts are also
 * kept: they are the Person-Private audit trail of past compilations.
 */
export async function removeInsight(db: Db, id: string, actor: string): Promise<string[]> {
  const row = await loadItemById(db, id);
  requireInsight(row);
  requireSubjectActor(row, actor, "removeInsight");

  // One transaction: the lineage scan and the DELETE run against the same
  // snapshot, so a concurrent edit cannot mint a revision between the scan and
  // the delete that survives the hard delete.
  const ids = await db.transaction(async (tx) => {
    const scoped = await tx
      .select()
      .from(userModelItems)
      .where(
        and(
          eq(userModelItems.companyId, row.companyId),
          eq(userModelItems.userId, row.userId),
          eq(userModelItems.kind, "insight"),
        ),
      );

    const byId = new Map(scoped.map((item) => [item.id, item]));
    const lineage = new Set<string>([row.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const item of scoped) {
        const forward = item.supersededBy;
        // Forward: a chain member was superseded by `forward`, pull it in.
        if (lineage.has(item.id) && forward && byId.has(forward) && !lineage.has(forward)) {
          lineage.add(forward);
          grew = true;
        }
        // Backward: `item` was superseded by a chain member, pull it in.
        if (forward && lineage.has(forward) && !lineage.has(item.id)) {
          lineage.add(item.id);
          grew = true;
        }
      }
    }

    const removed = [...lineage];
    await tx
      .delete(userModelItems)
      .where(
        and(
          eq(userModelItems.companyId, row.companyId),
          eq(userModelItems.userId, row.userId),
          eq(userModelItems.kind, "insight"),
          inArray(userModelItems.id, removed),
        ),
      );
    return removed;
  });
  logger.info(
    { companyId: row.companyId, removedCount: ids.length },
    "user model insight lineage hard-deleted at subject request",
  );
  return ids;
}

// ---------------------------------------------------------------------------
// Tier bookkeeping: pure, mechanical, autonomous. Moves tier, never status.
// ---------------------------------------------------------------------------

export type ObservationEvidenceInput = { source: UserModelSource };

export type InsightForTierAssessment = {
  category: string;
  userConfirmedAt?: string | null;
  outcomeConfirmedAt?: string | null;
};

function evidenceDay(at: string): string {
  return at.slice(0, 10);
}

/**
 * Independence rule (doctrine): correlated observations within one session
 * count as roughly one evidence unit. Two observations share a unit when they
 * share a source id OR the same day + source kind, transitively (union-find).
 */
export function countEvidenceUnits(observations: readonly ObservationEvidenceInput[]): number {
  const parent = observations.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    parent[index] = root;
    return root;
  };
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };

  const byId = new Map<string, number>();
  const byDayKind = new Map<string, number>();
  observations.forEach((obs, index) => {
    if (obs.source.id) {
      const key = `id:${obs.source.id}`;
      const seen = byId.get(key);
      if (seen === undefined) byId.set(key, index);
      else union(index, seen);
    }
    const dayKindKey = `${obs.source.kind}:${evidenceDay(obs.source.at)}`;
    const seen = byDayKind.get(dayKindKey);
    if (seen === undefined) byDayKind.set(dayKindKey, index);
    else union(index, seen);
  });

  return new Set(observations.map((_, index) => find(index))).size;
}

/** Distinct contexts = distinct source kinds (a second domain, not more of the same). */
export function countEvidenceContexts(observations: readonly ObservationEvidenceInput[]): number {
  return new Set(observations.map((obs) => obs.source.kind)).size;
}

/**
 * Tier is confidence bookkeeping and moves autonomously; ACTIVATION never does.
 *
 * - tentative: one context.
 * - probable: evidence across >= 2 distinct sessions AND >= 2 distinct contexts.
 * - confirmed: only via explicit user confirmation (userConfirmedAt, set by an
 *   explicit user action, never by this service), EXCEPT intervention insights,
 *   which confirm by recorded outcome success (outcomeConfirmedAt; TODO(S6)
 *   wires outcomes; until then interventions cap at probable). No amount of
 *   evidence volume ever computes to "confirmed".
 */
export function assessTier(
  insight: InsightForTierAssessment,
  observations: readonly ObservationEvidenceInput[],
): UserModelTier {
  if (insight.category === "intervention") {
    if (insight.outcomeConfirmedAt) return "confirmed";
  } else if (insight.userConfirmedAt) {
    return "confirmed";
  }
  if (countEvidenceUnits(observations) >= 2 && countEvidenceContexts(observations) >= 2) {
    return "probable";
  }
  return "tentative";
}

/**
 * Recompute an insight's tier from its evidence observations and persist it.
 * Autonomous by design (no actor): tier moves as evidence accrues. Never
 * touches status: the only path to "active" is the subject approval gate.
 */
export async function reassessInsightTier(
  db: Db,
  id: string,
  opts?: { now?: Date },
): Promise<{ tier: UserModelTier; changed: boolean }> {
  const row = await loadItemById(db, id);
  const payload = requireInsight(row);
  const evidenceIds = Array.isArray(payload.evidenceIds) ? payload.evidenceIds : [];
  const observations = evidenceIds.length
    ? await db
        .select()
        .from(userModelItems)
        .where(
          and(
            eq(userModelItems.companyId, row.companyId),
            eq(userModelItems.userId, row.userId),
            eq(userModelItems.kind, "observation"),
            inArray(userModelItems.id, evidenceIds),
          ),
        )
    : [];
  const tier = assessTier(payload, observations.map((obs) => ({
    source: (obs.payload as UserModelObservationPayload).source,
  })));
  if (tier === payload.tier) return { tier, changed: false };
  await db
    .update(userModelItems)
    .set({
      payload: { ...payload, tier } as Record<string, unknown>,
      updatedAt: opts?.now ?? new Date(),
    })
    .where(eq(userModelItems.id, row.id));
  return { tier, changed: true };
}

// ---------------------------------------------------------------------------
// Selection seam: consumer-neutral; the authorization rules live HERE
// ---------------------------------------------------------------------------

export type UserModelSurface = "facilitator" | "dispatch";

/**
 * Dispatch audience states, derived from company_memberships by
 * deriveCompanyHumanAudience (services/user-model-audience.ts) against the
 * dispatch subject (issue creator, falling back to the responsible user).
 *
 * v1 rule (founder decision, 2026-08-06): dispatched agents receive person
 * context ONLY when the company has exactly one active human member and that
 * member is the subject. Dispatch output persists verbatim on
 * company-member-readable surfaces (heartbeat_runs.contextSnapshot,
 * heartbeat_run_events payloads, the company live-events WebSocket), so the
 * only audience bound dispatch can promise is the company's active human
 * membership. Anything unproven fails closed.
 *
 * Company membership is not the only reach. A project can be shared out of the
 * company by an active grant ("cross_company_grant"), or belong to a different
 * company outright ("cross_company_project"), whose members read every issue on
 * it by ownership with no grant predicate at all. Both put readers outside the
 * membership audience, so both states exist alongside the membership ones
 * (services/user-model-audience.ts).
 *
 * Every member here is producible by a real dispatch. A previous
 * "identity_missing" member was not, and was removed: the loader returns before
 * this seam when no subject resolves, logging "subject_unresolved" and writing
 * no receipt, so an audit rule by that name could only ever have zero rows. Any
 * unmodelled value still defaults down to a refusal in boundaryOmissionRule.
 */
export type UserModelDispatchAudience =
  | "sole_human_subject"
  | "multi_human_company"
  | "subject_mismatch"
  | "membership_unresolved"
  | "cross_company_grant"
  | "cross_company_project"
  | "unknown_project"
  | "project_reach_unresolved";

export type UserModelSelectionContext = {
  roomKind?: "private" | "multi_human";
  actOnBehalf?: boolean;
  /** Dispatch surface only: the derived company-audience state for the subject. */
  dispatchAudience?: UserModelDispatchAudience;
  taskHint?: string;
};

export type UserModelSelectedInsight = {
  id: string;
  statement: string;
  category: string;
  implication: string;
  tier: UserModelTier;
};

export type UserModelOmission = { id: string; rule: string };

export type UserModelSelection = {
  included: UserModelSelectedInsight[];
  omissions: UserModelOmission[];
  surface: UserModelSurface;
  compiledAt: string;
};

/**
 * Priority order for inclusion under budget (doctrine: the compiler spends
 * tokens top-down by durability of value). Category is an open string: unknown
 * categories rank above fact only, since facts are cache and least interesting.
 */
const CATEGORY_PRIORITY: Record<string, number> = {
  emerging_identity: 0,
  identity: 0,
  decision_pattern: 1,
  intervention: 2,
  preference: 3,
  state: 4,
  goal: 4,
  fact: 6,
};
const UNKNOWN_CATEGORY_PRIORITY = 5;

function categoryPriority(category: string): number {
  return CATEGORY_PRIORITY[category] ?? UNKNOWN_CATEGORY_PRIORITY;
}

/**
 * Room-kind / output-surface boundary (doctrine): insights formed in a private
 * thread never compile into rooms containing other humans, and a turn that will
 * post into other rooms (act-on-behalf) compiles to nothing. Default down: an
 * unknown room kind on the facilitator surface also compiles to nothing
 * (presence fails closed; absence-fails-open belongs at the caller).
 *
 * Dispatch (S5, v1): a dispatched task's output persists on company-readable
 * surfaces (see UserModelDispatchAudience), so the dispatch surface compiles
 * ONLY when the derived audience proves the company's one active human member
 * is the subject ("sole_human_subject"). Every other state is a named refusal:
 * a second active human ("multi_human_company"), a lone active human who is
 * not the subject ("subject_mismatch"), an active grant sharing the issue's
 * project out of the company ("cross_company_grant"), an issue sitting on a
 * project another company owns and therefore reads by ownership
 * ("cross_company_project"), an issue pointing at a project row that does not
 * exist so ownership cannot be established ("unknown_project"), or a reach
 * lookup that failed ("project_reach_unresolved"); everything else,
 * including a missing or failed membership derivation, defaults down to
 * "membership_unresolved". No roomKind ever opens dispatch, and the selection
 * receipt records every refusal that REACHES this seam, like every other
 * boundary path (see the reachability note below: not every dispatch refusal
 * reaches it).
 *
 * Act-on-behalf is NOT a blanket narrowing, and the doctrine shorthand
 * "act-on-behalf turns compile nothing" is wrong as stated. On the facilitator
 * surface the caller maps capability onto this flag FIRST: when the audience
 * is already single-subject (roomKind "private"), the capability does not
 * block the compile, because every surface that turn can reach is still
 * single-subject (resolveFacilitatorActOnBehalfForCompile,
 * services/user-model-actbehalf-compile.ts, shipped on main). What this seam
 * refuses is a turn the caller explicitly MARKED act-on-behalf.
 *
 * Dispatch is deliberately stricter than that facilitator behaviour, and the
 * asymmetry is a decision, not an oversight: no dispatch caller maps any
 * capability onto this flag, so a turn arriving marked act-on-behalf under a
 * proven "sole_human_subject" audience is an unmodelled state (a run acting
 * for someone other than the subject whose model is being compiled), and the
 * audience derivation says nothing about who that someone is. Refuse rather
 * than guess. Concretely this branch is defense in depth at the seam,
 * unreachable from any production caller (user-model-dispatch-context.ts never
 * sets actOnBehalf), and proven only by a hand-constructed unit test. If a
 * dispatch caller ever gains an act-on-behalf capability it needs its own
 * capability-to-flag resolver, decided deliberately, not a silent widening
 * here.
 *
 * Structural audience refusals outrank act_on_behalf and keep their own rule
 * names, mirroring how room_boundary outranks act_on_behalf on the facilitator
 * surface.
 *
 * Rule-name reachability, so receipt readers are not misled: every dispatch
 * rule name above is producible by real traffic. The one refusal that is NOT
 * receipted at all is a missing subject: the loader resolves the subject BEFORE
 * this seam and returns early when there is none, with a log-only refusal
 * (reason "subject_unresolved"), because with no subject there is no
 * Person-Private scope to write a receipt into. That refusal is also the MOST
 * frequent dispatch outcome (every issue-less wake), so an auditor counting
 * receipts is counting only the refusals that had a subject. See
 * services/user-model-dispatch-context.ts.
 */
function boundaryOmissionRule(
  surface: UserModelSurface,
  context: UserModelSelectionContext,
): string | null {
  if (surface === "dispatch") {
    const audience = context.dispatchAudience;
    if (audience === "sole_human_subject") {
      return context.actOnBehalf === true ? "act_on_behalf" : null;
    }
    if (
      audience === "multi_human_company"
      || audience === "subject_mismatch"
      || audience === "cross_company_grant"
      || audience === "cross_company_project"
      || audience === "unknown_project"
      || audience === "project_reach_unresolved"
    ) {
      return audience;
    }
    return "membership_unresolved";
  }
  if (surface === "facilitator" && context.roomKind === "multi_human") return "room_boundary";
  if (context.actOnBehalf === true) return "act_on_behalf";
  if (surface === "facilitator" && context.roomKind !== "private") return "room_kind_unknown";
  return null;
}

/**
 * Select the insights a compiled context for `surface` may include, and record
 * a Person-Private receipt row of what was included and why the rest was not.
 *
 * Only status "active" insights are ever includable (enforced in the WHERE
 * predicate, not post-hoc). Exclusion is upstream and structural: consumers
 * receive the selection, never the whole model.
 *
 * The dispatch surface compiles only under a proven "sole_human_subject"
 * audience (see boundaryOmissionRule); callers derive that audience with
 * deriveCompanyHumanAudience and pass it as context.dispatchAudience. taskHint
 * is recorded in the receipt (audit linkage to the dispatched task), never
 * used for ranking.
 */
export async function selectRelevantInsights(
  db: Db,
  input: {
    companyId: string;
    userId: string;
    surface: UserModelSurface;
    context: UserModelSelectionContext;
    now?: Date;
  },
): Promise<UserModelSelection> {
  const activeRows = await db
    .select()
    .from(userModelItems)
    .where(
      and(
        eq(userModelItems.companyId, input.companyId),
        eq(userModelItems.userId, input.userId),
        eq(userModelItems.kind, "insight"),
        eq(userModelItems.status, "active"),
      ),
    );

  const included: UserModelSelectedInsight[] = [];
  const omissions: UserModelOmission[] = [];
  const boundaryRule = boundaryOmissionRule(input.surface, input.context);

  if (boundaryRule) {
    for (const row of activeRows) omissions.push({ id: row.id, rule: boundaryRule });
  } else {
    const candidates = activeRows
      .map((row) => {
        const payload = row.payload as UserModelInsightPayload;
        const statement = typeof payload.statement === "string" ? payload.statement.trim() : "";
        const implication =
          typeof payload.implication === "string" ? payload.implication.trim() : "";
        if (!statement || !implication) {
          // Default down: a malformed active row compiles out, observably.
          omissions.push({ id: row.id, rule: "malformed" });
          return null;
        }
        return {
          row,
          insight: {
            id: row.id,
            statement,
            category: typeof payload.category === "string" ? payload.category : "fact",
            implication,
            tier: (payload.tier as UserModelTier) ?? "tentative",
          },
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => {
        const priority =
          categoryPriority(a.insight.category) - categoryPriority(b.insight.category);
        if (priority !== 0) return priority;
        return a.row.createdAt.getTime() - b.row.createdAt.getTime();
      });

    for (const [index, candidate] of candidates.entries()) {
      if (index < USER_MODEL_SELECTION_BUDGET) included.push(candidate.insight);
      else omissions.push({ id: candidate.insight.id, rule: "budget" });
    }
  }

  const selection: UserModelSelection = {
    included,
    omissions,
    surface: input.surface,
    compiledAt: nowIso(input.now),
  };

  // Selection receipt: Person-Private, same table, same scoping. Auditable per
  // compiled context before any receipts UI exists. If this write fails the
  // selection fails with it: a compiled context without a receipt is not allowed.
  //
  // Written unconditionally today, including for selections that consulted no
  // active rows and withheld nothing. That is tracked write amplification on
  // the hottest path, not doctrine: the doctrine is that every REFUSAL that
  // reaches this seam is receipted, and a no-op selection has no refusal to be
  // honest about.
  //
  // If that optimization is ever shipped, the ONLY safe condition is
  // `boundaryRule === null && activeRows.length === 0`. Do not gate on the
  // selection's own emptiness: omissions are only ever emitted for rows that
  // exist, so a subject with zero approved insights whose dispatch was refused
  // (say cross_company_project) produces empty `included` AND empty
  // `omissions` while still being a refusal that reached this seam. Gating on
  // those would delete exactly the receipts the doctrine above promises.
  await db
    .insert(userModelItems)
    .values({
      companyId: input.companyId,
      userId: input.userId,
      kind: "receipt",
      status: "recorded",
      payload: {
        surface: input.surface,
        includedIds: included.map((item) => item.id),
        omissions,
        context: {
          ...(input.context.roomKind ? { roomKind: input.context.roomKind } : {}),
          ...(input.context.actOnBehalf !== undefined
            ? { actOnBehalf: input.context.actOnBehalf }
            : {}),
          ...(input.context.dispatchAudience
            ? { dispatchAudience: input.context.dispatchAudience }
            : {}),
          ...(input.context.taskHint ? { taskHint: input.context.taskHint } : {}),
        },
      },
    })
    .returning();

  // Opaque ids only: never statements, never payload content.
  logger.info(
    {
      companyId: input.companyId,
      surface: input.surface,
      includedIds: included.map((item) => item.id),
      omittedCount: omissions.length,
    },
    "user model selection compiled",
  );

  return selection;
}

// ---------------------------------------------------------------------------
// Rendering: first consumer of the selection seam. Never adds information.
// ---------------------------------------------------------------------------

/**
 * Render a selection as the markdown block for a prompt. Tier maps to hedging
 * register (doctrine: the word "tier" never appears in copy): tentative and
 * probable hedge with "Based on what you have shared so far"; confirmed is
 * stated plainly. Empty selection renders to an empty string. Rendering NEVER
 * adds information beyond the selection it is given.
 */
export function renderUserModelForPrompt(selection: UserModelSelection): string {
  if (selection.included.length === 0) return "";
  const lines = selection.included.map((item) => {
    const statement = item.statement.replace(/\s+$/, "");
    const suffix = item.implication ? ` How to act: ${item.implication}` : "";
    if (item.tier === "confirmed") {
      return `- ${statement}${suffix}`;
    }
    return `- Based on what you have shared so far: ${statement}${suffix}`;
  });
  return ["## What is known about this user (approved)", "", ...lines].join("\n");
}
