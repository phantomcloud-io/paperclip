import { describe, expect, it } from "vitest";
import type { CompanyKnowledgeChunk } from "@paperclipai/shared";
import {
  INVESTIGATION_ANSWER_MISS_BODY,
  INVESTIGATION_ENQUEUE_SYNC_STRING,
  assistantMatchesOwnershipEnqueueSignal,
  buildInvestigationAnswerFromChunks,
  buildInvestigationAnswerSnippet,
  normalizeInvestigationComparableText,
  shouldEnqueueOwnedWorkInvestigation,
  synthesizeOwnedWorkInvestigationAnswer,
} from "../services/owned-work-investigation.js";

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
          knowledgeChunkCount: 0,
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("enqueues when chunks exist but assistant returned ownership fallback", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What's the status of the migration?",
          knowledgeChunkCount: 3,
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(true);
    });

    it("does not enqueue produce requests", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "Please build the checkout flow this sprint",
          knowledgeChunkCount: 0,
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: false,
        }),
      ).toBe(false);
    });

    it("does not enqueue when a recommendation is present", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeChunkCount: 0,
          assistantText: INVESTIGATION_ENQUEUE_SYNC_STRING,
          hasRecommendation: true,
        }),
      ).toBe(false);
    });

    it("does not enqueue when chunks exist and assistant already answered substantively", () => {
      expect(
        shouldEnqueueOwnedWorkInvestigation({
          humanText: "What did we decide about the vendor?",
          knowledgeChunkCount: 2,
          assistantText: "We picked Acme Cloud in March after legal review.",
          hasRecommendation: false,
        }),
      ).toBe(false);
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

    it("returns honest miss copy when no chunks are available", () => {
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
});
