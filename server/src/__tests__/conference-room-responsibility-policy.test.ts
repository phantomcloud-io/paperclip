import { describe, expect, it } from "vitest";
import {
  assistantOffersTaskForRetrieval,
  finalizeRoomResponsibility,
  looksLikeRecallQuestion,
  resolveAssistantNeedsOwnedInvestigation,
  resolveTreatAsInvestigation,
  resolveTreatAsInvestigationWithFinalize,
} from "../services/conference-room-responsibility-policy.js";
import { parseRoomResponsibility } from "@paperclipai/shared";

describe("conference-room-responsibility-policy", () => {
  it("treats incomplete knowledge_retrieval as investigation from the responsibility block", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: {
          kind: "knowledge_retrieval",
          owner: "proxy",
          answered: false,
          backgroundAllowed: true,
          needsApproval: false,
        },
        humanText: "Please build the checkout flow",
      }),
    ).toEqual({ treatAsInvestigation: true, source: "responsibility" });
  });

  it("does not treat complete knowledge_retrieval as investigation", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        humanText: "What did we decide about the vendor?",
      }),
    ).toEqual({ treatAsInvestigation: false, source: "responsibility" });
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

  it("synthesizes knowledge_retrieval/answered:false when block missing on investigation turns", () => {
    const result = resolveTreatAsInvestigationWithFinalize({
      parsed: parseRoomResponsibility("Would you like me to proceed?"),
      humanText: "What did we decide about the vendor?",
    });
    expect(result.synthesized).toBe(true);
    expect(result.responsibility).toEqual({
      kind: "knowledge_retrieval",
      owner: "proxy",
      answered: false,
      grounded: false,
    });
    expect(result.treatAsInvestigation).toBe(true);
    expect(result.source).toBe("synthesized_default");
  });

  it("falls back to legacy heuristic when block absent on non-investigation turns", () => {
    expect(
      resolveTreatAsInvestigationWithFinalize({
        parsed: parseRoomResponsibility("Plain reply."),
        humanText: "Please build the checkout flow",
      }),
    ).toMatchObject({
      synthesized: false,
      treatAsInvestigation: false,
      source: "none",
    });
  });

  it("falls back to legacy heuristic when block absent and human is investigation", () => {
    expect(
      resolveTreatAsInvestigation({
        responsibility: null,
        humanText: "What did we decide about the vendor?",
      }),
    ).toEqual({ treatAsInvestigation: true, source: "legacy_heuristic" });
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

  it("prefers block over English: soft refuse prose with answered:true grounded:true", () => {
    expect(
      resolveAssistantNeedsOwnedInvestigation({
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        blockValid: true,
        assistantText: "Would you like me to proceed? I don't have the specifics.",
      }),
    ).toBe(false);
  });

  it("prefers block over English: fine prose with answered:false", () => {
    expect(
      resolveAssistantNeedsOwnedInvestigation({
        responsibility: {
          kind: "knowledge_retrieval",
          answered: false,
          grounded: false,
        },
        blockValid: true,
        assistantText: "We picked Acme Cloud in March after legal review.",
      }),
    ).toBe(true);
  });

  it("finalizeRoomResponsibility synthesizes on missing block for investigation humans", () => {
    expect(
      finalizeRoomResponsibility({
        parsed: parseRoomResponsibility("No block here."),
        humanText: "Do you remember where we left off?",
      }),
    ).toEqual({
      synthesized: true,
      responsibility: {
        kind: "knowledge_retrieval",
        owner: "proxy",
        answered: false,
        grounded: false,
      },
    });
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
