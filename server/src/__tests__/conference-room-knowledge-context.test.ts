import { describe, expect, it, vi, beforeEach } from "vitest";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";

const tryRetrieve = vi.fn();

vi.mock("../services/knowledge-context.js", () => ({
  knowledgeContextService: () => ({
    tryRetrieve,
  }),
}));

import {
  assessKnowledgeAdequacy,
  buildFacilitatorKnowledgeQuery,
  buildInlineGroundedKnowledgeAnswer,
  formatFacilitatorKnowledgeMarkdown,
  formatKnowledgeContextForPrompt,
  formatKnowledgeMissForPrompt,
  hashKnowledgeQuery,
  retrieveFacilitatorKnowledge,
  truncateKnowledgeExcerpt,
} from "../services/conference-room-knowledge-context.js";

function makeResult(
  chunks: CompanyKnowledgeRetrieveResult["chunks"],
  query = "test",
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

describe("conference-room-knowledge-context", () => {
  beforeEach(() => {
    tryRetrieve.mockReset();
  });

  it("builds query from latest user message and room title", () => {
    expect(
      buildFacilitatorKnowledgeQuery("What do we know about hosted migration?", "Conference Room"),
    ).toBe("What do we know about hosted migration? Conference Room");
  });

  it("strips mention markup from query text", () => {
    expect(
      buildFacilitatorKnowledgeQuery("@[Ben](user:1) what about migration?", "CEO Room"),
    ).toBe("Ben what about migration? CEO Room");
  });

  it("truncates long excerpts for prompt injection", () => {
    const long = "word ".repeat(80).trim();
    expect(truncateKnowledgeExcerpt(long, 40).endsWith("…")).toBe(true);
    expect(truncateKnowledgeExcerpt(long, 40).length).toBeLessThanOrEqual(40);
  });

  it("formats compact knowledge block with path, heading, and excerpt", () => {
    const formatted = formatKnowledgeContextForPrompt(
      makeResult([
        {
          chunkId: "chunk-1",
          path: "wiki/concepts/knowledge-base.md",
          title: "Knowledge Base",
          text: "Hosted migration uses Postgres wiki_chunks for retrieval.",
          score: 0.9,
          sourceType: "markdown",
        },
      ]),
    );
    expect(formatted).toContain("Relevant Company Knowledge");
    expect(formatted).toContain("path: wiki/concepts/knowledge-base.md");
    expect(formatted).toContain("heading: Knowledge Base");
    expect(formatted).toContain("excerpt: Hosted migration");
  });

  it("hashes queries for safe logging", () => {
    expect(hashKnowledgeQuery("hosted migration")).toHaveLength(16);
    expect(hashKnowledgeQuery("hosted migration")).not.toBe(hashKnowledgeQuery("migration hosted"));
  });

  it("delegates retrieval to the knowledge service (fallback handled in retrieve API)", async () => {
    tryRetrieve.mockResolvedValueOnce(
      makeResult(
        [
          {
            chunkId: "chunk-m",
            path: "wiki/ops/migration.md",
            title: "Migration",
            text: "Migration checklist for hosted deploy.",
            score: 0.5,
            sourceType: "markdown",
          },
        ],
        "hosted migration",
      ),
    );

    const result = await retrieveFacilitatorKnowledge({} as never, "company-1", "hosted migration");
    expect(result?.chunks).toHaveLength(1);
    expect(result?.query).toBe("hosted migration");
    expect(tryRetrieve).toHaveBeenCalledTimes(1);
  });

  it("returns null for empty query without calling retrieve", async () => {
    const result = await retrieveFacilitatorKnowledge({} as never, "company-1", "   ");
    expect(result).toBeNull();
    expect(tryRetrieve).not.toHaveBeenCalled();
  });

  it("formats a miss hint when knowledge is enabled but no chunks matched", () => {
    const miss = formatKnowledgeMissForPrompt("CI/CD worker pool");
    expect(miss).toContain("No indexed excerpts matched");
    expect(miss).toContain("track it down");
    expect(miss).toContain("investigation, not project work");
    expect(miss).toContain("Do NOT create a task");

    expect(formatFacilitatorKnowledgeMarkdown(null, "anything")).toBeUndefined();
    expect(formatFacilitatorKnowledgeMarkdown(makeResult([], "CI/CD"), "CI/CD")).toContain(
      "No indexed excerpts matched",
    );
    expect(
      formatFacilitatorKnowledgeMarkdown(
        makeResult([
          {
            chunkId: "c1",
            path: "wiki/x.md",
            title: "X",
            text: "Hello",
            score: 1,
            sourceType: "markdown",
          },
        ]),
        "hello",
      ),
    ).toContain("Relevant Company Knowledge");
  });

  it("assesses knowledge adequacy from chunk scores", () => {
    expect(assessKnowledgeAdequacy(makeResult([])).adequate).toBe(false);
    expect(
      assessKnowledgeAdequacy(
        makeResult([
          {
            chunkId: "weak",
            path: "wiki/x.md",
            title: "X",
            text: "Hello",
            score: 0.01,
            sourceType: "markdown",
          },
        ]),
      ).adequate,
    ).toBe(false);
    expect(
      assessKnowledgeAdequacy(
        makeResult([
          {
            chunkId: "strong",
            path: "wiki/y.md",
            title: "Y",
            text: "Hello",
            score: 0.9,
            sourceType: "markdown",
          },
        ]),
      ).adequate,
    ).toBe(true);
  });

  it("builds inline grounded answers with citations", () => {
    const { answerBody } = buildInlineGroundedKnowledgeAnswer(
      makeResult([
        {
          chunkId: "c1",
          path: "wiki/concepts/knowledge-base.md",
          title: "Knowledge Base",
          text: "Hosted migration uses Postgres wiki_chunks for retrieval.",
          score: 0.9,
          sourceType: "markdown",
        },
      ]),
    );
    expect(answerBody).toContain("Here's what I found in our documentation:");
    expect(answerBody).toContain("`wiki/concepts/knowledge-base.md`");
  });
});
