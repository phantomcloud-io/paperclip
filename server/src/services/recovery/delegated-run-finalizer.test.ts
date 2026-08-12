import { describe, expect, it } from "vitest";
import {
  classifyPhantomFailure,
  decideDelegatedFailureReport,
  decideDelegatedSuccessFinalization,
  DELEGATED_RUN_AUTO_COMPLETE_STATUS,
  DELEGATED_RUN_REVIEW_STATUS,
  isKnowledgeUpkeepDelegatedWork,
} from "./delegated-run-finalizer.js";

describe("classifyPhantomFailure", () => {
  it.each([
    "phantom_submit_timeout",
    "phantom_unavailable",
    "phantom_rate_limited",
    "process_lost",
  ])("classifies %s as transient", (errorCode) => {
    expect(classifyPhantomFailure({ errorCode })).toBe("transient");
  });

  // Each carries a transient-looking message on purpose: without it the default
  // is terminal anyway and the row would pin nothing (independent review 2026-08-06).
  it.each([
    "phantom_auth_failed",
    "phantom_runtime_credential_missing",
    "hydration_grant_replayed",
    "workspace_validation_failed",
    "RESPONSIBLE_USER_UNAUTHORIZED",
    "RESPONSIBLE_USER_UNAVAILABLE",
  ])("classifies %s as terminal even with a transient-looking message", (errorCode) => {
    expect(classifyPhantomFailure({ errorCode, errorMessage: "ETIMEDOUT socket hang up" })).toBe(
      "terminal",
    );
  });

  it("falls back to the message when the code is the generic adapter failure", () => {
    expect(
      classifyPhantomFailure({ errorCode: "adapter_failed", errorMessage: "socket hang up" }),
    ).toBe("transient");
    expect(
      classifyPhantomFailure({ errorCode: "adapter_failed", errorMessage: "status 503" }),
    ).toBe("transient");
    expect(
      classifyPhantomFailure({ errorCode: "adapter_failed", errorMessage: "HTTP 401" }),
    ).toBe("terminal");
  });

  it("does not treat an incidental number as an HTTP status", () => {
    // Regression: a bare 502 inside unrelated prose must not buy a retry.
    expect(classifyPhantomFailure({ errorMessage: "failed at step 502 of the plan" })).toBe(
      "terminal",
    );
    expect(classifyPhantomFailure({ errorMessage: "processed 429 records then aborted" })).toBe(
      "terminal",
    );
  });

  it("never lets a responsible-user denial buy a retry via its message", () => {
    // These are the real RESPONSIBLE_USER_DENIAL_CODES. An earlier revision used
    // a made-up "responsible_user_denied" string, so denials retried.
    expect(
      classifyPhantomFailure({
        errorCode: "RESPONSIBLE_USER_UNAUTHORIZED",
        errorMessage: "ETIMEDOUT",
      }),
    ).toBe("terminal");
    expect(
      classifyPhantomFailure({
        errorCode: "RESPONSIBLE_USER_UNAVAILABLE",
        errorMessage: "socket hang up",
      }),
    ).toBe("terminal");
  });

  it("prefers the authorization signal when a message carries both", () => {
    expect(
      classifyPhantomFailure({ errorMessage: "request timed out: invalid credentials" }),
    ).toBe("terminal");
    expect(
      classifyPhantomFailure({ errorMessage: "responsible user denied the run after a timeout" }),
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

describe("isKnowledgeUpkeepDelegatedWork", () => {
  it("matches plugin-operation origins and wiki maintainer agents", () => {
    expect(
      isKnowledgeUpkeepDelegatedWork({
        originKind: "plugin:paperclipai.plugin-llm-wiki:operation",
      }),
    ).toBe(true);
    expect(isKnowledgeUpkeepDelegatedWork({ agentName: "Wiki Maintainer" })).toBe(true);
    expect(
      isKnowledgeUpkeepDelegatedWork({
        billingCode: "plugin-llm-wiki:maintenance",
      }),
    ).toBe(true);
    expect(isKnowledgeUpkeepDelegatedWork({ issueTitle: "index-refresh" })).toBe(true);
    expect(
      isKnowledgeUpkeepDelegatedWork({
        agentName: "Engineer",
        issueTitle: "Ship hiring plan",
      }),
    ).toBe(false);
  });
});

describe("decideDelegatedSuccessFinalization", () => {
  it("hands the issue to the responsible human with a real reviewer path", () => {
    const decision = decideDelegatedSuccessFinalization({
      isPhantomRouted: true,
      humanReviewOwnerUserId: "user-7",
    });
    expect(decision.kind).toBe("handoff_to_human");
    if (decision.kind !== "handoff_to_human") throw new Error("unreachable");
    expect(decision.issueStatus).toBe(DELEGATED_RUN_REVIEW_STATUS);
    expect(decision.ownerUserId).toBe("user-7");
  });

  it("auto-completes knowledge upkeep without a human review notice", () => {
    const decision = decideDelegatedSuccessFinalization({
      isPhantomRouted: true,
      humanReviewOwnerUserId: "user-7",
      isKnowledgeUpkeep: true,
    });
    expect(decision.kind).toBe("auto_complete");
    if (decision.kind !== "auto_complete") throw new Error("unreachable");
    expect(decision.issueStatus).toBe(DELEGATED_RUN_AUTO_COMPLETE_STATUS);
  });

  it("auto-completes knowledge upkeep even when no human owner is available", () => {
    expect(
      decideDelegatedSuccessFinalization({
        isPhantomRouted: true,
        humanReviewOwnerUserId: null,
        isKnowledgeUpkeep: true,
      }).kind,
    ).toBe("auto_complete");
  });

  it("leaves a non-phantom run to the corrective agent wake", () => {
    expect(
      decideDelegatedSuccessFinalization({
        isPhantomRouted: false,
        humanReviewOwnerUserId: "user-7",
      }).kind,
    ).toBe("skip");
  });

  it.each([[null], [""], ["   "]])(
    "fails closed rather than manufacture a review state with no reviewer (%p)",
    (owner) => {
      const decision = decideDelegatedSuccessFinalization({
        isPhantomRouted: true,
        humanReviewOwnerUserId: owner,
      });
      expect(decision.kind).toBe("skip");
      if (decision.kind !== "skip") throw new Error("unreachable");
      expect(decision.reason).toContain("no human review owner");
    },
  );
});

describe("decideDelegatedFailureReport", () => {
  function report(overrides: Partial<Parameters<typeof decideDelegatedFailureReport>[0]> = {}) {
    return decideDelegatedFailureReport({
      isPhantomRouted: true,
      outcome: "failed",
      transientRetryQueued: false,
      runSummaryCommentExists: false,
      issueCommentsSuppressed: false,
      ...overrides,
    });
  }

  it.each([["failed"], ["cancelled"], ["timed_out"]] as const)(
    "reports a terminal %s run on the issue",
    (outcome) => {
      expect(report({ outcome }).kind).toBe("comment");
    },
  );

  it("skips non-phantom runs", () => {
    expect(report({ isPhantomRouted: false }).kind).toBe("skip");
  });

  it("respects an explicit comment suppression policy", () => {
    expect(report({ issueCommentsSuppressed: true }).kind).toBe("skip");
  });

  it("skips only while a retry was actually queued", () => {
    expect(report({ transientRetryQueued: true }).kind).toBe("skip");
    // An exhausted or unschedulable retry must still be reported.
    expect(report({ transientRetryQueued: false }).kind).toBe("comment");
  });

  it("does not double-post", () => {
    expect(report({ runSummaryCommentExists: true }).kind).toBe("skip");
  });
});
