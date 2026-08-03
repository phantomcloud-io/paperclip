import { describe, expect, it } from "vitest";
import {
  assistantOffersTaskForRetrieval,
  looksLikeRecallQuestion,
  resolveTreatAsInvestigation,
} from "../services/conference-room-responsibility-policy.js";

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

  it("rescues retrieval task theater when recall question got a task offer", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: null,
        humanText: "Do you remember where we led off with that?",
        assistantText: "Would you like me to create a task to follow up with the team?",
        legacyInvestigationIntent: () => false,
      }),
    ).toEqual({ treatAsInvestigation: true, source: "theater_rescue" });
  });

  it("looksLikeRecallQuestion matches recall phrasing", () => {
    expect(looksLikeRecallQuestion("Do you remember where we led off with that?")).toBe(true);
    expect(looksLikeRecallQuestion("Please build checkout")).toBe(false);
  });

  it("assistantOffersTaskForRetrieval matches create-the-task offers", () => {
    expect(
      assistantOffersTaskForRetrieval("I'll create the task now to follow up on that."),
    ).toBe(true);
    expect(assistantOffersTaskForRetrieval("We chose Acme Cloud in March.")).toBe(false);
  });

  it("rescues proceed permission theater on recall questions", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: null,
        humanText: "Do you remember where we led off with that?",
        assistantText: "Would you like me to proceed?",
        legacyInvestigationIntent: () => false,
      }),
    ).toEqual({ treatAsInvestigation: true, source: "theater_rescue" });
  });
});
