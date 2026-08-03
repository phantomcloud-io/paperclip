import { describe, expect, it } from "vitest";
import { resolveFreshWorkingContextProjectId, writeWorkingContext } from "../services/conference-room-working-context.js";
import {
  preferProjectMatchedChunks,
  preferProjectMatchedKnowledge,
} from "../services/investigation-retrieval.js";

describe("resolveFreshWorkingContextProjectId", () => {
  it("returns null when stale or missing", () => {
    expect(resolveFreshWorkingContextProjectId(null)).toBeNull();
    expect(
      resolveFreshWorkingContextProjectId(
        writeWorkingContext(null, {
          projectId: "proj-stale",
          setAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
        }),
      ),
    ).toBeNull();
    expect(
      resolveFreshWorkingContextProjectId(
        writeWorkingContext(null, {
          projectId: "proj-fresh",
          setAt: new Date().toISOString(),
        }),
      ),
    ).toBe("proj-fresh");
  });
});

describe("preferProjectMatchedChunks", () => {
  it("surfaces project-named wiki hits before other company hits", () => {
    const reordered = preferProjectMatchedChunks(
      [
        {
          chunkId: "c1",
          path: "wiki/company/overview.md",
          title: "Overview",
          text: "Company overview",
          score: 0.5,
          sourceType: "markdown",
        },
        {
          chunkId: "c2",
          path: "wiki/projects/phantom-agent/decisions.md",
          title: "Phantom Agent decisions",
          text: "Use hosted checkout",
          score: 0.4,
          sourceType: "markdown",
        },
      ],
      "Phantom Agent",
    );
    expect(reordered.map((chunk) => chunk.chunkId)).toEqual(["c2", "c1"]);
  });

  it("preferProjectMatchedKnowledge is a no-op without project name", () => {
    const result = {
      companyId: "co-1",
      wikiId: "wiki",
      indexVersion: 1,
      query: "checkout",
      chunks: [
        {
          chunkId: "c1",
          path: "wiki/a.md",
          title: "A",
          text: "a",
          score: 0.5,
          sourceType: "markdown",
        },
      ],
      citations: [{ path: "wiki/a.md", chunkId: "c1" }],
    };
    expect(preferProjectMatchedKnowledge(result, null)).toBe(result);
  });
});
