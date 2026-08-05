/**
 * S4 approval routes: real route handlers + the REAL user-model service,
 * against a fake DB seam only (never the service functions themselves).
 * The fake db keeps an in-memory table and actually evaluates every rendered
 * WHERE predicate, so subject-scoping and expected-company binding are
 * exercised as behavior, not asserted as wiring.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { userModelRoutes } from "../routes/user-model.js";
import { errorHandler } from "../middleware/index.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  httpLogger: vi.fn(),
}));

const dialect = new PgDialect();

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const SUBJECT = "user-subject";
const OTHER_USER = "user-intruder";

const PROPOSAL_ID = "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROPOSAL_ID_2 = "aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTIVE_ID = "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_USERS_ID = "ccccccc1-cccc-4ccc-8ccc-cccccccccccc";
const CHAIN_OLD_ID = "ddddddd1-dddd-4ddd-8ddd-dddddddddddd";
const CHAIN_NEW_ID = "ddddddd2-dddd-4ddd-8ddd-dddddddddddd";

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

const COLUMN_TO_FIELD: Record<string, keyof Row> = {
  id: "id",
  company_id: "companyId",
  user_id: "userId",
  kind: "kind",
  status: "status",
  superseded_by: "supersededBy",
};

/**
 * Evaluate a drizzle predicate against a row by rendering it to SQL + params.
 * Supports the only shapes this stack produces: `"col" = $n` and
 * `"col" in ($n, ...)` joined by `and`. Anything else fails loudly so a new
 * predicate shape can never silently pass.
 */
function rowMatches(row: Row, predicate: SQL | undefined): boolean {
  if (!predicate) return true;
  const query = dialect.sqlToQuery(predicate);
  let sql = query.sql.trim();
  if (sql.startsWith("(") && sql.endsWith(")")) sql = sql.slice(1, -1);
  return sql.split(" and ").every((condition) => {
    const trimmed = condition.trim();
    const eqMatch = trimmed.match(/^"user_model_items"\."(\w+)" = \$(\d+)$/);
    if (eqMatch) {
      const field = COLUMN_TO_FIELD[eqMatch[1]!];
      if (!field) throw new Error(`unsupported column in fake db predicate: ${trimmed}`);
      return row[field] === query.params[Number(eqMatch[2]) - 1];
    }
    const inMatch = trimmed.match(/^"user_model_items"\."(\w+)" in \((.+)\)$/);
    if (inMatch) {
      const field = COLUMN_TO_FIELD[inMatch[1]!];
      if (!field) throw new Error(`unsupported column in fake db predicate: ${trimmed}`);
      const values = inMatch[2]!.split(",").map((placeholder) => {
        const n = placeholder.trim().match(/^\$(\d+)$/);
        if (!n) throw new Error(`unsupported placeholder in fake db predicate: ${placeholder}`);
        return query.params[Number(n[1]) - 1];
      });
      return values.includes(row[field]);
    }
    throw new Error(`unsupported condition in fake db predicate: ${trimmed}`);
  });
}

type FakeDbState = {
  rows: Row[];
  inserted: Array<Record<string, unknown>>;
  updates: Array<{ values: Record<string, unknown>; where: SQL | undefined }>;
  deletes: Array<SQL | undefined>;
  generatedCount: number;
};

function makeState(rows: Row[]): FakeDbState {
  return { rows, inserted: [], updates: [], deletes: [], generatedCount: 0 };
}

/** Fake ONLY the db seam: a real in-memory table with predicate evaluation. */
function makeDb(state: FakeDbState): Db {
  const db = {
    select: () => ({
      from: () => ({
        where: async (predicate?: SQL) =>
          state.rows.filter((row) => rowMatches(row, predicate)).map((row) => ({ ...row })),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          state.generatedCount += 1;
          const row: Row = {
            id: `eeeeeee${state.generatedCount}-eeee-4eee-8eee-eeeeeeeeeeee`,
            supersededBy: null,
            createdAt: new Date("2026-08-05T12:00:00.000Z"),
            updatedAt: new Date("2026-08-05T12:00:00.000Z"),
            ...(values as Partial<Row>),
          } as Row;
          state.rows.push(row);
          state.inserted.push(values);
          return [{ ...row }];
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (predicate?: SQL) => {
          state.updates.push({ values, where: predicate });
          for (const row of state.rows) {
            if (rowMatches(row, predicate)) Object.assign(row, values);
          }
          return [];
        },
      }),
    }),
    delete: () => ({
      where: async (predicate?: SQL) => {
        state.deletes.push(predicate);
        state.rows = state.rows.filter((row) => !rowMatches(row, predicate));
        return [];
      },
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return db as unknown as Db;
}

function insightRow(overrides: Partial<Row> = {}, payloadOverrides: Record<string, unknown> = {}): Row {
  return {
    id: PROPOSAL_ID,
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

function boardActor(overrides: Record<string, unknown> = {}) {
  return {
    type: "board",
    userId: SUBJECT,
    source: "session",
    isInstanceAdmin: false,
    companyIds: [COMPANY_ID],
    memberships: [{ companyId: COMPANY_ID, membershipRole: "member", status: "active" }],
    ...overrides,
  };
}

/**
 * Viewer-role member: read-only for company resources, but these routes are
 * person-scoped (subject-owned rows), so the viewer must still pass the gate.
 */
function viewerActor() {
  return boardActor({
    memberships: [{ companyId: COMPANY_ID, membershipRole: "viewer", status: "active" }],
  });
}

/** Agent acting on behalf of the subject user (delegated impersonation). */
function delegatedAgentActor() {
  return {
    type: "agent",
    agentId: "agent-1",
    companyId: COMPANY_ID,
    source: "agent_key",
    onBehalfOfUserId: SUBJECT,
    onBehalfOfMemberships: [
      { companyId: COMPANY_ID, membershipRole: "member", status: "active" },
    ],
  };
}

function createApp(db: Db, actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as never;
    next();
  });
  app.use("/api", userModelRoutes(db));
  app.use(errorHandler);
  return app;
}

const PLAIN_SHAPE_KEYS = ["category", "createdAt", "id", "statement", "status", "tier"];

describe("user model approval routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /companies/:companyId/user-model/proposals", () => {
    it("lists only the subject's proposed insights, oldest first, in plain shape", async () => {
      const state = makeState([
        insightRow({ id: PROPOSAL_ID_2, createdAt: new Date("2026-08-03T00:00:00.000Z") }),
        insightRow({ id: PROPOSAL_ID, createdAt: new Date("2026-08-01T00:00:00.000Z") }),
        insightRow({ id: ACTIVE_ID, status: "active" }),
        insightRow({ id: OTHER_USERS_ID, userId: OTHER_USER }),
        insightRow({ id: CHAIN_OLD_ID, kind: "observation", status: "recorded" }),
      ]);
      const res = await request(createApp(makeDb(state), boardActor())).get(
        `/api/companies/${COMPANY_ID}/user-model/proposals`,
      );

      expect(res.status).toBe(200);
      expect(res.body.map((item: { id: string }) => item.id)).toEqual([PROPOSAL_ID, PROPOSAL_ID_2]);
      for (const item of res.body) {
        // Plain JSON only: no evidence ids, implication, falsifier, payload dump.
        expect(Object.keys(item).sort()).toEqual(PLAIN_SHAPE_KEYS);
      }
      expect(res.body[0]).toMatchObject({
        statement: "Commits fastest against hard external deadlines",
        category: "decision_pattern",
        tier: "tentative",
        status: "proposed",
        createdAt: "2026-08-01T00:00:00.000Z",
      });
    });

    it("caps the listing at 20 proposals", async () => {
      const rows = Array.from({ length: 25 }, (_, index) =>
        insightRow({
          id: `${String(index).padStart(8, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
          createdAt: new Date(Date.UTC(2026, 7, 1, index)),
        }),
      );
      const res = await request(createApp(makeDb(makeState(rows)), boardActor())).get(
        `/api/companies/${COMPANY_ID}/user-model/proposals`,
      );
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(20);
      expect(res.body[0].id).toBe("00000000-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    });

    it("rejects unauthenticated callers", async () => {
      const res = await request(createApp(makeDb(makeState([])), { type: "none" })).get(
        `/api/companies/${COMPANY_ID}/user-model/proposals`,
      );
      expect(res.status).toBe(401);
    });

    it("rejects agent actors even for their own company", async () => {
      const res = await request(
        createApp(makeDb(makeState([insightRow()])), {
          type: "agent",
          agentId: "agent-1",
          companyId: COMPANY_ID,
          source: "agent_key",
        }),
      ).get(`/api/companies/${COMPANY_ID}/user-model/proposals`);
      expect(res.status).toBe(403);
    });

    it("rejects board users without membership in the path company", async () => {
      const res = await request(
        createApp(
          makeDb(makeState([insightRow()])),
          boardActor({
            companyIds: [OTHER_COMPANY_ID],
            memberships: [
              { companyId: OTHER_COMPANY_ID, membershipRole: "member", status: "active" },
            ],
          }),
        ),
      ).get(`/api/companies/${COMPANY_ID}/user-model/proposals`);
      expect(res.status).toBe(403);
    });

    it("rejects board users whose membership in the path company is not active", async () => {
      const res = await request(
        createApp(
          makeDb(makeState([insightRow()])),
          boardActor({
            memberships: [
              { companyId: COMPANY_ID, membershipRole: "member", status: "invited" },
            ],
          }),
        ),
      ).get(`/api/companies/${COMPANY_ID}/user-model/proposals`);
      expect(res.status).toBe(403);
    });
  });

  describe("GET /companies/:companyId/user-model/insights", () => {
    it("lists only the subject's active insights", async () => {
      const state = makeState([
        insightRow({ id: ACTIVE_ID, status: "active" }),
        insightRow({ id: PROPOSAL_ID, status: "proposed" }),
        insightRow({ id: PROPOSAL_ID_2, status: "rejected" }),
        insightRow({ id: OTHER_USERS_ID, status: "active", userId: OTHER_USER }),
      ]);
      const res = await request(createApp(makeDb(state), boardActor())).get(
        `/api/companies/${COMPANY_ID}/user-model/insights`,
      );
      expect(res.status).toBe(200);
      expect(res.body.map((item: { id: string }) => item.id)).toEqual([ACTIVE_ID]);
      expect(Object.keys(res.body[0]).sort()).toEqual(PLAIN_SHAPE_KEYS);
    });
  });

  describe("POST .../insights/:id/keep", () => {
    it("activates the subject's proposed insight", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`,
      );

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("active");
      expect(Object.keys(res.body).sort()).toEqual(PLAIN_SHAPE_KEYS);

      const stored = state.rows.find((row) => row.id === PROPOSAL_ID)!;
      expect(stored.status).toBe("active");
      // The approval is the subject's own action, recorded by the service.
      expect(stored.payload.approvedAt).toBeTruthy();
    });

    it("returns 404 for another user's row and mutates nothing", async () => {
      const state = makeState([insightRow({ id: OTHER_USERS_ID, userId: OTHER_USER })]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${OTHER_USERS_ID}/keep`,
      );
      expect(res.status).toBe(404);
      expect(state.updates).toHaveLength(0);
      expect(state.rows[0]!.status).toBe("proposed");
    });

    it("returns 404 when the row lives in a different company than the path (expected-company binding)", async () => {
      const state = makeState([insightRow({ companyId: OTHER_COMPANY_ID })]);
      const actor = boardActor({
        companyIds: [COMPANY_ID, OTHER_COMPANY_ID],
        memberships: [
          { companyId: COMPANY_ID, membershipRole: "member", status: "active" },
          { companyId: OTHER_COMPANY_ID, membershipRole: "member", status: "active" },
        ],
      });
      const res = await request(createApp(makeDb(state), actor)).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`,
      );
      expect(res.status).toBe(404);
      expect(state.updates).toHaveLength(0);
    });

    it("returns 404 for a malformed id without touching the db", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/not-a-uuid/keep`,
      );
      expect(res.status).toBe(404);
    });

    it("returns 409 with a plain message when the insight is already active", async () => {
      const state = makeState([insightRow({ status: "active" })]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`,
      );
      expect(res.status).toBe(409);
      // Plain language only: no internal function names or status vocabulary.
      expect(res.body.error).toBe("This item is not awaiting a decision");
    });

    it("rejects agent actors before any read or write", async () => {
      const state = makeState([insightRow()]);
      const res = await request(
        createApp(makeDb(state), {
          type: "agent",
          agentId: "agent-1",
          companyId: COMPANY_ID,
          source: "agent_key",
        }),
      ).post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`);
      expect(res.status).toBe(403);
      expect(state.updates).toHaveLength(0);
      expect(state.rows[0]!.status).toBe("proposed");
    });
  });

  describe("POST .../insights/:id/edit", () => {
    it("supersedes the old row and activates the edited revision", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), boardActor()))
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/edit`)
        .send({ statement: "Commits fastest when a peer is waiting on the result" });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("active");
      expect(res.body.statement).toBe("Commits fastest when a peer is waiting on the result");
      expect(Object.keys(res.body).sort()).toEqual(PLAIN_SHAPE_KEYS);

      const oldRow = state.rows.find((row) => row.id === PROPOSAL_ID)!;
      expect(oldRow.status).toBe("superseded");
      expect(oldRow.supersededBy).toBe(res.body.id);

      const revision = state.rows.find((row) => row.id === res.body.id)!;
      expect(revision.status).toBe("active");
      // The sycophancy-guard fields survive the edit (service semantics).
      expect(revision.payload.evidenceIds).toEqual(["obs-1"]);
      expect(revision.payload.implication).toBe("Propose a concrete date when planning work");
    });

    it("rejects an empty statement with 400 and writes nothing", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), boardActor()))
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/edit`)
        .send({ statement: "   " });
      expect(res.status).toBe(400);
      expect(state.inserted).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
    });

    it("returns 404 for another user's row", async () => {
      const state = makeState([insightRow({ id: OTHER_USERS_ID, userId: OTHER_USER })]);
      const res = await request(createApp(makeDb(state), boardActor()))
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${OTHER_USERS_ID}/edit`)
        .send({ statement: "rewritten by an intruder" });
      expect(res.status).toBe(404);
      expect(state.inserted).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
    });

    it("returns 401, not 400, when an unauthenticated caller sends an invalid body", async () => {
      // Auth runs before body validation: no body-contract probing while logged out.
      const res = await request(createApp(makeDb(makeState([insightRow()])), { type: "none" }))
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/edit`)
        .send({});
      expect(res.status).toBe(401);
    });

    it("returns 403, not 400, when an agent sends an invalid body", async () => {
      const res = await request(
        createApp(makeDb(makeState([insightRow()])), {
          type: "agent",
          agentId: "agent-1",
          companyId: COMPANY_ID,
          source: "agent_key",
        }),
      )
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/edit`)
        .send({});
      expect(res.status).toBe(403);
    });
  });

  describe("POST .../insights/:id/dismiss", () => {
    it("rejects the proposal and records a suppression window, never shown to the client", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/dismiss`,
      );

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("rejected");
      expect(Object.keys(res.body).sort()).toEqual(PLAIN_SHAPE_KEYS);

      const stored = state.rows.find((row) => row.id === PROPOSAL_ID)!;
      expect(stored.status).toBe("rejected");
      expect(stored.payload.suppressUntil).toBeTruthy();
    });

    it("returns 409 with a plain message when the insight is not a proposal", async () => {
      const state = makeState([insightRow({ status: "active" })]);
      const res = await request(createApp(makeDb(state), boardActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/dismiss`,
      );
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("This item is not awaiting a decision");
    });
  });

  describe("DELETE .../insights/:id", () => {
    it("hard-deletes the full superseded lineage and returns the removed ids", async () => {
      const state = makeState([
        insightRow({ id: CHAIN_OLD_ID, status: "superseded", supersededBy: CHAIN_NEW_ID }),
        insightRow({ id: CHAIN_NEW_ID, status: "active" }),
        insightRow({ id: PROPOSAL_ID }),
        insightRow({ id: OTHER_USERS_ID, userId: OTHER_USER, status: "active" }),
      ]);
      const res = await request(createApp(makeDb(state), boardActor())).delete(
        `/api/companies/${COMPANY_ID}/user-model/insights/${CHAIN_NEW_ID}`,
      );

      expect(res.status).toBe(200);
      expect([...res.body.removedIds].sort()).toEqual([CHAIN_OLD_ID, CHAIN_NEW_ID].sort());

      const remainingIds = state.rows.map((row) => row.id).sort();
      // The unrelated proposal and the other user's row survive the hard delete.
      expect(remainingIds).toEqual([PROPOSAL_ID, OTHER_USERS_ID].sort());
    });

    it("returns 404 for another user's row and deletes nothing", async () => {
      const state = makeState([insightRow({ id: OTHER_USERS_ID, userId: OTHER_USER })]);
      const res = await request(createApp(makeDb(state), boardActor())).delete(
        `/api/companies/${COMPANY_ID}/user-model/insights/${OTHER_USERS_ID}`,
      );
      expect(res.status).toBe(404);
      expect(state.deletes).toHaveLength(0);
      expect(state.rows).toHaveLength(1);
    });

    it("rejects agent actors", async () => {
      const state = makeState([insightRow()]);
      const res = await request(
        createApp(makeDb(state), {
          type: "agent",
          agentId: "agent-1",
          companyId: COMPANY_ID,
          source: "agent_key",
        }),
      ).delete(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}`);
      expect(res.status).toBe(403);
      expect(state.deletes).toHaveLength(0);
    });
  });

  describe("person-scoped role gate: viewer-role members act on their own rows", () => {
    // Doctrine: these are subject-owned Person-Private rows, so the company
    // write-role gate does not apply; an active viewer membership is enough.
    it("lets a viewer keep their own proposal", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), viewerActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`,
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("active");
    });

    it("lets a viewer edit their own proposal", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), viewerActor()))
        .post(`/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/edit`)
        .send({ statement: "Commits fastest when a peer is waiting on the result" });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("active");
    });

    it("lets a viewer dismiss their own proposal", async () => {
      const state = makeState([insightRow()]);
      const res = await request(createApp(makeDb(state), viewerActor())).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/dismiss`,
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("rejected");
    });

    it("lets a viewer hard-delete their own insight", async () => {
      const state = makeState([insightRow({ status: "active" })]);
      const res = await request(createApp(makeDb(state), viewerActor())).delete(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.removedIds).toEqual([PROPOSAL_ID]);
      expect(state.rows).toHaveLength(0);
    });

    it("still rejects a viewer whose only membership is in another company", async () => {
      const state = makeState([insightRow()]);
      const actor = boardActor({
        memberships: [
          { companyId: OTHER_COMPANY_ID, membershipRole: "viewer", status: "active" },
        ],
      });
      const res = await request(createApp(makeDb(state), actor)).post(
        `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}/keep`,
      );
      expect(res.status).toBe(403);
      expect(state.updates).toHaveLength(0);
    });
  });

  describe("delegated impersonation: agent acting on behalf of the subject", () => {
    // An agent carrying onBehalfOfUserId equal to the subject (with an active
    // delegated membership) is still an agent: the approval gate is a human
    // gate, so every mutation route rejects it before any read or write.
    it("rejects the delegated agent on every mutation route", async () => {
      const state = makeState([insightRow()]);
      const app = createApp(makeDb(state), delegatedAgentActor());
      const base = `/api/companies/${COMPANY_ID}/user-model/insights/${PROPOSAL_ID}`;

      const keep = await request(app).post(`${base}/keep`);
      const edit = await request(app)
        .post(`${base}/edit`)
        .send({ statement: "delegated rewrite attempt" });
      const dismiss = await request(app).post(`${base}/dismiss`);
      const remove = await request(app).delete(base);

      for (const res of [keep, edit, dismiss, remove]) {
        expect(res.status).toBe(403);
      }
      expect(state.inserted).toHaveLength(0);
      expect(state.updates).toHaveLength(0);
      expect(state.deletes).toHaveLength(0);
      expect(state.rows[0]!.status).toBe("proposed");
    });
  });
});
