import { describe, expect, it } from "vitest";
import {
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
} from "../services/conference-room-facilitator-stream.js";

describe("conference-room-facilitator-stream", () => {
  it("maps CEO agent messages to assistant turns", () => {
    expect(
      buildFacilitatorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "status?" },
          {
            authorType: "agent",
            authorUserId: null,
            authorAgentId: "ceo-1",
            body: "All clear.",
          },
        ],
        "ceo-1",
      ),
    ).toEqual([
      { role: "user", content: "[user-1]: status?" },
      { role: "assistant", content: "All clear." },
    ]);
  });

  it("uses human-readable speaker labels when provided", () => {
    expect(
      buildFacilitatorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "yes, accept" },
        ],
        "ceo-1",
        new Map([["user-1", "Ben"]]),
      ),
    ).toEqual([{ role: "user", content: "[Ben]: yes, accept" }]);
  });

  it("includes conference room context in the system prompt", () => {
    expect(buildFacilitatorSystemPrompt("Conference Room")).toContain("Conference Room context");
    expect(buildFacilitatorSystemPrompt("Conference Room")).toContain("Do not mention internal issue IDs");
    expect(buildFacilitatorSystemPrompt("Conference Room")).not.toContain(
      "Live company state (authoritative snapshot",
    );
  });

  it("injects company state markdown into the system prompt", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", "### Integrations\n- github: connected");
    expect(prompt).toContain("Live company state (authoritative snapshot");
    expect(prompt).toContain("github: connected");
    expect(prompt).toContain("Do not ask humans to run curl");
  });

  it("injects relevant company knowledge into the system prompt", () => {
    const knowledge = [
      "Relevant Company Knowledge (indexed wiki — cite `path` when using facts below):",
      "- path: wiki/concepts/knowledge-base.md",
      "  heading: Knowledge Base",
      "  excerpt: Hosted migration uses wiki_chunks.",
    ].join("\n");
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, knowledge);
    expect(prompt).toContain("Relevant Company Knowledge");
    expect(prompt).toContain("wiki/concepts/knowledge-base.md");
    expect(prompt).toContain("cite the `path`");
  });
});
