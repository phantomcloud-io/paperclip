import { describe, expect, it } from "vitest";
import {
  ACCEPT_ACK_FALLBACK,
  INVESTIGATION_PENDING_ACK,
  applyApprovalExecutionGates,
  detectPriorOwnedInvestigationAck,
  detectPriorTaskOfferWithoutPendingRec,
  enforceShortAcceptAcknowledgment,
  stripFakeTaskCreationProse,
} from "../services/conference-room-approval-gate.js";
import { INVESTIGATION_OWNERSHIP_FALLBACK } from "../services/conference-room-investigation-gate.js";
import { INVESTIGATION_ENQUEUE_SYNC_STRING } from "../services/owned-work-investigation.js";
import { isSoftAckUserReply } from "../services/conference-room-facilitator-stream.js";

describe("conference-room-approval-gate", () => {
  describe("enforceShortAcceptAcknowledgment", () => {
    it("replaces task summary theater with a short ack", () => {
      expect(
        enforceShortAcceptAcknowledgment(
          "I'll create a task for that. Here's the task summary: . I'll keep you updated.",
        ),
      ).toBe(ACCEPT_ACK_FALLBACK);
    });

    it("keeps a single short on-it line", () => {
      expect(enforceShortAcceptAcknowledgment("On it — I'll get back to you with the answer.")).toBe(
        "On it — I'll get back to you with the answer.",
      );
    });

    it("truncates multi-sentence dumps to the first clean sentence", () => {
      expect(
        enforceShortAcceptAcknowledgment(
          "Done. Here's the task summary: Vendor follow-up. I'll keep you updated.",
        ),
      ).toBe("Done.");
    });
  });

  describe("stripFakeTaskCreationProse", () => {
    it("strips fake task promises when no recommendation block exists", () => {
      expect(
        stripFakeTaskCreationProse(
          "I'll create a task to follow up. Let me track it down and notify you.",
          false,
        ),
      ).toBe("Let me track it down and notify you.");
    });

    it("passes through prose when a recommendation exists", () => {
      const prose = "I'll route this to engineering with a recommendation below.";
      expect(stripFakeTaskCreationProse(prose, true)).toBe(prose);
    });

    it("strips permission-asking project offers when no recommendation block exists", () => {
      expect(
        stripFakeTaskCreationProse(
          "Would you like me to create a project for this? Let me track it down and notify you.",
          false,
        ),
      ).toBe("Let me track it down and notify you.");
    });

    it("strips permission-asking rename and archive offers when no recommendation block exists", () => {
      expect(
        stripFakeTaskCreationProse(
          "Would you like me to rename this project for you? Let me track it down and notify you.",
          false,
        ),
      ).toBe("Let me track it down and notify you.");
      expect(
        stripFakeTaskCreationProse(
          "Want me to archive the project for this? Let me track it down and notify you.",
          false,
        ),
      ).toBe("Let me track it down and notify you.");
    });
  });

  describe("detectPriorTaskOfferWithoutPendingRec", () => {
    it("detects a prior permission-ask without a pending recommendation", () => {
      expect(
        detectPriorTaskOfferWithoutPendingRec({
          ceoAgentId: "ceo-1",
          history: [
            {
              id: "ceo-1",
              authorType: "agent",
              authorAgentId: "ceo-1",
              body: "Would you like me to create a task to track this down?",
              metadata: null,
            },
            {
              id: "user-1",
              authorType: "user",
              authorAgentId: null,
              body: "Yes, do it.",
              metadata: null,
            },
          ],
        }),
      ).toBe(true);
    });

    it("detects a prior project-creation permission ask without a pending recommendation", () => {
      expect(
        detectPriorTaskOfferWithoutPendingRec({
          ceoAgentId: "ceo-1",
          history: [
            {
              id: "ceo-1",
              authorType: "agent",
              authorAgentId: "ceo-1",
              body: "Want me to create a project for this work?",
              metadata: null,
            },
            {
              id: "user-1",
              authorType: "user",
              authorAgentId: null,
              body: "Yes, do it.",
              metadata: null,
            },
          ],
        }),
      ).toBe(true);
    });

    it("returns false when a pending recommendation exists", () => {
      expect(
        detectPriorTaskOfferWithoutPendingRec({
          ceoAgentId: "ceo-1",
          history: [
            {
              id: "ceo-rec",
              authorType: "agent",
              authorAgentId: "ceo-1",
              body: "I can look into the vendor decision.",
              metadata: {
                recommendation: {
                  title: "Find vendor decision",
                  status: "pending",
                },
              },
            },
            {
              id: "user-1",
              authorType: "user",
              authorAgentId: null,
              body: "Yes, do it.",
              metadata: null,
            },
          ],
        }),
      ).toBe(false);
    });
  });

  describe("detectPriorOwnedInvestigationAck", () => {
    it("detects prior ownership ack before an affirmative reply", () => {
      expect(
        detectPriorOwnedInvestigationAck({
          ceoAgentId: "ceo-1",
          history: [
            {
              id: "ceo-1",
              authorType: "agent",
              authorAgentId: "ceo-1",
              body: INVESTIGATION_ENQUEUE_SYNC_STRING,
              metadata: null,
            },
            {
              id: "user-1",
              authorType: "user",
              authorAgentId: null,
              body: "Okay.",
              metadata: null,
            },
          ],
        }),
      ).toBe(true);
    });
  });

  describe("applyApprovalExecutionGates", () => {
    it("forces short ack after recommendation accept", () => {
      const result = applyApprovalExecutionGates({
        assistantText: "I'll create a task. Here's the task summary: . I'll keep you updated.",
        recommendation: null,
        recommendationJustAccepted: true,
      });
      expect(result.assistantText).toBe(ACCEPT_ACK_FALLBACK);
    });

    it("rewrites affirmed fake task creation when still no recommendation block", () => {
      const result = applyApprovalExecutionGates({
        assistantText: "I'll create a task. Here's the task summary: . I'll keep you updated.",
        recommendation: null,
        userAffirmedWithoutPendingRec: true,
      });
      expect(result.assistantText).toBe(INVESTIGATION_OWNERSHIP_FALLBACK);
      expect(result.recommendation).toBeNull();
    });

    it("keeps a recommendation emitted on the yes turn and forces a short ack", () => {
      const recommendation = {
        title: "Find vendor decision",
        description: "Locate the chosen option",
        assigneeAgentName: "Repository Engineer",
      };
      const result = applyApprovalExecutionGates({
        assistantText: "I'll create a task. Here's the task summary: Vendor research.",
        recommendation,
        userAffirmedWithoutPendingRec: true,
      });
      expect(result.assistantText).toBe(ACCEPT_ACK_FALLBACK);
      expect(result.recommendation).toEqual(recommendation);
    });

    it("suppresses task theater after prior investigation ownership ack", () => {
      const result = applyApprovalExecutionGates({
        assistantText: "I'll create the task now to follow up on that.",
        recommendation: {
          title: "Follow up on prior work",
          description: "Track down the decision",
          assigneeAgentName: "Repository Engineer",
        },
        userAffirmedAfterInvestigationAck: true,
      });
      expect(result.assistantText).toBe(INVESTIGATION_PENDING_ACK);
      expect(result.recommendation).toBeNull();
    });

    it("returns pending ack for soft gratitude after prior ownership sync", () => {
      expect(isSoftAckUserReply("Okay, thank you.")).toBe(true);
      expect(
        detectPriorOwnedInvestigationAck({
          ceoAgentId: "ceo-1",
          history: [
            {
              id: "ceo-1",
              authorType: "agent",
              authorAgentId: "ceo-1",
              body: INVESTIGATION_ENQUEUE_SYNC_STRING,
              metadata: null,
            },
            {
              id: "user-1",
              authorType: "user",
              authorAgentId: null,
              body: "Okay, thank you.",
              metadata: null,
            },
          ],
        }),
      ).toBe(true);
      const result = applyApprovalExecutionGates({
        assistantText: "I'll create the task now to follow up on that.",
        recommendation: {
          title: "Follow up on prior work",
          description: "Track down the decision",
          assigneeAgentName: "Repository Engineer",
        },
        userAffirmedAfterInvestigationAck: true,
      });
      expect(result.assistantText).toBe(INVESTIGATION_PENDING_ACK);
      expect(result.recommendation).toBeNull();
    });
  });
});
