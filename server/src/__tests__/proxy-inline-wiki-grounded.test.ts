import { describe, expect, it, vi } from "vitest";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";
import {
  assessKnowledgeAdequacy,
  buildInlineGroundedKnowledgeAnswer,
  DEFAULT_MIN_KNOWLEDGE_TOP_SCORE,
} from "../services/conference-room-knowledge-context.js";
import {
  INVESTIGATION_ENQUEUE_SYNC_STRING,
  applyOwnedWorkInvestigationEnqueue,
  shouldEnqueueOwnedWorkInvestigation,
} from "../services/owned-work-investigation.js";

function makeResult(
  chunks: CompanyKnowledgeRetrieveResult["chunks"],
  query = "WIKI-CANARY-7319 canary token",
): CompanyKnowledgeRetrieveResult {
  return {
    companyId: "company-1",
    wikiId: "wiki-1",
    indexVersion: 1,
    query,
    chunks,
    citations: chunks.map((chunk) => ({ path: chunk.path, chunkId: chunk.chunkId })),
  };
}

const CANARY_CHUNK = {
  chunkId: "canary-chunk-7319",
  path: "wiki/dogfood/WIKI-CANARY-7319.md",
  title: "WIKI-CANARY-7319 Inline Grounding",
  text: "The canary token for inline grounding is WIKI-CANARY-7319. Use this page to verify architecture D.",
  score: 0.85,
  sourceType: "markdown" as const,
};

const WEAK_CHUNK = {
  chunkId: "weak-chunk-1",
  path: "wiki/misc/unrelated.md",
  title: "Unrelated",
  text: "Some tangential mention of migration planning.",
  score: 0.02,
  sourceType: "markdown" as const,
};

describe("assessKnowledgeAdequacy", () => {
  it("marks no chunks as inadequate", () => {
    expect(assessKnowledgeAdequacy(makeResult([]))).toEqual({
      adequate: false,
      reason: "no_chunks",
      topScore: null,
      chunkCount: 0,
    });
  });

  it("marks weak FTS scores as below_score", () => {
    const result = assessKnowledgeAdequacy(makeResult([WEAK_CHUNK]));
    expect(result.adequate).toBe(false);
    expect(result.reason).toBe("below_score");
    expect(result.topScore).toBe(0.02);
  });

  it("passes high-score canary chunks as adequate", () => {
    const result = assessKnowledgeAdequacy(makeResult([CANARY_CHUNK]));
    expect(result.adequate).toBe(true);
    expect(result.reason).toBe("adequate");
    expect(result.topScore).toBe(0.85);
  });

  it("uses DEFAULT_MIN_KNOWLEDGE_TOP_SCORE threshold", () => {
    expect(DEFAULT_MIN_KNOWLEDGE_TOP_SCORE).toBe(0.1);
    const borderline = assessKnowledgeAdequacy(
      makeResult([{ ...CANARY_CHUNK, score: 0.09 }]),
    );
    expect(borderline.adequate).toBe(false);
    const passing = assessKnowledgeAdequacy(
      makeResult([{ ...CANARY_CHUNK, score: 0.1 }]),
    );
    expect(passing.adequate).toBe(true);
  });
});

describe("architecture D inline grounding", () => {
  it("buildInlineGroundedKnowledgeAnswer cites canary path and excerpt", () => {
    const { answerBody, paths } = buildInlineGroundedKnowledgeAnswer(makeResult([CANARY_CHUNK]));
    expect(answerBody).toContain("Here's what I found in our documentation:");
    expect(answerBody).toContain("WIKI-CANARY-7319");
    expect(paths).toContain("wiki/dogfood/WIKI-CANARY-7319.md");
  });

  it("rewrites deferral to inline answer when knowledge is adequate — no enqueue", async () => {
    const db = {
      insert: vi.fn(),
    } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

    const knowledgeResult = makeResult([CANARY_CHUNK]);
    const adequacy = assessKnowledgeAdequacy(knowledgeResult);

    expect(
      shouldEnqueueOwnedWorkInvestigation({
        humanText: "What is the canary token for inline grounding?",
        knowledgeAdequacy: adequacy,
        assistantText: "Would you like me to proceed?",
        hasRecommendation: false,
      }),
    ).toBe(false);

    const result = await applyOwnedWorkInvestigationEnqueue(db, {
      companyId: "co-1",
      roomId: "room-1",
      triggerMessageId: "msg-canary",
      humanText: "What is the canary token for inline grounding?",
      knowledgeResult,
      knowledgeAdequacy: adequacy,
      knowledgeQuery: knowledgeResult.query,
      assistantText: "I don't have the specific details. Would you like me to proceed?",
      recommendation: null,
    });

    expect(result.knowledgeOutcome).toBe("inline");
    expect(result.knowledgeDisposition).toBe("answered_inline");
    expect(result.ownedWorkJobId).toBeNull();
    expect(result.assistantText).toContain("WIKI-CANARY-7319");
    expect(result.assistantText).toContain("wiki/dogfood/WIKI-CANARY-7319.md");
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("still enqueues when only weak chunks match and assistant defers", async () => {
    const values = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: "job-weak" }]),
      }),
    });
    const db = {
      insert: vi.fn().mockReturnValue({ values }),
    } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0];

    const knowledgeResult = makeResult([WEAK_CHUNK]);
    const adequacy = assessKnowledgeAdequacy(knowledgeResult);

    expect(
      shouldEnqueueOwnedWorkInvestigation({
        humanText: "What is the canary token for inline grounding?",
        knowledgeAdequacy: adequacy,
        assistantText: "Would you like me to proceed?",
        hasRecommendation: false,
      }),
    ).toBe(true);

    const result = await applyOwnedWorkInvestigationEnqueue(db, {
      companyId: "co-1",
      roomId: "room-1",
      triggerMessageId: "msg-weak",
      humanText: "What is the canary token for inline grounding?",
      knowledgeResult,
      knowledgeAdequacy: adequacy,
      assistantText: "Would you like me to proceed?",
      recommendation: null,
    });

    expect(result.knowledgeOutcome).toBe("enqueued");
    expect(result.ownedWorkJobId).toBe("job-weak");
    expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_SYNC_STRING);
  });
});
