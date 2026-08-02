import { describe, expect, it } from "vitest";
import { resolveTreatAsInvestigation } from "../services/conference-room-responsibility-policy.js";

describe("conference-room-responsibility-policy", () => {
  it("treats knowledge_retrieval as investigation from the responsibility block", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: {
          kind: "knowledge_retrieval",
          owner: "proxy",
          backgroundAllowed: true,
          needsApproval: false,
        },
        humanText: "Please build the checkout flow",
      }),
    ).toEqual({ treatAsInvestigation: true, source: "responsibility" });
  });

  it("does not treat produce_work as investigation even when legacy would", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: { kind: "produce_work", owner: "proxy" },
        humanText: "What did we decide about the vendor?",
        legacyInvestigationIntent: () => true,
      }),
    ).toEqual({ treatAsInvestigation: false, source: "responsibility" });
  });

  it("does not treat organization_judgment, capability_gap, or general as investigation", () => {
    for (const kind of ["organization_judgment", "capability_gap", "general"] as const) {
      expect(
        resolveTreatAsInvestigation({
          responsibility: { kind },
          humanText: "What did we decide?",
          legacyInvestigationIntent: () => true,
        }),
      ).toEqual({ treatAsInvestigation: false, source: "responsibility" });
    }
  });

  it("falls back to legacy heuristic when the block is absent", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: null,
        humanText: "What did we decide about the vendor?",
      }),
    ).toEqual({ treatAsInvestigation: true, source: "legacy_heuristic" });

    expect(
      resolveTreatAsInvestigation({
        responsibility: null,
        humanText: "Please build the checkout flow",
      }),
    ).toEqual({ treatAsInvestigation: false, source: "none" });
  });
});
