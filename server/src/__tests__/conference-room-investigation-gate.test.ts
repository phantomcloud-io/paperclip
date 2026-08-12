import { describe, expect, it } from "vitest";
import {
  INVESTIGATION_OWNERSHIP_FALLBACK,
  applyInvestigationQuietCompetenceGate,
  isInvestigationIntent,
  isWeakInvestigationReply,
  resolveLatestHumanMessageBody,
  stripTaskTheaterProse,
} from "../services/conference-room-investigation-gate.js";

const DOGFOOD_HUMAN =
  "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent. Do you know what option we chose?";
const DOGFOOD_ASSISTANT_SOFT_REFUSE =
  "I currently do not have the details on that specific option chosen for the CICD agents and migration for the worker pool and scaling policy for the Phantom Agent.";

describe("conference-room-investigation-gate", () => {
  describe("isInvestigationIntent", () => {
    it("classifies recall and status questions as investigation", () => {
      expect(isInvestigationIntent("What did we decide about the vendor?")).toBe(true);
      expect(isInvestigationIntent("Which vendor did we pick for hosting?")).toBe(true);
      expect(isInvestigationIntent("What's the status of the migration?")).toBe(true);
      expect(isInvestigationIntent("Did legal approve the terms?")).toBe(true);
      expect(isInvestigationIntent("Where is the runbook for deploys?")).toBe(true);
      expect(isInvestigationIntent("Do we have a policy on refunds?")).toBe(true);
    });

    it("does not classify produce requests as investigation", () => {
      expect(isInvestigationIntent("Build the login page this week")).toBe(false);
      expect(isInvestigationIntent("Please create a task to refactor billing")).toBe(false);
      expect(isInvestigationIntent("Can you hire a designer for the marketing site")).toBe(false);
      expect(isInvestigationIntent("Write the API spec for checkout")).toBe(false);
    });

    it("ignores short affirmatives", () => {
      expect(isInvestigationIntent("yes")).toBe(false);
      expect(isInvestigationIntent("go ahead")).toBe(false);
    });

    it("classifies conversational lead-in recall questions as investigation (LEGACY EXIT)", () => {
      expect(
        isInvestigationIntent(
          "Hey, um, do you know the decision or the option we chose when we were talking about the circle or the CICD agent and the worker pool for Phantom Agent?",
        ),
      ).toBe(true);
    });

    it("classifies do-you-remember recall as investigation (LEGACY EXIT)", () => {
      expect(isInvestigationIntent("Do you remember where we led off with that?")).toBe(true);
    });

    it("strips Proxy addressing before recall classification (LEGACY EXIT)", () => {
      expect(
        isInvestigationIntent(
          "Hey, Proxy, um, we were working on the migration. Do you remember where we left off with that?",
        ),
      ).toBe(true);
    });

    it("classifies curious-about recall without trailing question (dogfood)", () => {
      const dogfoodHumanFull =
        "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent. Do you know what option we chose?";
      const dogfoodHumanVoice =
        "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent.";

      expect(isInvestigationIntent(dogfoodHumanFull)).toBe(true);
      expect(isInvestigationIntent(dogfoodHumanVoice)).toBe(true);
    });

    it("classifies founder Pass B imperative discovery as investigation", () => {
      const passB =
        "Look into why so many of our open tasks are blocked. What was the top blocker pattern? Get back to me when you know. Don't create a task!";
      expect(isInvestigationIntent(passB)).toBe(true);
      expect(isInvestigationIntent("Look into why so many of our open tasks are blocked.")).toBe(
        true,
      );
      expect(isInvestigationIntent("Find out what was the top blocker pattern.")).toBe(true);
      expect(isInvestigationIntent("Investigate the blocker pattern and get back to me when you know.")).toBe(
        true,
      );
    });

    it("does not let don't-create negate investigation intent", () => {
      expect(
        isInvestigationIntent(
          "What was the top blocker pattern among open tasks? Don't create a task!",
        ),
      ).toBe(true);
      expect(isInvestigationIntent("Don't create a task to refactor billing")).toBe(false);
    });

    it("classifies mid-string questions as investigation", () => {
      expect(
        isInvestigationIntent(
          "For our board health review: What was the top blocker pattern among open tasks?",
        ),
      ).toBe(true);
    });
  });

  describe("ownership fallback hygiene", () => {
    it("does not use the enqueue sync string without a job id", async () => {
      const { INVESTIGATION_ENQUEUE_SYNC_STRING } = await import(
        "../services/owned-work-investigation.js"
      );
      expect(INVESTIGATION_OWNERSHIP_FALLBACK).not.toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
    });
  });

  describe("stripTaskTheaterProse", () => {
    it("removes task-theater sentences", () => {
      expect(
        stripTaskTheaterProse(
          "I'll create a task to follow up on that. Let me track it down and get back to you.",
        ),
      ).toBe("Let me track it down and get back to you.");
    });

    it("replaces empty or weak replies with ownership fallback", () => {
      expect(stripTaskTheaterProse("I'll create a task to clarify with the team.")).toBe(
        INVESTIGATION_OWNERSHIP_FALLBACK,
      );
      expect(stripTaskTheaterProse("")).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("strips permission-asking task offers", () => {
      expect(
        stripTaskTheaterProse(
          "Would you like me to create a task to follow up? Let me track it down and notify you.",
        ),
      ).toBe("Let me track it down and notify you.");
    });

    it("strips permission-asking project offers", () => {
      expect(
        stripTaskTheaterProse(
          "Would you like me to create a project for this? Let me track it down and notify you.",
        ),
      ).toBe("Let me track it down and notify you.");
      expect(
        stripTaskTheaterProse("Want me to create a project for you? I couldn't find a recorded decision."),
      ).toBe("I couldn't find a recorded decision.");
    });

    it("strips how-to-proceed closers and keeps the honest miss", () => {
      expect(
        stripTaskTheaterProse(
          "I couldn't find a recorded decision. Just let me know how you'd like to proceed.",
        ),
      ).toBe("I couldn't find a recorded decision.");
    });

    it("strips create-the-task theater", () => {
      expect(
        stripTaskTheaterProse(
          "I'll create the task now to follow up on that. Let me track it down and get back to you.",
        ),
      ).toBe("Let me track it down and get back to you.");
    });

    it("replaces weak reference-only replies with ownership fallback", () => {
      expect(
        stripTaskTheaterProse("This may need to be referenced from past discussions."),
      ).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("strips would-you-like-me-to-proceed permission theater", () => {
      expect(
        stripTaskTheaterProse(
          "I couldn't find a recorded decision. Would you like me to proceed?",
        ),
      ).toBe("I couldn't find a recorded decision.");
      expect(
        stripTaskTheaterProse("It might require checking previous discussions."),
      ).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("replaces dogfood deferral survivor with ownership fallback", () => {
      const dogfoodAssistant =
        "I don't have the specific details about the option chosen for the CICD agents and the migration to workloads for scaling policy regarding the Phantom Agent. This may need to be checked in earlier discussions or documentation.";

      expect(stripTaskTheaterProse(dogfoodAssistant)).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
      expect(
        stripTaskTheaterProse(
          "This may need to be checked in earlier discussions or documentation.",
        ),
      ).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("detects exact dogfood do-not-have soft refusal (LEGACY EXIT)", () => {
      expect(isWeakInvestigationReply(DOGFOOD_ASSISTANT_SOFT_REFUSE)).toBe(true);
      expect(stripTaskTheaterProse(DOGFOOD_ASSISTANT_SOFT_REFUSE)).toBe(
        INVESTIGATION_OWNERSHIP_FALLBACK,
      );
    });
  });

  describe("isWeakInvestigationReply", () => {
    it("flags exact dogfood do-not-have soft refusal (LEGACY EXIT)", () => {
      expect(isWeakInvestigationReply(DOGFOOD_ASSISTANT_SOFT_REFUSE)).toBe(true);
    });
  });

  describe("applyInvestigationQuietCompetenceGate", () => {
    it("replaces exact dogfood soft refusal with ownership fallback", () => {
      const result = applyInvestigationQuietCompetenceGate({
        humanText: DOGFOOD_HUMAN,
        assistantText: DOGFOOD_ASSISTANT_SOFT_REFUSE,
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
      expect(result.recommendation).toBeNull();
    });

    it("drops task recommendations for investigation questions", () => {
      const result = applyInvestigationQuietCompetenceGate({
        humanText: "What did we decide about the vendor?",
        assistantText:
          "I'll create a task to follow up. Here's the task I'll be creating for vendor research.",
        recommendation: {
          title: "Follow up on vendor decision",
          description: "Investigate past discussions",
          assigneeAgentName: "Repository Engineer",
        },
      });

      expect(result.recommendation).toBeNull();
      expect(result.assistantText).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("passes through produce requests unchanged", () => {
      const recommendation = {
        title: "Build checkout flow",
        description: "Implement Stripe checkout",
        assigneeAgentName: "Repository Engineer",
      };
      const result = applyInvestigationQuietCompetenceGate({
        humanText: "Please build the checkout flow this sprint",
        assistantText: "I'll route this to engineering.",
        recommendation,
      });

      expect(result.recommendation).toEqual(recommendation);
      expect(result.assistantText).toBe("I'll route this to engineering.");
    });

    it("forces investigation gate when responsibility classified knowledge_retrieval", () => {
      const result = applyInvestigationQuietCompetenceGate({
        humanText: "Please build the checkout flow this sprint",
        assistantText:
          "I'll create a task to follow up. Here's the task I'll be creating for vendor research.",
        recommendation: {
          title: "Follow up on vendor decision",
          description: "Investigate past discussions",
          assigneeAgentName: "Repository Engineer",
        },
        treatAsInvestigation: true,
      });

      expect(result.recommendation).toBeNull();
      expect(result.assistantText).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
    });

    it("drops staff_team, organization_change, and knowledge_update on investigation turns", () => {
      expect(
        applyInvestigationQuietCompetenceGate({
          humanText: "What's the status of the API migration?",
          assistantText: "Still in progress.",
          recommendation: {
            kind: "staff_team",
            title: "Staff platform pod",
            members: [{ name: "Platform Engineer" }],
          },
        }).recommendation,
      ).toBeNull();

      expect(
        applyInvestigationQuietCompetenceGate({
          humanText: "Where is the agent roadmap?",
          assistantText: "Not in wiki yet.",
          recommendation: {
            kind: "organization_change",
            action: "rename_project",
            title: "Conference Room Mobile",
            projectName: "Mobile",
            newProjectName: "Conference Room Mobile",
            reason: "Name matches team vocabulary",
            benefit: "Clearer routing",
          },
        }).recommendation,
      ).toBeNull();

      expect(
        applyInvestigationQuietCompetenceGate({
          humanText: "Do we have a runbook for deploys?",
          assistantText: "Not in wiki yet.",
          recommendation: {
            kind: "knowledge_update",
            title: "Capture deploy runbook",
            assigneeAgentName: "Wiki Maintainer",
          },
        }).recommendation,
      ).toBeNull();
    });
  });

  describe("resolveLatestHumanMessageBody", () => {
    it("returns the most recent human message", () => {
      expect(
        resolveLatestHumanMessageBody([
          { authorType: "user", body: "Earlier question" },
          { authorType: "agent", body: "Proxy reply" },
          { authorType: "user", body: "What did we decide?" },
        ]),
      ).toBe("What did we decide?");
    });
  });
});

describe("structured block governs the card, never the prose protection", () => {
  const THEATER =
    "I don't have the specifics. Would you like me to proceed? I'll create a task to follow up.";

  it("keeps the card when a valid block says the turn is not an investigation", () => {
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "Where should the Phantom Agent project live?",
      assistantText: "Phantom Agent deserves its own home.",
      recommendation: { title: "Create Phantom Agent", kind: "organization_change" } as never,
      treatAsInvestigation: false,
    });
    expect(out.recommendation).not.toBeNull();
  });

  it("still strips task theater on that same turn", () => {
    // Independent review 2026-08-06: keying prose stripping on the block alone
    // re-admitted soft helpdesk deferrals on `general` and `capability_gap`
    // turns, which reconcileKnowledgeRetrievalResponsibility never touches.
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "What did we decide about the vendor?",
      assistantText: THEATER,
      recommendation: null,
      treatAsInvestigation: false,
    });
    expect(out.assistantText).not.toContain("Would you like me to proceed");
    expect(out.assistantText).not.toContain("create a task");
  });

  it("drops the card when the block says the turn IS an investigation", () => {
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "Where should the Phantom Agent project live?",
      assistantText: "Looking into it.",
      recommendation: { title: "Create Phantom Agent", kind: "organization_change" } as never,
      treatAsInvestigation: true,
    });
    expect(out.recommendation).toBeNull();
  });

  it("falls back to the legacy heuristic when there is no valid block", () => {
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "What did we decide about the vendor?",
      assistantText: THEATER,
      recommendation: { title: "Follow up", kind: "task" } as never,
      treatAsInvestigation: undefined,
    });
    expect(out.recommendation).toBeNull();
    expect(out.assistantText).not.toContain("create a task");
  });

  it("does not deny having started a look-up while a card survives", () => {
    // Independent review 2026-08-06: reachable only since the split. The
    // fallback copy asserts the system could not start a background look-up,
    // which is false and self-contradicting directly above a valid card.
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "Where should the Phantom Agent project live?",
      assistantText: "Would you like me to create a project?",
      recommendation: { title: "Create Phantom Agent", kind: "organization_change" } as never,
      treatAsInvestigation: false,
    });
    expect(out.recommendation).not.toBeNull();
    expect(out.assistantText).not.toContain("couldn't start");
    expect(out.assistantText).not.toContain("try asking again");
    expect(out.assistantText).not.toContain("Would you like me to create a project");
  });

  it("still uses the ownership fallback when no card survives", () => {
    const out = applyInvestigationQuietCompetenceGate({
      humanText: "What did we decide about the vendor?",
      assistantText: "Would you like me to create a task to follow up?",
      recommendation: null,
      treatAsInvestigation: undefined,
    });
    expect(out.assistantText).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
  });
});
