import { describe, expect, it } from "vitest";
import {
  classifyPhantomFailure,
  decideDelegatedRunFinalization,
  DELEGATED_RUN_REVIEW_STATUS,
} from "./delegated-run-finalizer.js";

const RUN = { id: "run-1", companyId: "co-1", agentId: "agent-1" };

function issue(overrides: Partial<Parameters<typeof decideDelegatedRunFinalization>[0]["issue"]> = {}) {
  return {
    id: "issue-1",
    companyId: "co-1",
    status: "in_progress",
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    executionState: null,
    ...overrides,
  } as NonNullable<Parameters<typeof decideDelegatedRunFinalization>[0]["issue"]>;
}

function decide(overrides: Partial<Parameters<typeof decideDelegatedRunFinalization>[0]> = {}) {
  return decideDelegatedRunFinalization({
    run: RUN,
    issue: issue(),
    outcome: "succeeded",
    isPhantomRouted: true,
    transientRetryQueued: false,
    runSummaryCommentExists: false,
    ...overrides,
  });
}

describe("classifyPhantomFailure", () => {
  it.each([
    "phantom_submit_timeout",
    "phantom_unavailable",
    "phantom_rate_limited",
    "process_lost",
  ])("classifies %s as transient", (errorCode) => {
    expect(classifyPhantomFailure({ errorCode })).toBe("transient");
  });

  it.each([
    "phantom_auth_failed",
    "phantom_runtime_credential_missing",
    "hydration_grant_replayed",
    "workspace_validation_failed",
  ])("classifies %s as terminal", (errorCode) => {
    expect(classifyPhantomFailure({ errorCode })).toBe("terminal");
  });

  it("falls back to the message when no code is present", () => {
    expect(classifyPhantomFailure({ errorMessage: "socket hang up" })).toBe("transient");
    expect(classifyPhantomFailure({ errorMessage: "503 Service Unavailable" })).toBe("transient");
    expect(classifyPhantomFailure({ errorMessage: "401 Unauthorized" })).toBe("terminal");
  });

  it("prefers the authorization signal when a message carries both", () => {
    expect(
      classifyPhantomFailure({ errorMessage: "request timed out: invalid credentials" }),
    ).toBe("terminal");
  });

  it("defaults unknown failures to terminal so nothing loops", () => {
    expect(classifyPhantomFailure({ errorCode: "totally_unknown_code" })).toBe("terminal");
    expect(classifyPhantomFailure({ errorMessage: "something odd happened" })).toBe("terminal");
    expect(classifyPhantomFailure({})).toBe("terminal");
  });

  it("lets an explicit terminal code win over a transient-looking message", () => {
    expect(
      classifyPhantomFailure({ errorCode: "phantom_auth_failed", errorMessage: "timed out" }),
    ).toBe("terminal");
  });
});

describe("decideDelegatedRunFinalization", () => {
  it("hands an unreported successful run to a human for review", () => {
    const decision = decide();
    expect(decision.kind).toBe("finalize_for_review");
    if (decision.kind !== "finalize_for_review") throw new Error("unreachable");
    expect(decision.issueStatus).toBe(DELEGATED_RUN_REVIEW_STATUS);
    expect(decision.postRunSummaryComment).toBe(true);
  });

  it.each([["failed"], ["cancelled"]] as const)(
    "posts a run summary comment on a terminal %s run",
    (outcome) => {
      const decision = decide({ outcome });
      expect(decision.kind).toBe("comment_only");
      if (decision.kind !== "comment_only") throw new Error("unreachable");
      expect(decision.postRunSummaryComment).toBe(true);
    },
  );

  it("does not double-post a failure comment that already exists", () => {
    expect(decide({ outcome: "failed", runSummaryCommentExists: true }).kind).toBe("skip");
  });

  it("skips while a transient retry owns the next action", () => {
    expect(decide({ outcome: "failed", transientRetryQueued: true }).kind).toBe("skip");
  });

  it("skips non-phantom runs entirely", () => {
    expect(decide({ isPhantomRouted: false }).kind).toBe("skip");
  });

  it("skips when the run has no issue", () => {
    expect(decide({ issue: null }).kind).toBe("skip");
  });

  it("skips on company scope mismatch", () => {
    expect(decide({ issue: issue({ companyId: "other-co" }) }).kind).toBe("skip");
  });

  it.each([["done"], ["cancelled"], ["in_review"], ["blocked"]])(
    "treats issue status %s as the agent's self-report",
    (status) => {
      expect(decide({ issue: issue({ status }) }).kind).toBe("skip");
    },
  );

  it("treats execution policy state as a self-report", () => {
    expect(decide({ issue: issue({ executionState: { currentParticipant: "u1" } }) }).kind).toBe(
      "skip",
    );
  });

  it("skips human-owned issues", () => {
    expect(decide({ issue: issue({ assigneeUserId: "user-9" }) }).kind).toBe("skip");
  });

  it("skips when the issue was reassigned away from the run agent", () => {
    expect(decide({ issue: issue({ assigneeAgentId: "agent-other" }) }).kind).toBe("skip");
  });
});
