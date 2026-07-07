import { describe, expect, it, vi, beforeEach } from "vitest";

const tryRetrieve = vi.fn();

vi.mock("../services/knowledge-context.js", () => ({
  knowledgeContextService: () => ({
    tryRetrieve,
  }),
}));

import {
  buildAgentKnowledgeQuery,
  retrieveAgentKnowledge,
} from "../services/agent-knowledge-context.js";

describe("agent-knowledge-context", () => {
  beforeEach(() => {
    tryRetrieve.mockReset();
  });

  it("builds query from issue title and description excerpt", () => {
    expect(
      buildAgentKnowledgeQuery({
        title: "Implement Knowledge Base sync",
        description: "Wire GitHub adapter for hosted companies.",
      }),
    ).toBe("Implement Knowledge Base sync Wire GitHub adapter for hosted companies.");
  });

  it("retrieves knowledge scoped to agent id", async () => {
    tryRetrieve.mockResolvedValueOnce({
      companyId: "company-1",
      wikiId: "wiki-1",
      indexVersion: 1,
      query: "migration",
      chunks: [
        {
          chunkId: "chunk-1",
          path: "wiki/ops/migration.md",
          title: "Migration",
          text: "Hosted migration checklist.",
          score: 0.8,
          sourceType: "markdown",
        },
      ],
      citations: [{ path: "wiki/ops/migration.md", chunkId: "chunk-1" }],
    });

    const result = await retrieveAgentKnowledge(
      {} as never,
      "company-1",
      "agent-1",
      { title: "Hosted migration validation" },
    );

    expect(result?.chunks).toHaveLength(1);
    expect(tryRetrieve).toHaveBeenCalledWith("company-1", {
      query: "Hosted migration validation",
      limit: 5,
      agentId: "agent-1",
    });
  });
});
