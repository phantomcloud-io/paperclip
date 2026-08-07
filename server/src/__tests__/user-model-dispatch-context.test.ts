import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  loadUserModelMarkdownForDispatch,
  resolveDispatchSubjectUserId,
} from "../services/user-model-dispatch-context.js";
import { buildPaperclipTaskMarkdown } from "../services/heartbeat.js";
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
const ISSUE_ID = "33333333-3333-3333-3333-333333333333";
const RUN_ID = "44444444-4444-4444-4444-444444444444";
const PROJECT_ID = "55555555-5555-5555-5555-555555555555";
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
  /**
   * Queued select results in call order. Dispatch calls membership first
   * (audience derivation), then active insights (selection seam).
   */
  selectResults: unknown[][];
  inserted: Array<Record<string, unknown>>;
  selectError: Error | null;
  /** 1-based index of the select that rejects; defaults to the first. */
  selectErrorAfter?: number;
};

/**
 * Fake only the DB seam: this file imports the REAL
 * loadUserModelMarkdownForDispatch (and thus real audience derivation + real
 * selectRelevantInsights + real renderer), and fakes only the rows the store
 * would return.
 */
function makeDb(state: FakeDbState): Db {
  let selectCount = 0;
  const runSelect = async () => {
    selectCount += 1;
    // Fail exactly one select: the first by default, or the nth when the case
    // needs an earlier lookup to succeed before the failure under test.
    if (state.selectError && selectCount === (state.selectErrorAfter ?? 1)) {
      throw state.selectError;
    }
    return state.selectResults.shift() ?? [];
  };
  const whereStage = () => {
    const promise = runSelect();
    return Object.assign(promise, { limit: () => promise });
  };
  const db = {
    select: () => ({
      from: () => ({
        // Thenable so `await ...where(...)` works, with `.limit()` for the
        // reach query. A plain async `where` would make deriveProjectReach
        // throw and silently fail closed, which would look like a passing test
        // while proving nothing. leftJoin mirrors the reach query's shape.
        where: whereStage,
        leftJoin: () => ({ where: whereStage }),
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
              createdAt: new Date("2026-08-06T10:00:00.000Z"),
              updatedAt: new Date("2026-08-06T10:00:00.000Z"),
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

function dispatchInput(
  overrides: Partial<Parameters<typeof loadUserModelMarkdownForDispatch>[1]> = {},
) {
  return {
    companyId: COMPANY_ID,
    issueId: ISSUE_ID,
    // Explicit: with no project there is no cross-company grant surface, so
    // deriveProjectReach short-circuits and queues no select. Cases that
    // exercise grant reach pass PROJECT_ID and queue a grant result.
    projectId: null,
    runId: RUN_ID,
    createdByUserId: SUBJECT,
    responsibleUserId: null,
    ...overrides,
  };
}

describe("resolveDispatchSubjectUserId", () => {
  it("prefers creator, falls back to responsible, else null", () => {
    expect(
      resolveDispatchSubjectUserId({
        createdByUserId: SUBJECT,
        responsibleUserId: "other",
      }),
    ).toBe(SUBJECT);
    expect(
      resolveDispatchSubjectUserId({
        createdByUserId: null,
        responsibleUserId: "responsible-user",
      }),
    ).toBe("responsible-user");
    expect(
      resolveDispatchSubjectUserId({
        createdByUserId: "  ",
        responsibleUserId: null,
      }),
    ).toBeNull();
  });
});

describe("loadUserModelMarkdownForDispatch (real selection seam, fake rows)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("compiles active insights for sole-human + subject creator and reaches task markdown", async () => {
    const state: FakeDbState = {
      selectResults: [
        [{ principalId: SUBJECT }],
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

    const markdown = await loadUserModelMarkdownForDispatch(makeDb(state), dispatchInput());

    expect(markdown).toBeDefined();
    expect(markdown).toContain("What is known about this user (approved)");
    expect(markdown).toContain("Commits fastest against hard external deadlines");

    // Single assembly point: the compiled block lands in buildPaperclipTaskMarkdown
    // next to knowledge, before the assignment footer.
    const taskMarkdown = buildPaperclipTaskMarkdown({
      issue: {
        id: ISSUE_ID,
        identifier: "PHA-100",
        title: "Ship the dispatch wiring",
        workMode: "standard",
        description: null,
      },
      knowledgeMarkdown: "Relevant Company Knowledge:\n- path: wiki/ops.md",
      userModelMarkdown: markdown,
    });
    expect(taskMarkdown).toContain("Relevant Company Knowledge");
    expect(taskMarkdown).toContain("What is known about this user (approved)");
    expect(taskMarkdown).toContain("Commits fastest against hard external deadlines");
    expect(taskMarkdown!.indexOf("What is known about this user (approved)")).toBeLessThan(
      taskMarkdown!.indexOf("Use this task context as the current assignment."),
    );
    expect(taskMarkdown!.indexOf("Relevant Company Knowledge")).toBeLessThan(
      taskMarkdown!.indexOf("What is known about this user (approved)"),
    );

    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      userId: SUBJECT,
      payload: {
        surface: "dispatch",
        includedIds: ["insight-1"],
        context: {
          dispatchAudience: "sole_human_subject",
          taskHint: ISSUE_ID,
        },
      },
    });

    const compiled = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: compiled");
    expect(compiled).toBeDefined();
    expect(compiled![0]).toMatchObject({
      companyId: COMPANY_ID,
      issueId: ISSUE_ID,
      runId: RUN_ID,
      includedIds: ["insight-1"],
      omissionRuleCounts: {},
      dispatchAudience: "sole_human_subject",
    });
  });

  it("refuses a sole-human company when the issue's project is shared cross-company", async () => {
    const state: FakeDbState = {
      // Membership proves sole_human_subject, then the reach query returns the
      // company's own project WITH an active grant: shared out of the company
      // the membership described.
      selectResults: [
        [{ principalId: SUBJECT }],
        [{ projectCompanyId: COMPANY_ID, activeGrantId: "grant-1" }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ projectId: PROJECT_ID }),
    );

    expect(markdown).toBeUndefined();
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      userId: SUBJECT,
      payload: {
        surface: "dispatch",
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "cross_company_grant" }],
        context: { dispatchAudience: "cross_company_grant" },
      },
    });
  });

  it("still compiles for a sole-human company when the project carries no active grant", async () => {
    const state: FakeDbState = {
      // Same shape, but the company owns the project and no active grant
      // joined: reach is still the company, so the narrowing must NOT fire for
      // every projected issue.
      selectResults: [
        [{ principalId: SUBJECT }],
        [{ projectCompanyId: COMPANY_ID, activeGrantId: null }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ projectId: PROJECT_ID }),
    );

    expect(markdown).toContain("Statement");
    expect(state.inserted[0]).toMatchObject({
      payload: {
        includedIds: ["insight-1"],
        context: { dispatchAudience: "sole_human_subject" },
      },
    });
  });

  it("refuses when the issue sits on a project another company owns", async () => {
    const state: FakeDbState = {
      // No grant row joined at all (the revoked-grant shape), but the project
      // belongs to somebody else, who reads it by ownership.
      selectResults: [
        [{ principalId: SUBJECT }],
        [{ projectCompanyId: "company-other", activeGrantId: null }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ projectId: PROJECT_ID }),
    );

    expect(markdown).toBeUndefined();
    expect(state.inserted[0]).toMatchObject({
      payload: {
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "cross_company_project" }],
        context: { dispatchAudience: "cross_company_project" },
      },
    });
  });

  it("refuses under unknown_project when the project row is missing (ownership unprovable)", async () => {
    const state: FakeDbState = {
      selectResults: [
        [{ principalId: SUBJECT }],
        [],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ projectId: PROJECT_ID }),
    );

    expect(markdown).toBeUndefined();
    expect(state.inserted[0]).toMatchObject({
      payload: { context: { dispatchAudience: "unknown_project" } },
    });
  });

  it("fails closed when the reach lookup itself fails", async () => {
    const state: FakeDbState = {
      selectResults: [
        [{ principalId: SUBJECT }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: new Error("connection reset"),
      // Membership succeeds; the SECOND select (project reach) throws.
      selectErrorAfter: 2,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ projectId: PROJECT_ID }),
    );

    expect(markdown).toBeUndefined();
    expect(state.inserted[0]).toMatchObject({
      payload: {
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "project_reach_unresolved" }],
        context: { dispatchAudience: "project_reach_unresolved" },
      },
    });
  });

  it("compiles nothing in a multi-human company even with active insights", async () => {
    const state: FakeDbState = {
      selectResults: [
        [{ principalId: SUBJECT }, { principalId: "user-other" }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(makeDb(state), dispatchInput());

    expect(markdown).toBeUndefined();
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      payload: {
        surface: "dispatch",
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "multi_human_company" }],
        context: { dispatchAudience: "multi_human_company" },
      },
    });

    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      includedIds: [],
      omissionRuleCounts: { multi_human_company: 1 },
      dispatchAudience: "multi_human_company",
    });
  });

  it("compiles nothing when the lone active human is not the subject (subject_mismatch)", async () => {
    const state: FakeDbState = {
      // One active human member, but a different person from the issue's
      // creator: the model belongs to the subject, the audience does not.
      selectResults: [
        [{ principalId: "user-other" }],
        [activeInsightRow("insight-1", "Statement", "Implication")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(makeDb(state), dispatchInput());

    expect(markdown).toBeUndefined();
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      userId: SUBJECT,
      payload: {
        surface: "dispatch",
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "subject_mismatch" }],
        context: { dispatchAudience: "subject_mismatch" },
      },
    });

    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      includedIds: [],
      omissionRuleCounts: { subject_mismatch: 1 },
      dispatchAudience: "subject_mismatch",
    });
  });

  it("compiles nothing when the company has zero active humans (contradictory data fails closed)", async () => {
    const state: FakeDbState = {
      // A human subject exists on the issue, so an empty active-human
      // membership set is contradictory, not a solo company.
      selectResults: [[], [activeInsightRow("insight-1", "Statement", "Implication")]],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(makeDb(state), dispatchInput());

    expect(markdown).toBeUndefined();
    expect(state.inserted[0]).toMatchObject({
      payload: {
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "membership_unresolved" }],
        context: { dispatchAudience: "membership_unresolved" },
      },
    });
  });

  it("resolves the subject from responsibleUserId when the creator is absent", async () => {
    const RESPONSIBLE = "user-responsible";
    const state: FakeDbState = {
      selectResults: [
        [{ principalId: RESPONSIBLE }],
        [activeInsightRow("insight-1", "Prefers written briefs", "Send a brief before dispatch")],
      ],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ createdByUserId: null, responsibleUserId: RESPONSIBLE }),
    );

    expect(markdown).toContain("Prefers written briefs");
    // The receipt is written into the responsible user's Person-Private scope,
    // because that is whose model was consulted.
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      userId: RESPONSIBLE,
      payload: { context: { dispatchAudience: "sole_human_subject" } },
    });
  });

  it("refuses log-only, with no receipt, when the issue has no creator or responsible user", async () => {
    const state: FakeDbState = {
      selectResults: [],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(
      makeDb(state),
      dispatchInput({ createdByUserId: null, responsibleUserId: null }),
    );

    expect(markdown).toBeUndefined();
    // No subject means no Person-Private home for a receipt: this refusal is
    // observable in logs only, and is the most frequent dispatch outcome.
    expect(state.inserted).toHaveLength(0);

    const refused = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: dispatch compiles nothing");
    expect(refused).toBeDefined();
    expect(refused![0]).toMatchObject({
      companyId: COMPANY_ID,
      issueId: ISSUE_ID,
      runId: RUN_ID,
      // Named for what it is, and distinct from every receipted rule name:
      // this early return is the one dispatch refusal that writes no receipt.
      reason: "subject_unresolved",
    });
  });

  it("compiles nothing when membership lookup fails (presence fails closed)", async () => {
    const state: FakeDbState = {
      // First select is audience derivation: throw. deriveCompanyHumanAudience
      // catches and returns membership_unresolved; selection then runs.
      selectResults: [[activeInsightRow("insight-1", "Statement", "Implication")]],
      inserted: [],
      selectError: new Error("connection reset"),
    };

    // Custom db: first where throws, subsequent selectResults shift.
    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: async () => {
            selectCount += 1;
            if (selectCount === 1) throw new Error("connection reset");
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
                createdAt: new Date("2026-08-06T10:00:00.000Z"),
                updatedAt: new Date("2026-08-06T10:00:00.000Z"),
                ...values,
              },
            ];
          },
        }),
      }),
    } as unknown as Db;

    const markdown = await loadUserModelMarkdownForDispatch(db, dispatchInput());

    expect(markdown).toBeUndefined();
    const warned = vi
      .mocked(logger.warn)
      .mock.calls.find(([, message]) => message === "user-model: audience lookup failed");
    expect(warned).toBeDefined();

    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      payload: {
        includedIds: [],
        omissions: [{ id: "insight-1", rule: "membership_unresolved" }],
        context: { dispatchAudience: "membership_unresolved" },
      },
    });

    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      omissionRuleCounts: { membership_unresolved: 1 },
      dispatchAudience: "membership_unresolved",
    });
  });

  it("logs empty and proceeds without a block when the model has no active insights", async () => {
    const state: FakeDbState = {
      selectResults: [[{ principalId: SUBJECT }], []],
      inserted: [],
      selectError: null,
    };

    const markdown = await loadUserModelMarkdownForDispatch(makeDb(state), dispatchInput());

    expect(markdown).toBeUndefined();
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      kind: "receipt",
      payload: {
        surface: "dispatch",
        includedIds: [],
        omissions: [],
        context: { dispatchAudience: "sole_human_subject" },
      },
    });

    const empty = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === "user-model: empty");
    expect(empty).toBeDefined();
    expect(empty![0]).toMatchObject({
      includedIds: [],
      omissionRuleCounts: {},
      dispatchAudience: "sole_human_subject",
    });

    // Task assembly still proceeds with no person-context block.
    const taskMarkdown = buildPaperclipTaskMarkdown({
      issue: {
        id: ISSUE_ID,
        identifier: "PHA-100",
        title: "Empty model still dispatches",
        workMode: "standard",
        description: null,
      },
      userModelMarkdown: markdown,
    });
    expect(taskMarkdown).toContain("Use this task context as the current assignment.");
    expect(taskMarkdown).not.toContain("What is known about this user");
  });

  it("fails open with a log when the insight store read fails (task proceeds without person context)", async () => {
    const state: FakeDbState = {
      selectResults: [[{ principalId: SUBJECT }]],
      inserted: [],
      selectError: null,
    };

    let selectCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: async () => {
            selectCount += 1;
            if (selectCount === 1) return [{ principalId: SUBJECT }];
            throw new Error("connection reset");
          },
        }),
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            state.inserted.push(values);
            return [values];
          },
        }),
      }),
    } as unknown as Db;

    const markdown = await loadUserModelMarkdownForDispatch(db, dispatchInput());

    expect(markdown).toBeUndefined();
    const unavailable = vi
      .mocked(logger.warn)
      .mock.calls.find(([, message]) => message === "user-model: unavailable");
    expect(unavailable).toBeDefined();
    expect(unavailable![0]).toMatchObject({
      companyId: COMPANY_ID,
      issueId: ISSUE_ID,
      runId: RUN_ID,
    });
    expect((unavailable![0] as { err: Error }).err.message).toBe("connection reset");
    // No receipt row and no throw: absence fails open.
    expect(state.inserted).toHaveLength(0);
  });
});
