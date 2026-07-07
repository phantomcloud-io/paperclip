import { describe, expect, it, vi, beforeEach } from "vitest";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";

const tryRetrieve = vi.fn();

vi.mock("../services/knowledge-context.js", () => ({
  knowledgeContextService: () => ({
    tryRetrieve,
  }),
}));

import {
  buildFacilitatorKnowledgeQuery,
  formatKnowledgeContextForPrompt,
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

  it("falls back to individual terms when phrase query returns zero chunks", async () => {
    tryRetrieve
      .mockResolvedValueOnce(makeResult([], "hosted migration"))
      .mockResolvedValueOnce(makeResult([], "hosted"))
      .mockResolvedValueOnce(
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
          "migration",
        ),
      );

    const result = await retrieveFacilitatorKnowledge({} as never, "company-1", "hosted migration");
    expect(result?.chunks).toHaveLength(1);
    expect(result?.query).toBe("hosted migration");
    expect(tryRetrieve).toHaveBeenCalledTimes(3);
  });

  it("returns null for empty query without calling retrieve", async () => {
    const result = await retrieveFacilitatorKnowledge({} as never, "company-1", "   ");
    expect(result).toBeNull();
    expect(tryRetrieve).not.toHaveBeenCalled();
  });
});
