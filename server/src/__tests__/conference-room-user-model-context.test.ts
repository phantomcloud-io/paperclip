import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  deriveFacilitatorRoomKind,
  loadUserModelMarkdownForFacilitatorTurn,
} from "../services/conference-room-user-model-context.js";
import { buildFacilitatorSystemPrompt } from "../services/conference-room-facilitator-stream.js";
import { logger } from "../middleware/logger.js";

// Fake ONLY the logging sink; the selection seam under test stays real.
vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const COMPANY_ID = "11111111-1111-1111-1111-111111111111";
const ROOM_ID = "22222222-2222-2222-2222-222222222222";
const SUBJECT = "user-subject";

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

type FakeDbState = {
  /** Queue of result sets, one entry consumed per select. */
  selectResults: Row[][];
  inserted: Array<Record<string, unknown>>;
  /** When set, the next select rejects with this error (store-read failure). */
  selectError: Error | null;
};

/**
 * Fake only the DB seam, never the functions under test: this file imports the
 * REAL selectRelevantInsights (via loadUserModelMarkdownForFacilitatorTurn) and
 * the REAL renderer, and fakes only the rows the store would return.
 */
function makeDb(state: FakeDbState): Db {
  const db = {
    select: () => ({
      from: () => ({
        where: async () => {
          if (state.selectError) throw state.selectError;
          return state.selectResults.shift() ?? [];
        },
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          state.inserted.push(values);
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
  };
  return db as unknown as Db;
}

function activeInsightRow(id: string, statement: string, implication: string): Row {
  return {
    id,
    companyId: COMPANY_ID,
    userId: SUBJECT,
    kind: "insight",
    status: "active",
    payload: {
      statement,
      category: "decision_pattern",
      temporalScope: "evolving",
      evidenceIds: ["obs-1"],
      implication,
      falsifier: "The pattern stops appearing",
      tier: "tentative",
      firstObservedAt: "2026-08-01T00:00:00.000Z",
      approvedAt: "2026-08-02T00:00:00.000Z",
    },
    supersededBy: null,
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    updatedAt: new Date("2026-08-02T00:00:00.000Z"),
  };
}

function turnInput(overrides: Partial<Parameters<typeof loadUserModelMarkdownForFacilitatorTurn>[1]> = {}) {
  return {
    companyId: COMPANY_ID,
    roomId: ROOM_ID,
    userId: SUBJECT,
    roomKind: "private" as const,
    actOnBehalf: false,
    ...overrides,
  };
}

describe("deriveFacilitatorRoomKind (company-membership audience)", () => {
  /**
   * Fake ONLY the membership rows the store would return. Room member rows do
   * not appear anywhere here on purpose: owners/admins read projectless rooms
   * with no member row and eligible company members auto-join on first
   * access, so the audience derives from company_memberships alone.
   */
  function makeMembershipDb(result: Array<{ principalId: string }> | Error): Db {
    return {
      select: () => ({
        from: () => ({
          where: async () => {
            if (result instanceof Error) throw result;
            return result;
          },
        }),
      }),
    } as unknown as Db;
  }

  /** A db that fails the test if the derivation queries it at all. */
  function makeUntouchableDb(): Db {
    return {
      select: () => {
        throw new Error("derivation must not query for this input");
      },
    } as unknown as Db;
  }

  it("classifies a projectless room in a solo-human company as private", async () => {
    expect(
      await deriveFacilitatorRoomKind(makeMembershipDb([{ principalId: SUBJECT }]), {
        companyId: COMPANY_ID,
        roomProjectId: null,
        actorUserId: SUBJECT,
      }),
    ).toBe("private");
  });

  it("classifies multi_human when the company has a second active human, regardless of room member rows", async () => {
    // The room may well show a single member row for the subject; a second
    // active human anywhere in the company can still read this room (silent
    // owner/admin read, auto-join on first access), so it is multi_human.
    expect(
      await deriveFacilitatorRoomKind(
        makeMembershipDb([{ principalId: SUBJECT }, { principalId: "user-other" }]),
        { companyId: COMPANY_ID, roomProjectId: null, actorUserId: SUBJECT },
      ),
    ).toBe("multi_human");
  });

  it("classifies multi_human when the lone active human is not the acting user", async () => {
    expect(
      await deriveFacilitatorRoomKind(
        makeMembershipDb([{ principalId: "user-other" }]),
        { companyId: COMPANY_ID, roomProjectId: null, actorUserId: SUBJECT },
      ),
    ).toBe("multi_human");
  });

  it("yields undefined when the membership lookup fails (seam then fails closed)", async () => {
    expect(
      await deriveFacilitatorRoomKind(makeMembershipDb(new Error("connection reset")), {
        companyId: COMPANY_ID,
        roomProjectId: null,
        actorUserId: SUBJECT,
      }),
    ).toBeUndefined();
    const warned = vi
      .mocked(logger.warn)
      .mock.calls.find(([, message]) => message === "user-model: audience lookup failed");
    expect(warned).toBeDefined();
  });

  it("yields undefined on contradictory data (zero active humans while a human acts)", async () => {
    expect(
      await deriveFacilitatorRoomKind(makeMembershipDb([]), {
        companyId: COMPANY_ID,
        roomProjectId: null,
        actorUserId: SUBJECT,
      }),
    ).toBeUndefined();
  });

  it("yields undefined without querying when the actor is unknown", async () => {
    expect(
      await deriveFacilitatorRoomKind(makeUntouchableDb(), {
        companyId: COMPANY_ID,
        roomProjectId: null,
        actorUserId: null,
      }),
    ).toBeUndefined();
  });

  it("classifies any project-bound room multi_human without querying", async () => {
    expect(
      await deriveFacilitatorRoomKind(makeUntouchableDb(), {
        companyId: COMPANY_ID,
        roomProjectId: "33333333-3333-3333-3333-333333333333",
        actorUserId: SUBJECT,
      }),
    ).toBe("multi_human");
  });
});

describe("loadUserModelMarkdownForFacilitatorTurn (real selection seam, fake rows)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("compiles active insights in a private room and reaches the assembled prompt", async () => {
    const state: FakeDbState = {
      selectResults: [
        [
          activeInsightRow(
            "insight-1",
            "Commits fastest against hard external deadlines",
            "Propose a concrete date when planning work",
          ),
        ],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(makeDb(state), turnInput());

    expect(markdown).toBeDefined();
    expect(markdown).toContain("What is known about this user (approved)");
    expect(markdown).toContain("Commits fastest against hard external deadlines");

    // Route-level composition: the block the population path produced lands in
    // the real assembled system prompt.
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      userModelMarkdown: markdown,
    });
    expect(prompt).toContain(
      "Apply the following about this person to how you respond this turn",
    );
    expect(prompt).toContain("Commits fastest against hard external deadlines");

    // Receipt persistence stayed inside the seam (one receipt row written).
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({ kind: "receipt", userId: SUBJECT });

    // Included ids logged, opaque, with rule counts, on the compiled turn.
    const compiled = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: compiled");
    expect(compiled).toBeDefined();
    expect(compiled![0]).toMatchObject({
      companyId: COMPANY_ID,
      roomId: ROOM_ID,
      includedIds: ["insight-1"],
      omissionRuleCounts: {},
      roomKind: "private",
      actOnBehalf: false,
    });
  });

  it("compiles nothing in a multi-human room even with active insights", async () => {
    const state: FakeDbState = {
      selectResults: [
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(
      makeDb(state),
      turnInput({ roomKind: "multi_human" }),
    );

    expect(markdown).toBeUndefined();
    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      includedIds: [],
      omissionRuleCounts: { room_boundary: 1 },
      roomKind: "multi_human",
    });
  });

  it("compiles nothing when roomKind is underivable (presence fails closed)", async () => {
    const state: FakeDbState = {
      selectResults: [
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(
      makeDb(state),
      turnInput({ roomKind: undefined }),
    );

    expect(markdown).toBeUndefined();
    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      omissionRuleCounts: { room_kind_unknown: 1 },
      roomKind: null,
    });
  });

  it("compiles nothing on an act-on-behalf turn even in a private room", async () => {
    const state: FakeDbState = {
      selectResults: [
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(
      makeDb(state),
      turnInput({ actOnBehalf: true }),
    );

    expect(markdown).toBeUndefined();
    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      omissionRuleCounts: { act_on_behalf: 1 },
      actOnBehalf: true,
    });
  });

  it("logs empty and proceeds without a block when the model has no rows", async () => {
    const state: FakeDbState = { selectResults: [[]], inserted: [], selectError: null };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(makeDb(state), turnInput());

    expect(markdown).toBeUndefined();
    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({ includedIds: [], omissionRuleCounts: {} });
  });

  it("fails open with a log when the store read fails (turn proceeds without person context)", async () => {
    const state: FakeDbState = {
      selectResults: [],
      inserted: [],
      selectError: new Error("connection reset"),
    };

    const markdown = await loadUserModelMarkdownForFacilitatorTurn(makeDb(state), turnInput());

    expect(markdown).toBeUndefined();
    const unavailable = vi
      .mocked(logger.warn)
      .mock.calls.find(([, message]) => message === "user-model: unavailable");
    expect(unavailable).toBeDefined();
    expect(unavailable![0]).toMatchObject({ companyId: COMPANY_ID, roomId: ROOM_ID });
    expect((unavailable![0] as { err: Error }).err.message).toBe("connection reset");
    // No receipt row and no throw: absence fails open.
    expect(state.inserted).toHaveLength(0);
  });
});
