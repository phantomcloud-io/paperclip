/**
 * Generic terminal gate — not Git-specific.
 *
 * Invariant under test: attached completion policy unmet → cannot finalize succeeded.
 * Coding/`repository_pushed` is exercised as one policy instance; a non-code policy
 * proves the same seam without naming Git.
 */

import { describe, expect, it } from "vitest";
import type { VerifiedOutcomeCompletionPolicy } from "@paperclipai/shared";

import {
  REQUIRED_VERIFIED_OUTCOME_UNSATISFIED_CODE,
  applyRequiredVerifiedOutcomeSuccessGate,
  evaluateRequiredVerifiedOutcomeBan,
} from "../services/required-verified-outcome-gate.js";

const MESSAGE_SENT_POLICY: VerifiedOutcomeCompletionPolicy = {
  requireAnyOf: ["message_sent"],
};

describe("required verified-outcome terminal gate (generic)", () => {
  it("does not ban when no policy is attached", () => {
    expect(
      evaluateRequiredVerifiedOutcomeBan({
        policy: null,
        evidence: [],
      }).ban,
    ).toBe(false);
    expect(
      applyRequiredVerifiedOutcomeSuccessGate({
        outcome: "succeeded",
        policy: null,
        evidence: [],
      }).outcome,
    ).toBe("succeeded");
  });

  it("bans succeeded when a non-code required outcome is unmet", () => {
    const ban = evaluateRequiredVerifiedOutcomeBan({
      policy: MESSAGE_SENT_POLICY,
      evidence: [
        {
          refType: "resource_created",
          tier: "verified_result",
          refId: "doc-1",
          provider: "google_drive",
          resourceId: "doc-1",
          verifiedBy: "provider_api_get",
        },
      ],
    });
    expect(ban.ban).toBe(true);
    if (!ban.ban) throw new Error("expected ban");
    expect(ban.code).toBe(REQUIRED_VERIFIED_OUTCOME_UNSATISFIED_CODE);
  });

  it("allows succeeded when the required non-code outcome is trusted", () => {
    const gated = applyRequiredVerifiedOutcomeSuccessGate({
      outcome: "succeeded",
      policy: MESSAGE_SENT_POLICY,
      evidence: [
        {
          refType: "message_sent",
          tier: "verified_result",
          refId: "msg-1",
          provider: "gmail",
          resourceId: "msg-1",
          verifiedBy: "provider_api_get",
        },
      ],
    });
    expect(gated.outcome).toBe("succeeded");
    expect(gated.ban.ban).toBe(false);
  });

  it("coding specialization instance: repository_pushed policy unmet demotes success", () => {
    const codingPolicy: VerifiedOutcomeCompletionPolicy = {
      requireAnyOf: ["repository_pushed"],
    };
    const gated = applyRequiredVerifiedOutcomeSuccessGate({
      outcome: "succeeded",
      policy: codingPolicy,
      evidence: [
        {
          refType: "commit_observed_unpushed",
          tier: "verified_result",
          refId: "fb6176c0bb585b9a988b1486b90615dbbb84b7f1",
        },
      ],
      describeUnsatisfied: () => ({
        code: "repository_delivery_not_pushed",
        reason: "committed_not_pushed",
        message: "local commit never reached the remote",
      }),
    });
    expect(gated.outcome).toBe("failed");
    expect(gated.ban.ban).toBe(true);
    if (!gated.ban.ban) throw new Error("expected ban");
    expect(gated.ban.code).toBe("repository_delivery_not_pushed");
  });

  it("MUTATION: stripping the policy check would allow dishonest success — seam must call evidenceSatisfies", () => {
    // If someone "fixes" the gate by ignoring evidence, this shape must stay banned.
    const gated = applyRequiredVerifiedOutcomeSuccessGate({
      outcome: "succeeded",
      policy: MESSAGE_SENT_POLICY,
      evidence: [],
    });
    expect(gated.outcome).toBe("failed");
  });
});
