import { describe, expect, it, vi } from "vitest";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { userModelItems, type Db } from "@paperclipai/db";
import {
  USER_MODEL_SELECTION_BUDGET,
  UserModelAuthorizationError,
  UserModelValidationError,
  activateInsight,
  assessTier,
  countEvidenceContexts,
  countEvidenceUnits,
  editAndActivateInsight,
  proposeInsight,
  reassessInsightTier,
  recordObservation,
  rejectInsight,
  removeInsight,
  renderUserModelForPrompt,
  selectRelevantInsights,
  type UserModelDispatchAudience,
  type UserModelSelection,
  type UserModelSource,
} from "../services/user-model.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const dialect = new PgDialect();

const COMPANY_ID = "11111111-1111-1111-1111-111111111111";
const SUBJECT = "user-subject";
const OTHER_ACTOR = "user-intruder";

/** Render a captured drizzle predicate to real SQL + params for assertions. */
function renderPredicate(predicate: SQL | undefined): { sql: string; params: unknown[] } {
  expect(predicate, "expected a WHERE predicate, got none").toBeDefined();
  const query = dialect.sqlToQuery(predicate!);
  return { sql: query.sql, params: query.params };
}

/** Assert a captured predicate renders to exactly the same SQL as an expected one. */
function expectPredicateEquals(actual: SQL | undefined, expected: SQL): void {
  const rendered = renderPredicate(actual);
  const expectedQuery = dialect.sqlToQuery(expected);
  expect(rendered.sql).toBe(expectedQuery.sql);
  expect(rendered.params).toEqual(expectedQuery.params);
}

type Row = {
  id: string;
  companyId: string;
  userId: string;
  kind: string;
  status: string;
  payload: Record<string, unknown>;
  supersededBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type CapturedInsert = { values: Record<string, unknown> };
type CapturedUpdate = { values: Record<string, unknown>; where: SQL | undefined };
type CapturedDelete = { where: SQL | undefined };

type FakeDbState = {
  /** Queue of result sets, one entry consumed per select. */
  selectResults: Row[][];
  selectPredicates: Array<SQL | undefined>;
  inserted: CapturedInsert[];
  updates: CapturedUpdate[];
  deletes: CapturedDelete[];
  /** Count of db.transaction(cb) calls; cb receives the same capturing db. */
  transactions: number;
};

function makeState(selectResults: Row[][] = []): FakeDbState {
  return {
    selectResults,
    selectPredicates: [],
    inserted: [],
    updates: [],
    deletes: [],
    transactions: 0,
  };
}

/**
 * Fake only the DB seam (never the functions under test): capture every
 * predicate and every mutation's values so scoping can be asserted as real
 * rendered SQL.
 */
function makeDb(state: FakeDbState): Db {
  const db = {
    select: () => ({
      from: () => ({
        where: async (predicate?: SQL) => {
          state.selectPredicates.push(predicate);
          return state.selectResults.shift() ?? [];
        },
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          state.inserted.push({ values });
          return [
            {
              id: `generated-${state.inserted.length}`,
              supersededBy: null,
              createdAt: new Date("2026-08-05T10:00:00.000Z"),
              updatedAt: new Date("2026-08-05T10:00:00.000Z"),
              ...values,
            },
          ];
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (predicate?: SQL) => {
          state.updates.push({ values, where: predicate });
          return [];
        },
      }),
    }),
    delete: () => ({
      where: async (predicate?: SQL) => {
        state.deletes.push({ where: predicate });
        return [];
      },
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      state.transactions += 1;
      // The same capturing db stands in for tx: every predicate and mutation
      // inside the transaction is asserted exactly like one outside it.
      return cb(db);
    },
  };
  return db as unknown as Db;
}

function source(kind: UserModelSource["kind"], at: string, id?: string): UserModelSource {
  return { kind, at, ...(id ? { id } : {}) };
}

function insightRow(overrides: Partial<Row> = {}, payloadOverrides: Record<string, unknown> = {}): Row {
  return {
    id: "insight-1",
    companyId: COMPANY_ID,
    userId: SUBJECT,
    kind: "insight",
    status: "proposed",
    payload: {
      statement: "Commits fastest against hard external deadlines",
      category: "decision_pattern",
      temporalScope: "evolving",
      evidenceIds: ["obs-1"],
      implication: "Propose a concrete date when planning work",
      falsifier: "Deadlines pass without any change in commitment",
      tier: "tentative",
      firstObservedAt: "2026-08-01T00:00:00.000Z",
      ...payloadOverrides,
    },
    supersededBy: null,
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    ...overrides,
  };
}

function validProposal(overrides: Record<string, unknown> = {}) {
  return {
    companyId: COMPANY_ID,
    userId: SUBJECT,
    statement: "Commits fastest against hard external deadlines",
    category: "decision_pattern",
    temporalScope: "evolving" as const,
    evidenceIds: ["obs-1"],
    implication: "Propose a concrete date when planning work",
    falsifier: "Deadlines pass without any change in commitment",
    ...overrides,
  };
}

async function expectValidationError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected UserModelValidationError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(UserModelValidationError);
    expect((error as UserModelValidationError).code).toBe(code);
  }
}

describe("recordObservation", () => {
  it("records a liberal observation with provenance, scoped to company and user", async () => {
    const state = makeState();
    const row = await recordObservation(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      text: "Asked for a written recap instead of a call",
      source: source("room_message", "2026-08-05T09:00:00.000Z", "msg-1"),
    });
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values).toMatchObject({
      companyId: COMPANY_ID,
      userId: SUBJECT,
      kind: "observation",
      status: "recorded",
    });
    expect(state.inserted[0]!.values.payload).toEqual({
      text: "Asked for a written recap instead of a call",
      source: { kind: "room_message", id: "msg-1", at: "2026-08-05T09:00:00.000Z" },
    });
    expect(row.kind).toBe("observation");
  });

  it("rejects an unknown source kind", async () => {
    const state = makeState();
    await expectValidationError(
      recordObservation(makeDb(state), {
        companyId: COMPANY_ID,
        userId: SUBJECT,
        text: "text",
        source: { kind: "webhook" as never, at: "2026-08-05T09:00:00.000Z" },
      }),
      "invalid_source",
    );
    expect(state.inserted).toHaveLength(0);
  });
});

describe("proposeInsight sycophancy guards", () => {
  it("rejects a proposal without evidence ids and writes nothing", async () => {
    const state = makeState();
    await expectValidationError(
      proposeInsight(makeDb(state), validProposal({ evidenceIds: [] }) as never),
      "missing_evidence",
    );
    expect(state.inserted).toHaveLength(0);
  });

  it("rejects a proposal without an implication and writes nothing", async () => {
    const state = makeState();
    await expectValidationError(
      proposeInsight(makeDb(state), validProposal({ implication: "   " }) as never),
      "missing_implication",
    );
    expect(state.inserted).toHaveLength(0);
  });

  it("rejects a proposal without a falsifier and writes nothing", async () => {
    const state = makeState();
    await expectValidationError(
      proposeInsight(makeDb(state), validProposal({ falsifier: "" }) as never),
      "missing_falsifier",
    );
    expect(state.inserted).toHaveLength(0);
  });

  it("stores a guarded proposal as proposed and tentative, never active", async () => {
    const state = makeState();
    const row = await proposeInsight(makeDb(state), validProposal() as never);
    expect(state.inserted).toHaveLength(1);
    const values = state.inserted[0]!.values;
    expect(values).toMatchObject({
      companyId: COMPANY_ID,
      userId: SUBJECT,
      kind: "insight",
      // The only status a proposal can be born with. There is no input that
      // makes this "active": activation is a separate, subject-gated call.
      status: "proposed",
    });
    expect((values.payload as Record<string, unknown>).tier).toBe("tentative");
    expect(row.status).toBe("proposed");
  });
});

describe("activation approval gate", () => {
  it("rejects activation by a non-subject actor and mutates nothing", async () => {
    const state = makeState([[insightRow()]]);
    await expect(activateInsight(makeDb(state), "insight-1", OTHER_ACTOR)).rejects.toBeInstanceOf(
      UserModelAuthorizationError,
    );
    expect(state.updates).toHaveLength(0);
    expect(state.inserted).toHaveLength(0);
  });

  it("rejects activation with an empty actor (no system default can pass the gate)", async () => {
    const state = makeState([[insightRow()]]);
    await expect(activateInsight(makeDb(state), "insight-1", "")).rejects.toBeInstanceOf(
      UserModelAuthorizationError,
    );
    expect(state.updates).toHaveLength(0);
  });

  it("activates for the subject actor with an id-scoped update", async () => {
    const state = makeState([[insightRow()]]);
    const now = new Date("2026-08-05T12:00:00.000Z");
    const row = await activateInsight(makeDb(state), "insight-1", SUBJECT, { now });
    expect(state.updates).toHaveLength(1);
    const update = state.updates[0]!;
    expect(update.values.status).toBe("active");
    expect((update.values.payload as Record<string, unknown>).approvedAt).toBe(
      "2026-08-05T12:00:00.000Z",
    );
    expectPredicateEquals(update.where, eq(userModelItems.id, "insight-1"));
    expect(row.status).toBe("active");
  });

  it("refuses to activate a rejected insight (no resurrection path)", async () => {
    const state = makeState([[insightRow({ status: "rejected" })]]);
    await expectValidationError(
      activateInsight(makeDb(state), "insight-1", SUBJECT),
      "invalid_status",
    );
    expect(state.updates).toHaveLength(0);
  });
});

describe("editAndActivateInsight", () => {
  it("supersedes the old row with a new active revision, both id-scoped", async () => {
    const state = makeState([[insightRow()]]);
    const revision = await editAndActivateInsight(makeDb(state), "insight-1", SUBJECT, {
      statement: "Commits fastest when a peer is waiting on the result",
      now: new Date("2026-08-05T12:00:00.000Z"),
    });
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values).toMatchObject({
      companyId: COMPANY_ID,
      userId: SUBJECT,
      kind: "insight",
      status: "active",
    });
    expect((state.inserted[0]!.values.payload as Record<string, unknown>).statement).toBe(
      "Commits fastest when a peer is waiting on the result",
    );
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]!.values).toMatchObject({
      status: "superseded",
      supersededBy: revision.id,
    });
    expectPredicateEquals(state.updates[0]!.where, eq(userModelItems.id, "insight-1"));
    // Insert-revision and mark-superseded ran inside one transaction.
    expect(state.transactions).toBe(1);
  });

  it("still enforces the sycophancy guards on edited content", async () => {
    const state = makeState([[insightRow()]]);
    await expectValidationError(
      editAndActivateInsight(makeDb(state), "insight-1", SUBJECT, { implication: "  " }),
      "missing_implication",
    );
    expect(state.inserted).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it("rejects a non-subject actor before any write", async () => {
    const state = makeState([[insightRow()]]);
    await expect(
      editAndActivateInsight(makeDb(state), "insight-1", OTHER_ACTOR, { statement: "x" }),
    ).rejects.toBeInstanceOf(UserModelAuthorizationError);
    expect(state.inserted).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });
});

describe("rejectInsight", () => {
  it("sets rejected status with a 90 day suppression window, id-scoped", async () => {
    const state = makeState([[insightRow()]]);
    const now = new Date("2026-08-05T00:00:00.000Z");
    await rejectInsight(makeDb(state), "insight-1", SUBJECT, { now });
    expect(state.updates).toHaveLength(1);
    const update = state.updates[0]!;
    expect(update.values.status).toBe("rejected");
    expect((update.values.payload as Record<string, unknown>).suppressUntil).toBe(
      "2026-11-03T00:00:00.000Z",
    );
    expectPredicateEquals(update.where, eq(userModelItems.id, "insight-1"));
  });

  it("rejects a non-subject actor", async () => {
    const state = makeState([[insightRow()]]);
    await expect(rejectInsight(makeDb(state), "insight-1", OTHER_ACTOR)).rejects.toBeInstanceOf(
      UserModelAuthorizationError,
    );
    expect(state.updates).toHaveLength(0);
  });
});

describe("tier bookkeeping (pure)", () => {
  it("counts correlated same-session observations as one evidence unit", () => {
    // Same source id, even across days.
    expect(
      countEvidenceUnits([
        { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
        { source: source("room_message", "2026-08-02T09:00:00.000Z", "room-1") },
      ]),
    ).toBe(1);
    // Same day + same source kind, different ids.
    expect(
      countEvidenceUnits([
        { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
        { source: source("room_message", "2026-08-01T17:00:00.000Z", "room-2") },
      ]),
    ).toBe(1);
    // Transitive: A~B by day+kind, A~C by id: all one unit.
    expect(
      countEvidenceUnits([
        { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
        { source: source("room_message", "2026-08-01T17:00:00.000Z", "room-2") },
        { source: source("room_message", "2026-08-03T09:00:00.000Z", "room-1") },
      ]),
    ).toBe(1);
  });

  it("keeps tier tentative for correlated same-session evidence", () => {
    const tier = assessTier({ category: "decision_pattern" }, [
      { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
      { source: source("room_message", "2026-08-01T10:00:00.000Z", "room-1") },
      { source: source("room_message", "2026-08-01T11:00:00.000Z", "room-1") },
    ]);
    expect(tier).toBe("tentative");
  });

  it("keeps tier tentative for repetition without a second context", () => {
    // Two real sessions, but the same domain: more of the same conversation.
    const tier = assessTier({ category: "decision_pattern" }, [
      { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
      { source: source("room_message", "2026-08-04T09:00:00.000Z", "room-2") },
    ]);
    expect(countEvidenceContexts([{ source: source("room_message", "x") }])).toBe(1);
    expect(tier).toBe("tentative");
  });

  it("promotes to probable across sessions AND contexts", () => {
    const tier = assessTier({ category: "decision_pattern" }, [
      { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
      { source: source("recommendation_disposition", "2026-08-04T09:00:00.000Z", "rec-1") },
    ]);
    expect(tier).toBe("probable");
  });

  it("never computes confirmed from evidence volume alone", () => {
    const observations = [
      { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
      { source: source("recommendation_disposition", "2026-08-02T09:00:00.000Z", "rec-1") },
      { source: source("run", "2026-08-03T09:00:00.000Z", "run-1") },
      { source: source("room_message", "2026-08-04T09:00:00.000Z", "room-2") },
      { source: source("external_transcript", "2026-08-05T09:00:00.000Z", "ext-1") },
    ];
    expect(assessTier({ category: "decision_pattern" }, observations)).toBe("probable");
  });

  it("confirms only via explicit user confirmation for non-intervention insights", () => {
    expect(
      assessTier(
        { category: "preference", userConfirmedAt: "2026-08-05T00:00:00.000Z" },
        [{ source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") }],
      ),
    ).toBe("confirmed");
  });

  it("confirms intervention insights only by recorded outcome, not user agreement", () => {
    // User agreement is not the confirmation criterion for interventions.
    expect(
      assessTier(
        { category: "intervention", userConfirmedAt: "2026-08-05T00:00:00.000Z" },
        [
          { source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1") },
          { source: source("run", "2026-08-03T09:00:00.000Z", "run-1") },
        ],
      ),
    ).toBe("probable");
    // Recorded outcome success confirms (S6 wires the writer of outcomeConfirmedAt).
    expect(
      assessTier(
        { category: "intervention", outcomeConfirmedAt: "2026-08-05T00:00:00.000Z" },
        [{ source: source("run", "2026-08-03T09:00:00.000Z", "run-1") }],
      ),
    ).toBe("confirmed");
  });
});

describe("reassessInsightTier", () => {
  it("moves tier autonomously but never touches status, with scope-safe reads", async () => {
    const insight = insightRow(
      { status: "active" },
      { evidenceIds: ["obs-1", "obs-2"], tier: "tentative" },
    );
    const observations: Row[] = [
      {
        ...insightRow({ id: "obs-1", kind: "observation", status: "recorded" }),
        payload: {
          text: "a",
          source: source("room_message", "2026-08-01T09:00:00.000Z", "room-1"),
        },
      },
      {
        ...insightRow({ id: "obs-2", kind: "observation", status: "recorded" }),
        payload: {
          text: "b",
          source: source("recommendation_disposition", "2026-08-03T09:00:00.000Z", "rec-1"),
        },
      },
    ];
    const state = makeState([[insight], observations]);
    const result = await reassessInsightTier(makeDb(state), "insight-1");
    expect(result).toEqual({ tier: "probable", changed: true });

    // The observation read is scoped to the subject and to the evidence ids.
    expectPredicateEquals(
      state.selectPredicates[1],
      and(
        eq(userModelItems.companyId, COMPANY_ID),
        eq(userModelItems.userId, SUBJECT),
        eq(userModelItems.kind, "observation"),
        inArray(userModelItems.id, ["obs-1", "obs-2"]),
      )!,
    );

    // Tier bookkeeping is autonomous; activation never is: status is untouched.
    expect(state.updates).toHaveLength(1);
    expect(Object.keys(state.updates[0]!.values).sort()).toEqual(["payload", "updatedAt"]);
    expect((state.updates[0]!.values.payload as Record<string, unknown>).tier).toBe("probable");
    expectPredicateEquals(state.updates[0]!.where, eq(userModelItems.id, "insight-1"));
  });
});

describe("removeInsight hard delete", () => {
  it("deletes the full superseded lineage in both directions, scope and id safe", async () => {
    const oldest = insightRow({ id: "gen-1", status: "superseded", supersededBy: "gen-2" });
    const middle = insightRow({ id: "gen-2", status: "superseded", supersededBy: "gen-3" });
    const newest = insightRow({ id: "gen-3", status: "active" });
    const unrelated = insightRow({ id: "other-1", status: "active" });
    const state = makeState([[middle], [oldest, middle, newest, unrelated]]);

    const removed = await removeInsight(makeDb(state), "gen-2", SUBJECT);
    expect([...removed].sort()).toEqual(["gen-1", "gen-2", "gen-3"]);

    // The lineage scan is scoped to the subject's insights only.
    expectPredicateEquals(
      state.selectPredicates[1],
      and(
        eq(userModelItems.companyId, COMPANY_ID),
        eq(userModelItems.userId, SUBJECT),
        eq(userModelItems.kind, "insight"),
      )!,
    );

    // One DELETE, carrying company, user, kind AND the exact lineage ids.
    expect(state.deletes).toHaveLength(1);
    expectPredicateEquals(
      state.deletes[0]!.where,
      and(
        eq(userModelItems.companyId, COMPANY_ID),
        eq(userModelItems.userId, SUBJECT),
        eq(userModelItems.kind, "insight"),
        inArray(userModelItems.id, removed),
      )!,
    );
    const rendered = renderPredicate(state.deletes[0]!.where);
    expect(rendered.params).not.toContain("other-1");
    // Lineage scan and DELETE ran inside one transaction.
    expect(state.transactions).toBe(1);
  });

  it("requires the subject actor and deletes nothing otherwise", async () => {
    const state = makeState([[insightRow()]]);
    await expect(removeInsight(makeDb(state), "insight-1", OTHER_ACTOR)).rejects.toBeInstanceOf(
      UserModelAuthorizationError,
    );
    expect(state.deletes).toHaveLength(0);
  });
});

function activeInsight(id: string, category: string, createdAt: string, tier = "tentative"): Row {
  return insightRow(
    { id, status: "active", createdAt: new Date(createdAt), updatedAt: new Date(createdAt) },
    {
      statement: `Statement for ${id}`,
      category,
      implication: `Implication for ${id}`,
      tier,
    },
  );
}

/** Recorded in the dispatch receipt as audit linkage to the dispatched task. */
const DISPATCH_TASK_HINT = "33333333-3333-3333-3333-333333333333";

/**
 * Every dispatch audience except the one that opens the surface. Each must
 * refuse under its own named rule so a receipt reader can tell WHY dispatch
 * compiled nothing, not merely that it did.
 *
 * Every name here is producible by real dispatch traffic: the two membership
 * refusals, the two cross-company grant refusals, and the default-down
 * membership_unresolved. The one dispatch refusal that never reaches this seam
 * (and so never appears in any receipt) is a missing subject, which the loader
 * refuses first, log-only, as "subject_unresolved".
 */
const DISPATCH_REFUSAL_AUDIENCES: Array<Exclude<UserModelDispatchAudience, "sole_human_subject">> = [
  "multi_human_company",
  "subject_mismatch",
  "cross_company_grant",
  "cross_company_project",
  "unknown_project",
  "project_reach_unresolved",
  "membership_unresolved",
];

describe("selectRelevantInsights", () => {
  it("queries only active insights for the scoped subject", async () => {
    const state = makeState([[activeInsight("a", "preference", "2026-08-01T00:00:00.000Z")]]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "private" },
    });
    // The only-active rule lives in the WHERE predicate, not post-filtering.
    expectPredicateEquals(
      state.selectPredicates[0],
      and(
        eq(userModelItems.companyId, COMPANY_ID),
        eq(userModelItems.userId, SUBJECT),
        eq(userModelItems.kind, "insight"),
        eq(userModelItems.status, "active"),
      )!,
    );
    expect(selection.included.map((item) => item.id)).toEqual(["a"]);
    expect(selection.surface).toBe("facilitator");
  });

  it("compiles nothing into multi human rooms, with room_boundary omissions", async () => {
    const state = makeState([
      [
        activeInsight("a", "identity", "2026-08-01T00:00:00.000Z"),
        activeInsight("b", "preference", "2026-08-02T00:00:00.000Z"),
      ],
    ]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "multi_human" },
    });
    expect(selection.included).toEqual([]);
    expect(selection.omissions).toEqual([
      { id: "a", rule: "room_boundary" },
      { id: "b", rule: "room_boundary" },
    ]);
  });

  it("compiles nothing for a turn the caller marked act-on-behalf", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    // The seam refuses a turn already MARKED act-on-behalf. It is not the
    // place that decides whether the capability implies the mark: on the
    // facilitator surface a private (single-subject) room maps the capability
    // to false, so this combination never arrives from that caller either
    // (resolveFacilitatorActOnBehalfForCompile, user-model-actbehalf-compile.ts).
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "private", actOnBehalf: true },
    });
    expect(selection.included).toEqual([]);
    expect(selection.omissions).toEqual([{ id: "a", rule: "act_on_behalf" }]);
  });

  it("defaults down when the facilitator room kind is unknown (presence fails closed)", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: {},
    });
    expect(selection.included).toEqual([]);
    expect(selection.omissions).toEqual([{ id: "a", rule: "room_kind_unknown" }]);
  });

  it("defaults down on the dispatch surface when no audience was derived", async () => {
    const state = makeState([
      [
        activeInsight("a", "identity", "2026-08-01T00:00:00.000Z"),
        activeInsight("b", "preference", "2026-08-02T00:00:00.000Z"),
      ],
    ]);
    // No roomKind ever opens dispatch: only a derived dispatchAudience can, and
    // a caller supplying none is uncertainty, so presence fails closed.
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "dispatch",
      context: { roomKind: "private", taskHint: "plan the quarter" },
    });
    expect(selection.included).toEqual([]);
    expect(selection.omissions).toEqual([
      { id: "a", rule: "membership_unresolved" },
      { id: "b", rule: "membership_unresolved" },
    ]);
    // The refusal is still receipted, same as every other boundary path.
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values).toMatchObject({
      companyId: COMPANY_ID,
      userId: SUBJECT,
      kind: "receipt",
      status: "recorded",
    });
    expect(state.inserted[0]!.values.payload).toEqual({
      surface: "dispatch",
      includedIds: [],
      omissions: [
        { id: "a", rule: "membership_unresolved" },
        { id: "b", rule: "membership_unresolved" },
      ],
      context: { roomKind: "private", taskHint: "plan the quarter" },
    });
  });

  it("compiles on the dispatch surface only under a proven sole_human_subject audience", async () => {
    const state = makeState([
      [
        activeInsight("a", "identity", "2026-08-01T00:00:00.000Z"),
        activeInsight("b", "preference", "2026-08-02T00:00:00.000Z"),
      ],
    ]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "dispatch",
      context: { dispatchAudience: "sole_human_subject", taskHint: DISPATCH_TASK_HINT },
    });
    expect(selection.included.map((item) => item.id)).toEqual(["a", "b"]);
    expect(selection.omissions).toEqual([]);
    // taskHint is audit linkage in the receipt, never a ranking input.
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values.payload).toEqual({
      surface: "dispatch",
      includedIds: ["a", "b"],
      omissions: [],
      context: { dispatchAudience: "sole_human_subject", taskHint: DISPATCH_TASK_HINT },
    });
  });

  it.each(DISPATCH_REFUSAL_AUDIENCES)(
    "refuses the dispatch surface under a %s audience, receipting that named rule",
    async (dispatchAudience) => {
      const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
      const selection = await selectRelevantInsights(makeDb(state), {
        companyId: COMPANY_ID,
        userId: SUBJECT,
        surface: "dispatch",
        context: { dispatchAudience, taskHint: DISPATCH_TASK_HINT },
      });
      expect(selection.included).toEqual([]);
      expect(selection.omissions).toEqual([{ id: "a", rule: dispatchAudience }]);
      expect(state.inserted).toHaveLength(1);
      expect(state.inserted[0]!.values.payload).toEqual({
        surface: "dispatch",
        includedIds: [],
        omissions: [{ id: "a", rule: dispatchAudience }],
        context: { dispatchAudience, taskHint: DISPATCH_TASK_HINT },
      });
    },
  );

  it("refuses an act-on-behalf dispatch turn even under a sole_human_subject audience", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    // Deliberately stricter than the facilitator surface, where a
    // single-subject audience (roomKind "private") does NOT block the compile
    // even with the capability on (resolveFacilitatorActOnBehalfForCompile).
    // No dispatch caller sets actOnBehalf at all, so this branch is defense in
    // depth at the seam, unreachable from any production caller, and proven
    // only by this hand-constructed unit test.
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "dispatch",
      context: { dispatchAudience: "sole_human_subject", actOnBehalf: true },
    });
    expect(selection.included).toEqual([]);
    expect(selection.omissions).toEqual([{ id: "a", rule: "act_on_behalf" }]);
    expect(state.inserted[0]!.values.payload).toEqual({
      surface: "dispatch",
      includedIds: [],
      omissions: [{ id: "a", rule: "act_on_behalf" }],
      context: { actOnBehalf: true, dispatchAudience: "sole_human_subject" },
    });
  });

  it("keeps the structural audience rule over act_on_behalf when both would refuse", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    // Mirrors the facilitator surface, where room_boundary outranks act_on_behalf:
    // the receipt names the structural reason, which is the stronger refusal.
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "dispatch",
      context: { dispatchAudience: "multi_human_company", actOnBehalf: true },
    });
    expect(selection.omissions).toEqual([{ id: "a", rule: "multi_human_company" }]);
  });

  it("still compiles for a sole_human_subject when act-on-behalf is explicitly false", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "dispatch",
      context: { dispatchAudience: "sole_human_subject", actOnBehalf: false },
    });
    expect(selection.included.map((item) => item.id)).toEqual(["a"]);
    expect(selection.omissions).toEqual([]);
  });

  it("orders by category priority and omits beyond the budget with a budget rule", async () => {
    const rows = [
      activeInsight("fact-1", "fact", "2026-08-01T00:00:00.000Z"),
      activeInsight("fact-2", "fact", "2026-08-01T01:00:00.000Z"),
      activeInsight("goal-1", "goal", "2026-08-01T02:00:00.000Z"),
      activeInsight("state-1", "state", "2026-08-01T03:00:00.000Z"),
      activeInsight("pref-1", "preference", "2026-08-01T04:00:00.000Z"),
      activeInsight("int-1", "intervention", "2026-08-01T05:00:00.000Z"),
      activeInsight("dec-1", "decision_pattern", "2026-08-01T06:00:00.000Z"),
      activeInsight("dec-2", "decision_pattern", "2026-08-01T07:00:00.000Z"),
      activeInsight("id-1", "emerging_identity", "2026-08-01T08:00:00.000Z"),
      activeInsight("id-2", "identity", "2026-08-01T09:00:00.000Z"),
    ];
    const state = makeState([rows]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "private", taskHint: "plan the quarter" },
    });
    expect(selection.included).toHaveLength(USER_MODEL_SELECTION_BUDGET);
    expect(selection.included.map((item) => item.id)).toEqual([
      "id-1",
      "id-2",
      "dec-1",
      "dec-2",
      "int-1",
      "pref-1",
      "goal-1",
      "state-1",
    ]);
    // The two facts (lowest priority) fall out of budget.
    expect(selection.omissions).toEqual([
      { id: "fact-1", rule: "budget" },
      { id: "fact-2", rule: "budget" },
    ]);
  });

  it("persists a Person-Private receipt row for every selection", async () => {
    const state = makeState([[activeInsight("a", "preference", "2026-08-01T00:00:00.000Z")]]);
    await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "private" },
    });
    expect(state.inserted).toHaveLength(1);
    const receipt = state.inserted[0]!.values;
    expect(receipt).toMatchObject({
      companyId: COMPANY_ID,
      userId: SUBJECT,
      kind: "receipt",
      status: "recorded",
    });
    expect(receipt.payload).toEqual({
      surface: "facilitator",
      includedIds: ["a"],
      omissions: [],
      context: { roomKind: "private" },
    });
  });

  it("compiles a malformed active row out with rule malformed, observably", async () => {
    const noStatement = insightRow({ id: "bad-1", status: "active" }, { statement: "   " });
    const noImplication = insightRow({ id: "bad-2", status: "active" }, { implication: "" });
    const good = activeInsight("good-1", "preference", "2026-08-01T00:00:00.000Z");
    const state = makeState([[noStatement, noImplication, good]]);
    const selection = await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "private" },
    });
    expect(selection.included.map((item) => item.id)).toEqual(["good-1"]);
    expect(selection.omissions).toEqual([
      { id: "bad-1", rule: "malformed" },
      { id: "bad-2", rule: "malformed" },
    ]);
    // The receipt records the malformed omissions too.
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values.payload).toMatchObject({
      includedIds: ["good-1"],
      omissions: [
        { id: "bad-1", rule: "malformed" },
        { id: "bad-2", rule: "malformed" },
      ],
    });
  });

  it("fails the whole selection when the receipt write fails (no silent catch)", async () => {
    const state = makeState([[activeInsight("a", "preference", "2026-08-01T00:00:00.000Z")]]);
    const db = makeDb(state);
    // A compiled context without a receipt is not allowed: a throwing receipt
    // insert must propagate, never be swallowed.
    (db as unknown as { insert: () => unknown }).insert = () => ({
      values: () => ({
        returning: async () => {
          throw new Error("receipt write failed");
        },
      }),
    });
    await expect(
      selectRelevantInsights(db, {
        companyId: COMPANY_ID,
        userId: SUBJECT,
        surface: "facilitator",
        context: { roomKind: "private" },
      }),
    ).rejects.toThrow("receipt write failed");
  });

  it("records the boundary omissions in the receipt too", async () => {
    const state = makeState([[activeInsight("a", "identity", "2026-08-01T00:00:00.000Z")]]);
    await selectRelevantInsights(makeDb(state), {
      companyId: COMPANY_ID,
      userId: SUBJECT,
      surface: "facilitator",
      context: { roomKind: "multi_human" },
    });
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]!.values.payload).toEqual({
      surface: "facilitator",
      includedIds: [],
      omissions: [{ id: "a", rule: "room_boundary" }],
      context: { roomKind: "multi_human" },
    });
  });
});

describe("renderUserModelForPrompt", () => {
  function selection(
    included: UserModelSelection["included"],
  ): UserModelSelection {
    return { included, omissions: [], surface: "facilitator", compiledAt: "2026-08-05T00:00:00.000Z" };
  }

  it("renders an empty string for an empty selection", () => {
    expect(renderUserModelForPrompt(selection([]))).toBe("");
  });

  it("hedges tentative and probable insights and states confirmed ones plainly", () => {
    const rendered = renderUserModelForPrompt(
      selection([
        {
          id: "a",
          statement: "Prefers written recaps over calls",
          category: "preference",
          implication: "Send a written summary instead of scheduling a call",
          tier: "tentative",
        },
        {
          id: "b",
          statement: "Ships fastest against hard external deadlines",
          category: "decision_pattern",
          implication: "Propose concrete dates",
          tier: "probable",
        },
        {
          id: "c",
          statement: "Works in focused morning blocks",
          category: "preference",
          implication: "Schedule reviews after midday",
          tier: "confirmed",
        },
      ]),
    );
    expect(rendered).toContain("## What is known about this user (approved)");
    expect(rendered).toContain(
      "- Based on what you have shared so far: Prefers written recaps over calls",
    );
    expect(rendered).toContain(
      "- Based on what you have shared so far: Ships fastest against hard external deadlines",
    );
    expect(rendered).toContain("- Works in focused morning blocks");
    expect(rendered).not.toContain(
      "Based on what you have shared so far: Works in focused morning blocks",
    );
    // The internal noun never leaks into prompt copy.
    expect(rendered).not.toMatch(/tier/i);
    // Implications ride along: the renderer adds register, never information.
    expect(rendered).toContain("How to act: Send a written summary instead of scheduling a call");
  });
});
