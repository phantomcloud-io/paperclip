import { describe, expect, it } from "vitest";

import {
  CODING_COMPLETION_POLICY,
  CODING_REQUIRED_OUTCOME_KINDS,
  INITIAL_VERIFIED_OUTCOME_KINDS,
  evidenceSatisfiesVerifiedOutcomePolicy,
  isTrustedVerifiedOutcomeRow,
  resolveCompletionPolicyForEvidence,
} from "./verified-outcome.js";

describe("Verified External Outcome — open structure, not a kind ceiling", () => {
  it("treats initial kinds as a seed catalog, not an exhaustive product enum", () => {
    expect(INITIAL_VERIFIED_OUTCOME_KINDS).toContain("repository_pushed");
    expect(INITIAL_VERIFIED_OUTCOME_KINDS).toContain("resource_created");
    expect(CODING_REQUIRED_OUTCOME_KINDS).toEqual(["repository_pushed"]);
  });

  it("coding lane requires repository_pushed, not merely commit_created", () => {
    const evidence = [
      { refType: "commit_created", tier: "verified_result", refId: "abc" },
    ];
    expect(resolveCompletionPolicyForEvidence(evidence)).toEqual(CODING_COMPLETION_POLICY);
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(false);
  });

  it("coding lane opens only on repository_pushed", () => {
    const evidence = [
      { refType: "commit_created", tier: "verified_result", refId: "abc" },
      { refType: "repository_pushed", tier: "verified_result", refId: "repo@refs/heads/fix" },
    ];
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(true);
  });

  it("unpushed commit facts never satisfy coding policy", () => {
    const evidence = [
      { refType: "commit_observed_unpushed", tier: "verified_result", refId: "abc" },
    ];
    expect(resolveCompletionPolicyForEvidence(evidence)).toEqual(CODING_COMPLETION_POLICY);
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(false);
  });

  it("seed non-coding kinds can satisfy when no coding-lane facts are present", () => {
    const evidence = [
      {
        refType: "resource_created",
        tier: "verified_result",
        refId: "drive:file-1",
        provider: "google_drive",
        resourceId: "file-1",
      },
    ];
    expect(resolveCompletionPolicyForEvidence(evidence)).toBeNull();
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(true);
  });

  it("new kind outside the seed catalog trusts via structure (provider + resourceId + verifiedBy)", () => {
    const evidence = [
      {
        refType: "calendar_event_created",
        tier: "verified_result",
        refId: "cal:evt-9",
        provider: "google_calendar",
        resourceId: "evt-9",
        verifiedBy: "provider_api_get",
        resultingState: { status: "confirmed" },
      },
    ];
    expect(INITIAL_VERIFIED_OUTCOME_KINDS).not.toContain("calendar_event_created");
    expect(isTrustedVerifiedOutcomeRow(evidence[0]!)).toBe(true);
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(true);
  });

  it("MUTATION: novel kind without provenance/external id stays untrusted", () => {
    const evidence = [
      { refType: "calendar_event_created", tier: "verified_result", refId: "cal:evt-9" },
    ];
    expect(isTrustedVerifiedOutcomeRow(evidence[0]!)).toBe(false);
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(false);
  });

  it("MUTATION: worker claim tier never opens the gate", () => {
    const evidence = [
      {
        refType: "repository_pushed",
        tier: "unverified_worker_claim",
        refId: "forged",
      },
    ];
    expect(evidenceSatisfiesVerifiedOutcomePolicy(evidence)).toBe(false);
  });
});
