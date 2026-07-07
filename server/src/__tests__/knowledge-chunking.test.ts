import { describe, expect, it } from "vitest";
import { chunkMarkdownDocument } from "../services/knowledge-chunking.js";

describe("chunkMarkdownDocument", () => {
  it("splits markdown by headings and preserves path/title metadata", () => {
    const chunks = chunkMarkdownDocument({
      path: "wiki/projects/hosted-migration.md",
      contents: `# Hosted Migration

## Status
Migration is in progress.

## Blockers
Credential resolver pending.
`,
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]?.path).toBe("wiki/projects/hosted-migration.md");
    expect(chunks[0]?.title).toBe("Hosted Migration");
    expect(chunks.some((chunk) => chunk.content.includes("Credential resolver pending"))).toBe(true);
  });

  it("returns no chunks for empty documents", () => {
    expect(chunkMarkdownDocument({ path: "wiki/empty.md", contents: "   " })).toEqual([]);
  });
});
