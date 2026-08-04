import { describe, expect, it, vi } from "vitest";
import type { CompanyKnowledgeChunk } from "@paperclipai/shared";
import { escapeLikePattern } from "../services/investigation-retrieval.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));
import {
  INVESTIGATION_ANSWER_MISS_BODY,
  INVESTIGATION_ENQUEUE_GAP_STRING,
  INVESTIGATION_ENQUEUE_SYNC_STRING,
  INVESTIGATION_SPECIALIST_ESCALATION_BODY,
  applyOwnedWorkInvestigationEnqueue,
  assistantMatchesOwnershipEnqueueSignal,
  assistantNeedsOwnedInvestigation,
  assistantPromisesOwnedFollowUp,
  buildInvestigationAnswerFromChunks,
  buildInvestigationAnswerFromEvidence,
  buildInvestigationAnswerSnippet,
  buildOwnedWorkCompletionMessageMetadata,
  buildOwnedWorkSpecialistEscalationAnswer,
  finalizeOwnedWorkInvestigationResults,
  investigationOwnershipIntentWins,
  isInvestigationAnswerMissBody,
  isInvestigationEvidenceMiss,
  isOwnedWorkCompletionPostSwallowed,
  normalizeInvestigationComparableText,
  resolveInvestigationEnqueueQuery,
  shouldEnqueueOwnedWorkInvestigation,
  synthesizeOwnedWorkInvestigationAnswer,
  tryEscalateOwnedWorkInvestigationMiss,
} from "../services/owned-work-investigation.js";
import type { KnowledgeAdequacy } from "../services/conference-room-knowledge-context.js";

const DOGFOOD_HUMAN =
  "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent. Do you know what option we chose?";
const DOGFOOD_ASSISTANT_SOFT_REFUSE =
  "I currently do not have the details on that specific option chosen for the CICD agents and migration for the worker pool and scaling policy for the Phantom Agent.";
const DOGFOOD =
  "I currently don't have the specifics on the option or vendor path chosen for the CICD agent migration related to the Phantom agent. This information may need to be referenced from earlier discussions or documents. Would you like me to create a task to follow up and gather the necessary details?";
const PASS_B_HUMAN =
  "Look into why so many of our open tasks are blocked. What was the top blocker pattern? Get back to me when you know. Don't create a task!";

function makeAdequacy(input: {
  adequate: boolean;
  chunkCount: number;
  topScore?: number | null;
}): KnowledgeAdequacy {
  if (input.chunkCount === 0) {
    return { adequate: false, reason: "no_chunks", topScore: null, chunkCount: 0 };
  }
  if (!input.adequate) {
    return {
      adequate: false,
      reason: "below_score",
      topScore: input.topScore ?? 0.02,
      chunkCount: input.chunkCount,
    };
  }
  return {
    adequate: true,
    reason: "adequate",
    topScore: input.topScore ?? 0.85,
    chunkCount: input.chunkCount,
  };
}

function makeChunk(overrides: Partial<CompanyKnowledgeChunk> = {}): CompanyKnowledgeChunk {
  return {
    chunkId: "chunk-1",
    path: "wiki/decisions/vendor.md",
    title: "Vendor Decision",
    text: "We chose Acme Cloud for hosting after the March review.",
    score: 0.92,
    sourceType: "markdown",
    ...overrides,
  };
}

describe("owned-work-investigation", () => {
  describe("shouldEnqueueOwnedWorkInvestigation", () => {
    it("enqueues investigation turns with no knowledge hits", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("enqueues when chunks exist but assistant returned ownership fallback (inadequate wiki)", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What's the status of the migration?",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("does not enqueue produce requests", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Please build the checkout flow this sprint",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("does not enqueue when a recommendation is present", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: true,
        }),
      ).toBe(false);
    });

    it("does not enqueue when chunks exist and assistant already answered substantively", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: "We picked Acme Cloud in March after legal review.",
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("enqueues when treatAsInvestigation bypasses legacy produce classification", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Please build the checkout flow this sprint",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
          treatAsInvestigation: true,
        }),
      ).toBe(true);
    });

    it("does not enqueue ownership sync when wiki evidence is adequate (inline path owns it)", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Do you remember where we led off with that?",
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("enqueues ownership intent even when wiki evidence is adequate", () => {
      expect(investigationOwnershipIntentWins(PASS_B_HUMAN)).toBe(true);
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: PASS_B_HUMAN,
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("does not treat pure recall questions as ownership intent", () => {
      expect(investigationOwnershipIntentWins("What did we decide about pricing?")).toBe(false);
      expect(investigationOwnershipIntentWins("What is AgentTag?")).toBe(false);
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about pricing?",
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: "Would you like me to proceed?",
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("does not enqueue when reconciled lying block meets adequate wiki (inline owns it)", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: "Would you like me to proceed?",
          hasRecommendation: false,
          treatAsInvestigation: false,
          responsibility: {
            kind: "knowledge_retrieval",
            answered: true,
            grounded: true,
          },
          blockValid: true,
        }),
      ).toBe(false);
    });

    it("does not enqueue exact dogfood lying block when wiki is adequate (inline path)", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: DOGFOOD_HUMAN,
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
          assistantText: DOGFOOD,
          hasRecommendation: false,
          treatAsInvestigation: true,
          responsibility: {
            kind: "knowledge_retrieval",
            answered: true,
            grounded: true,
          },
          blockValid: true,
        }),
      ).toBe(false);
    });

    it("does not enqueue deferral when wiki evidence is adequate (architecture D)", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Do you remember where we left off with the migration?",
          knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 3 }),
          assistantText:
            "I don't have the specific details in front of me. Would you like me to proceed?",
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("enqueues deferral when only weak wiki chunks matched", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Do you remember where we left off with the migration?",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
          assistantText:
            "I don't have the specific details in front of me. Would you like me to proceed?",
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("does not enqueue when chunks exist and assistant answered without deferral theater", () => {
      expect(
        assistantNeedsOwnedInvestigation("We picked Acme Cloud in March after legal review."),
      ).toBe(false);
    });

    it("enqueues dogfood wiki miss on weak FTS hits (inadequate, even if kc > 0)", () => {
      const dogfoodHuman =
        "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent. Do you know what option we chose?";
      const dogfoodAssistant =
        "I don't have the specific details about the option chosen for the CICD agents and the migration to workloads for scaling policy regarding the Phantom Agent. This may need to be checked in earlier discussions or documentation.";

      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: dogfoodHuman,
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          rawAssistantText: dogfoodAssistant,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("enqueues dogfood post-strip survivor when evidence is inadequate", () => {
      const dogfoodHuman =
        "I'm curious about our CICD agents and the migration to workloads for scaling policy for Phantom Agent. Do you know what option we chose?";
      const dogfoodSurvivor =
        "This may need to be checked in earlier discussions or documentation.";

      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: dogfoodHuman,
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
          assistantText: dogfoodSurvivor,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });
  });

  describe("assistantNeedsOwnedInvestigation", () => {
    it("detects permission-to-proceed and past-discussion deferrals", () => {
      expect(assistantNeedsOwnedInvestigation("Would you like me to proceed?")).toBe(true);
      expect(
        assistantNeedsOwnedInvestigation("It might require checking previous discussions."),
      ).toBe(true);
      expect(
        assistantNeedsOwnedInvestigation(
          "I don't have the specific details — should I clarify with the team?",
        ),
      ).toBe(true);
    });

    it("detects I'll investigate and report-back soft ownership", () => {
      expect(assistantNeedsOwnedInvestigation("I'll investigate and get back to you.")).toBe(true);
      expect(assistantNeedsOwnedInvestigation("I will investigate and report back.")).toBe(true);
      expect(assistantPromisesOwnedFollowUp("I'll investigate and get back to you.")).toBe(true);
      expect(assistantPromisesOwnedFollowUp("I don't know that yet. I'll report back soon.")).toBe(
        true,
      );
      expect(assistantPromisesOwnedFollowUp(INVESTIGATION_ENQUEUE_GAP_STRING)).toBe(false);
    });

    it("detects ignorance plus promise-to-investigate dogfood prose", () => {
      const dogfoodProse =
        "I currently don't have the specifics... may be documented in past discussions or plans. Let me do that now.";
      expect(assistantNeedsOwnedInvestigation(dogfoodProse)).toBe(true);
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
          assistantText: dogfoodProse,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("detects ignorance without a question mark", () => {
      expect(assistantNeedsOwnedInvestigation("I currently don't have that on hand.")).toBe(true);
    });

    it("detects dogfood deferral phrasing", () => {
      const dogfoodAssistant =
        "I don't have the specific details about the option chosen for the CICD agents and the migration to workloads for scaling policy regarding the Phantom Agent. This may need to be checked in earlier discussions or documentation.";
      const dogfoodSurvivor =
        "This may need to be checked in earlier discussions or documentation.";

      expect(assistantNeedsOwnedInvestigation(dogfoodAssistant)).toBe(true);
      expect(assistantNeedsOwnedInvestigation(dogfoodSurvivor)).toBe(true);
    });

    it("detects exact dogfood do-not-have soft refusal (LEGACY EXIT)", () => {
      expect(assistantNeedsOwnedInvestigation(DOGFOOD_ASSISTANT_SOFT_REFUSE)).toBe(true);
    });
  });

  describe("resolveInvestigationEnqueueQuery", () => {
    it("uses the prior substantive question when the user affirms", () => {
      const priorQuestion = "Do you remember where we left off with the migration?";
      expect(
        resolveInvestigationEnqueueQuery({
          humanText: "Yes",
          messages: [
            { authorType: "user", body: priorQuestion },
            { authorType: "agent", body: "Would you like me to proceed?" },
            { authorType: "user", body: "Yes" },
          ],
        }),
      ).toBe(priorQuestion);
    });
  });

  describe("applyOwnedWorkInvestigationEnqueue with responsibility block", () => {
    it("inline rewrites when block lies answered:true grounded:true with theater prose and adequate wiki", async () => {
      const db = {} as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const chunk = makeChunk({
        text: "We chose the hosted worker pool with autoscaling for Phantom Agent CICD.",
      });

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-block-inline-lying",
        humanText: DOGFOOD_HUMAN,
        knowledgeResult: { chunks: [chunk], queryHash: "hash" },
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 1 }),
        assistantText: DOGFOOD,
        recommendation: null,
        treatAsInvestigation: true,
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        blockValid: true,
      });

      expect(result.knowledgeOutcome).toBe("inline");
      expect(result.ownedWorkJobId).toBeNull();
      expect(result.recommendation).toBeNull();
      expect(result.assistantText).toContain("hosted worker pool");
      expect(result.assistantText).not.toBe(DOGFOOD);
    });

    it("enqueues when lying block plus inadequate wiki", async () => {
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-lying-block" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-block-enqueue-lying",
        humanText: DOGFOOD_HUMAN,
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
        assistantText: DOGFOOD,
        recommendation: null,
        treatAsInvestigation: true,
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        blockValid: true,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.knowledgeOutcome).toBe("enqueued");
      expect(result.recommendation).toBeNull();
      expect(result.ownedWorkJobId).toBe("job-lying-block");
    });

    it("does not create-task recommend when lying block has task recommendation", async () => {
      const db = {} as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const chunk = makeChunk();

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-block-drop-rec",
        humanText: DOGFOOD_HUMAN,
        knowledgeResult: { chunks: [chunk], queryHash: "hash" },
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 1 }),
        assistantText: DOGFOOD,
        recommendation: { kind: "task", title: "Follow up on CICD migration" },
        treatAsInvestigation: true,
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        blockValid: true,
      });

      expect(result.recommendation).toBeNull();
      expect(result.knowledgeOutcome).toBe("inline");
    });

    it("passthroughs when block truthfully marks retrieval complete with substantive answer", async () => {
      const db = {} as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const substantive =
        "We picked the hosted worker pool with autoscaling for Phantom Agent CICD, per wiki/decisions/vendor.md.";

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-block-pass",
        humanText: "What did we decide about the vendor?",
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
        assistantText: substantive,
        recommendation: null,
        treatAsInvestigation: false,
        responsibility: {
          kind: "knowledge_retrieval",
          answered: true,
          grounded: true,
        },
        blockValid: true,
      });

      expect(result.assistantText).toBe(substantive);
      expect(result.knowledgeOutcome).toBe("passthrough");
      expect(result.ownedWorkJobId).toBeNull();
    });

    it("inline rewrites when block says answered:false and wiki is adequate", async () => {
      const db = {} as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const chunks = [makeChunk()];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-block-inline",
        humanText: "What did we decide about the vendor?",
        knowledgeResult: { chunks, queryHash: "hash" },
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 1 }),
        assistantText: "We picked Acme Cloud in March after legal review.",
        recommendation: null,
        treatAsInvestigation: true,
        responsibility: {
          kind: "knowledge_retrieval",
          answered: false,
          grounded: false,
        },
        blockValid: true,
      });

      expect(result.knowledgeOutcome).toBe("inline");
      expect(result.knowledgeDisposition).toBe("answered_inline");
      expect(result.assistantText).toContain("documentation");
    });
  });

  describe("applyOwnedWorkInvestigationEnqueue", () => {
    it("returns sync string only when enqueue yields a durable job id", async () => {
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: "job-1" }]),
            }),
          }),
        }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        humanText: "What did we decide about the vendor?",
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: "I'll create a task to follow up.",
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.recommendation).toBeNull();
      expect(result.ownedWorkJobId).toBe("job-1");
      expect(result.voiceDisposition).toBe("idle");
    });

    it("enqueues when weak wiki chunks exist and assistant defers", async () => {
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-proceed" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-2",
        humanText: "Do you remember where we left off with the migration?",
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 2, topScore: 0.02 }),
        assistantText: "Would you like me to proceed?",
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.knowledgeOutcome).toBe("enqueued");
      expect(values).toHaveBeenCalledWith(
        expect.objectContaining({
          query: "Do you remember where we left off with the migration?",
        }),
      );
    });

    it("uses the prior question as job query when the user affirms", async () => {
      const priorQuestion = "Do you remember where we left off with the migration?";
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-affirm" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-3",
        humanText: "Yes",
        messages: [
          { authorType: "user", body: priorQuestion },
          { authorType: "agent", body: "Would you like me to proceed?" },
          { authorType: "user", body: "Yes" },
        ],
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
        recommendation: null,
        treatAsInvestigation: true,
      });

      expect(values).toHaveBeenCalledWith(
        expect.objectContaining({
          query: priorQuestion,
        }),
      );
    });

    it("returns gap string when enqueue fails", async () => {
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockReturnValue({
              returning: vi.fn().mockRejectedValue(new Error("db down")),
            }),
          }),
        }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        humanText: "What did we decide about the vendor?",
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: "I'll create a task to follow up.",
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_GAP_STRING);
      expect(result.assistantText).not.toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.recommendation).toBeNull();
    });

    it("returns gap string when enqueue returns null", async () => {
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        humanText: "What did we decide about the vendor?",
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: "I'll create a task to follow up.",
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_GAP_STRING);
    });

    it("enqueues exact dogfood soft refusal when wiki evidence is inadequate", async () => {
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-dogfood" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-dogfood",
        humanText: DOGFOOD_HUMAN,
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 3, topScore: 0.02 }),
        assistantText: DOGFOOD_ASSISTANT_SOFT_REFUSE,
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.knowledgeOutcome).toBe("enqueued");
      expect(result.ownedWorkJobId).toBe("job-dogfood");
      expect(values).toHaveBeenCalledWith(
        expect.objectContaining({
          query: DOGFOOD_HUMAN,
        }),
      );
    });

    it("fail-closes founder Pass B soft investigate without a job into enqueue sync", async () => {
      const passB = PASS_B_HUMAN;
      const softInvestigate =
        "I don't know that yet. I'll investigate and get back to you when I have more.";
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-pass-b" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-pass-b",
        humanText: passB,
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: softInvestigate,
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.assistantText).not.toContain("I'll investigate");
      expect(result.ownedWorkJobId).toBe("job-pass-b");
      expect(result.voiceDisposition).toBe("idle");
      expect(result.knowledgeOutcome).toBe("enqueued");
    });

    it("enqueues Pass B ownership intent even when wiki evidence is adequate (intent wins)", async () => {
      const softInvestigate =
        "I don't know that yet. I'll investigate and get back to you when I have more.";
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "job-pass-b-adequate" }]),
        }),
      });
      const db = {
        insert: vi.fn().mockReturnValue({ values }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const chunk = makeChunk({
        text: "Most open tasks are blocked waiting on Access Browser credentials.",
      });

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-pass-b-adequate",
        humanText: PASS_B_HUMAN,
        knowledgeResult: { chunks: [chunk], queryHash: "hash" },
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 1 }),
        assistantText: softInvestigate,
        recommendation: null,
      });

      expect(result.knowledgeOutcome).toBe("enqueued");
      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
      expect(result.ownedWorkJobId).toBe("job-pass-b-adequate");
      expect(result.voiceDisposition).toBe("idle");
      expect(result.assistantText).not.toContain("Access Browser credentials");
      expect(result.knowledgeDisposition).toBeUndefined();
    });

    it("fail-closes soft ownership theater to gap when not eligible to enqueue", async () => {
      const softInvestigate = "I'll investigate and report back.";
      const insert = vi.fn();
      const db = { insert } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-soft-gap",
        humanText: "Please build the checkout flow this sprint",
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 2 }),
        assistantText: softInvestigate,
        recommendation: null,
        treatAsInvestigation: false,
      });

      expect(insert).not.toHaveBeenCalled();
      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_GAP_STRING);
      expect(result.assistantText).not.toBe(softInvestigate);
      expect(result.ownedWorkJobId).toBeNull();
      expect(result.recommendation).toBeNull();
    });

    it("fail-closes soft ownership to gap when investigation enqueue returns null", async () => {
      const softInvestigate = "I'll investigate and get back to you.";
      const passB = PASS_B_HUMAN;
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-pass-b-gap",
        humanText: passB,
        knowledgeAdequacy: makeAdequacy({ adequate: false, chunkCount: 0 }),
        assistantText: softInvestigate,
        recommendation: null,
      });

      expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_GAP_STRING);
      expect(result.ownedWorkJobId).toBeNull();
      expect(result.recommendation).toBeNull();
    });

    it("inline rewrites exact dogfood soft refusal when wiki evidence is adequate", async () => {
      const db = {} as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];
      const chunk = makeChunk({
        text: "We chose the hosted worker pool with autoscaling for Phantom Agent CICD.",
      });

      const result = await applyOwnedWorkInvestigationEnqueue(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-dogfood-inline",
        humanText: DOGFOOD_HUMAN,
        knowledgeAdequacy: makeAdequacy({ adequate: true, chunkCount: 1 }),
        knowledgeResult: { chunks: [chunk], queryHash: "abc" },
        assistantText: DOGFOOD_ASSISTANT_SOFT_REFUSE,
        recommendation: null,
      });

      expect(result.knowledgeOutcome).toBe("inline");
      expect(result.ownedWorkJobId).toBeNull();
      expect(result.assistantText).toContain("hosted worker pool");
      expect(result.assistantText).not.toBe(DOGFOOD_ASSISTANT_SOFT_REFUSE);
    });
  });

  describe("assistantMatchesOwnershipEnqueueSignal", () => {
    it("matches the sync ownership string after normalization", () => {
      expect(
        assistantMatchesOwnershipEnqueueSignal(
          "  I don't have a definitive answer yet.   I'll look into it and get back to you once I do.  ",
        ),
      ).toBe(true);
      expect(normalizeInvestigationComparableText(INVESTIGATION_ENQUEUE_SYNC_STRING)).toBe(
        normalizeInvestigationComparableText(INVESTIGATION_ENQUEUE_SYNC_STRING),
      );
    });

    it("rejects substantive answers", () => {
      expect(assistantMatchesOwnershipEnqueueSignal("We chose Acme Cloud in March.")).toBe(false);
    });
  });

  describe("answer synthesis helpers", () => {
    it("builds a cited answer from top chunks", () => {
      const { answerBody, answerSnippet } = buildInvestigationAnswerFromChunks([
        makeChunk(),
        makeChunk({
          chunkId: "chunk-2",
          path: "wiki/runbooks/deploy.md",
          title: "Deploy Runbook",
          text: "Deploys run through the staging gate on Tuesdays.",
        }),
      ]);

      expect(answerBody).toContain("Here's what I found in our documentation:");
      expect(answerBody).toContain("`wiki/decisions/vendor.md`");
      expect(answerBody).toContain("Acme Cloud");
      expect(answerBody).toContain("`wiki/runbooks/deploy.md`");
      expect(answerSnippet.length).toBeLessThanOrEqual(120);
      expect(answerSnippet).toBe(buildInvestigationAnswerSnippet(answerBody));
    });

    it("returns honest miss copy when no evidence is available", () => {
      const { answerBody, answerSnippet } = buildInvestigationAnswerFromEvidence({
        wikiChunks: [],
        relatedWork: [],
        roomMessages: [],
      });
      expect(answerBody).toBe(INVESTIGATION_ANSWER_MISS_BODY);
      expect(answerBody).toContain("related work");
      expect(answerBody).toContain("prior conversation");
      expect(answerSnippet).toBe(buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY));
    });

    it("synthesizes related work when wiki is empty", () => {
      const { answerBody, answerSnippet } = buildInvestigationAnswerFromEvidence({
        wikiChunks: [],
        relatedWork: [
          {
            identifier: "PROX-42",
            title: "Vendor migration plan",
            snippet: "Track the hosted migration rollout and cutover checklist.",
          },
        ],
        roomMessages: [],
      });

      expect(answerBody).toContain("Related work:");
      expect(answerBody).toContain("PROX-42");
      expect(answerBody).toContain("Vendor migration plan");
      expect(answerBody).not.toContain("documentation:");
      expect(answerSnippet).toContain("PROX-42");
      expect(answerSnippet.length).toBeLessThanOrEqual(120);
    });

    it("combines documentation, related work, conversation, and project memory", () => {
      const { answerBody, answerSnippet } = buildInvestigationAnswerFromEvidence({
        wikiChunks: [makeChunk()],
        relatedWork: [
          {
            identifier: "PROX-7",
            title: "Hosting decision follow-up",
            snippet: "Confirm Acme Cloud contract terms.",
          },
        ],
        roomMessages: [
          {
            id: "msg-1",
            body: "We should stick with Acme Cloud unless latency becomes a problem.",
            createdAt: new Date("2026-03-01T12:00:00Z"),
            authorType: "user",
          },
        ],
        projectMemory: {
          purpose: "Launch the hosted product",
          goals: ["Ship checkout", "Keep infra costs predictable"],
        },
        projectName: "Hosted launch",
      });

      expect(answerBody).toContain("Here's what I found in our documentation:");
      expect(answerBody).toContain("Related work:");
      expect(answerBody).toContain("From our earlier conversation:");
      expect(answerBody).toContain("For this project (Hosted launch):");
      expect(answerBody).toContain("Launch the hosted product");
      // Project Memory, related work, wiki, room
      expect(answerBody.indexOf("For this project")).toBeLessThan(answerBody.indexOf("Related work:"));
      expect(answerBody.indexOf("Related work:")).toBeLessThan(
        answerBody.indexOf("Here's what I found in our documentation:"),
      );
      expect(answerSnippet.length).toBeLessThanOrEqual(120);
      expect(answerSnippet).toContain("Launch the hosted product");
    });

    it("returns honest miss copy when no chunks are available via legacy helper", () => {
      const { answerBody, answerSnippet } = synthesizeOwnedWorkInvestigationAnswer([]);
      expect(answerBody).toBe(INVESTIGATION_ANSWER_MISS_BODY);
      expect(answerSnippet).toBe(buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY));
    });

    it("truncates long snippets to about 120 characters", () => {
      const longBody = "word ".repeat(80).trim();
      const snippet = buildInvestigationAnswerSnippet(longBody, 120);
      expect(snippet.length).toBeLessThanOrEqual(120);
      expect(snippet.endsWith("…")).toBe(true);
    });
  });

  describe("specialist escalation on multi-source miss", () => {
    it("detects empty evidence and miss answer bodies", () => {
      expect(
        isInvestigationEvidenceMiss({
          wikiChunks: [],
          relatedWork: [],
          roomMessages: [],
        }),
      ).toBe(true);
      expect(
        isInvestigationEvidenceMiss({
          wikiChunks: [makeChunk()],
          relatedWork: [],
          roomMessages: [],
        }),
      ).toBe(false);
      expect(isInvestigationAnswerMissBody(INVESTIGATION_ANSWER_MISS_BODY)).toBe(true);
      expect(isInvestigationAnswerMissBody(INVESTIGATION_SPECIALIST_ESCALATION_BODY)).toBe(false);
    });

    it("escalates to specialist copy only after wakeup receipt", async () => {
      const db = {} as Parameters<typeof tryEscalateOwnedWorkInvestigationMiss>[0];
      const wakeupKnowledgeSpecialist = vi.fn().mockResolvedValue({ runId: "run-1" });

      const result = await tryEscalateOwnedWorkInvestigationMiss(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        ownedWorkJobId: "job-1",
        query: "What did we decide about the vendor?",
        resolveKnowledgeSpecialistAgent: vi.fn().mockResolvedValue({
          id: "agent-wiki",
          name: "Wiki Maintainer",
        }),
        wakeupKnowledgeSpecialist,
      });

      expect(wakeupKnowledgeSpecialist).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "agent-wiki",
          query: "What did we decide about the vendor?",
          ownedWorkJobId: "job-1",
        }),
      );
      expect(result.escalated).toBe(true);
      expect(result.answerBody).toBe(INVESTIGATION_SPECIALIST_ESCALATION_BODY);
      expect(result.wakeupRunId).toBe("run-1");
    });

    it("keeps static miss copy when no specialist agent is available", async () => {
      const db = {} as Parameters<typeof tryEscalateOwnedWorkInvestigationMiss>[0];
      const wakeupKnowledgeSpecialist = vi.fn();

      const result = await tryEscalateOwnedWorkInvestigationMiss(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        ownedWorkJobId: "job-1",
        query: "What did we decide about the vendor?",
        resolveKnowledgeSpecialistAgent: vi.fn().mockResolvedValue(null),
        wakeupKnowledgeSpecialist,
      });

      expect(wakeupKnowledgeSpecialist).not.toHaveBeenCalled();
      expect(result.escalated).toBe(false);
      expect(result.answerBody).toBe(INVESTIGATION_ANSWER_MISS_BODY);
    });

    it("keeps static miss copy when specialist wakeup is skipped", async () => {
      const db = {} as Parameters<typeof tryEscalateOwnedWorkInvestigationMiss>[0];

      const result = await tryEscalateOwnedWorkInvestigationMiss(db, {
        companyId: "co-1",
        roomId: "room-1",
        triggerMessageId: "msg-1",
        ownedWorkJobId: "job-1",
        query: "What did we decide about the vendor?",
        resolveKnowledgeSpecialistAgent: vi.fn().mockResolvedValue({
          id: "agent-wiki",
          name: "Wiki Maintainer",
        }),
        wakeupKnowledgeSpecialist: vi.fn().mockResolvedValue(null),
      });

      expect(result.escalated).toBe(false);
      expect(result.answerBody).toBe(INVESTIGATION_ANSWER_MISS_BODY);
      expect(buildOwnedWorkSpecialistEscalationAnswer().answerBody).toBe(
        INVESTIGATION_SPECIALIST_ESCALATION_BODY,
      );
    });
  });
});

describe("investigation-retrieval helpers", () => {
  it("escapes LIKE metacharacters", () => {
    expect(escapeLikePattern("100% done")).toBe("100\\% done");
    expect(escapeLikePattern("a_b")).toBe("a\\_b");
    expect(escapeLikePattern("path\\to")).toBe("path\\\\to");
  });
});

describe("owned-work completion → room message", () => {
  it("detects when reply-dedup returns the sync ack instead of the answer", () => {
    const answer = "Here's what I found in our documentation:\n- We chose Acme.";
    expect(isOwnedWorkCompletionPostSwallowed(INVESTIGATION_ENQUEUE_SYNC_STRING, answer)).toBe(
      true,
    );
    expect(isOwnedWorkCompletionPostSwallowed(answer, answer)).toBe(false);
  });

  it("builds completion metadata without voiceDisposition idle", () => {
    const metadata = buildOwnedWorkCompletionMessageMetadata({ ownedWorkJobId: "job-9" });
    expect(metadata).toEqual({
      ownedWorkJobId: "job-9",
      ownedWorkResult: true,
    });
    expect(metadata).not.toHaveProperty("voiceDisposition");
  });

  it("posts answer with skipExistingReplyLookup and marks job succeeded", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
            return [];
          },
        }),
      }),
    } as unknown as Parameters<typeof finalizeOwnedWorkInvestigationResults>[0];

    const postRoomMessage = vi.fn().mockResolvedValue({
      id: "reply-answer",
      body: "Here's what I found in our documentation:\n- We chose Acme.",
    });

    const result = await finalizeOwnedWorkInvestigationResults(
      db,
      [
        {
          jobId: "job-1",
          companyId: "co-1",
          roomId: "room-1",
          userId: "user-1",
          triggerMessageId: "trigger-1",
          query: "What vendor did we choose?",
          answerBody: "Here's what I found in our documentation:\n- We chose Acme.",
          answerSnippet: "We chose Acme.",
        },
      ],
      { postRoomMessage },
    );

    expect(result).toEqual({ posted: 1, failed: 0 });
    expect(postRoomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: "room-1",
        body: "Here's what I found in our documentation:\n- We chose Acme.",
        replyToMessageId: "trigger-1",
        skipExistingReplyLookup: true,
        metadata: {
          ownedWorkJobId: "job-1",
          ownedWorkResult: true,
        },
      }),
    );
    expect(updates.some((row) => row.status === "succeeded")).toBe(true);
    expect(updates.some((row) => row.replyMessageId === "reply-answer")).toBe(true);
  });

  it("fails the job when post returns the sync ack body (dedup swallow)", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
            return [];
          },
        }),
      }),
    } as unknown as Parameters<typeof finalizeOwnedWorkInvestigationResults>[0];

    const answer = "Here's what I found in our documentation:\n- We chose Acme.";
    const result = await finalizeOwnedWorkInvestigationResults(
      db,
      [
        {
          jobId: "job-1",
          companyId: "co-1",
          roomId: "room-1",
          userId: null,
          triggerMessageId: "trigger-1",
          query: "What vendor did we choose?",
          answerBody: answer,
          answerSnippet: "We chose Acme.",
        },
      ],
      {
        postRoomMessage: vi.fn().mockResolvedValue({
          id: "reply-sync",
          body: INVESTIGATION_ENQUEUE_SYNC_STRING,
        }),
      },
    );

    expect(result).toEqual({ posted: 0, failed: 1 });
    expect(updates.some((row) => row.status === "failed")).toBe(true);
    expect(
      updates.some(
        (row) =>
          typeof row.error === "string" &&
          (row.error as string).includes("non-answer body"),
      ),
    ).toBe(true);
  });

  it("posts miss body when no specialist escalation is available", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const db = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
            return [];
          },
        }),
      }),
    } as unknown as Parameters<typeof finalizeOwnedWorkInvestigationResults>[0];

    const postRoomMessage = vi.fn().mockResolvedValue({
      id: "reply-miss",
      body: INVESTIGATION_ANSWER_MISS_BODY,
    });

    const result = await finalizeOwnedWorkInvestigationResults(
      db,
      [
        {
          jobId: "job-miss",
          companyId: "co-1",
          roomId: "room-1",
          userId: null,
          triggerMessageId: "trigger-1",
          query: "What vendor did we choose?",
          answerBody: INVESTIGATION_ANSWER_MISS_BODY,
          answerSnippet: buildInvestigationAnswerSnippet(INVESTIGATION_ANSWER_MISS_BODY),
        },
      ],
      {
        postRoomMessage,
        resolveKnowledgeSpecialistAgent: vi.fn().mockResolvedValue(null),
      },
    );

    expect(result).toEqual({ posted: 1, failed: 0 });
    expect(postRoomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        body: INVESTIGATION_ANSWER_MISS_BODY,
        skipExistingReplyLookup: true,
      }),
    );
  });
});
