import { describe, expect, it } from "vitest";
import {
  buildAdvisorLlmMessages,
  buildAdvisorSystemPrompt,
  truncateInstructionExcerpt,
} from "../services/conference-room-advisor-stream.js";

describe("conference-room-advisor-stream", () => {
  it("maps advisor agent messages to assistant turns", () => {
    expect(
      buildAdvisorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "@Finance cost?" },
          {
            authorType: "agent",
            authorUserId: null,
            authorAgentId: "finance-1",
            body: "Runway looks healthy.",
          },
        ],
        "finance-1",
        "Finance",
      ),
    ).toEqual([
      { role: "user", content: "[user-1]: @Finance cost?" },
      { role: "assistant", content: "Runway looks healthy." },
    ]);
  });

  it("uses human-readable speaker labels when provided", () => {
    expect(
      buildAdvisorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "do you agree?" },
        ],
        "cmo-1",
        "CMO",
        new Map([["user-1", "Ben"]]),
      ),
    ).toEqual([{ role: "user", content: "[Ben]: do you agree?" }]);
  });

  it("includes governance and company state in the advisor system prompt", () => {
    const prompt = buildAdvisorSystemPrompt({
      roomTitle: "Conference Room",
      advisorName: "Finance",
      advisorRole: "finance",
      instructionExcerpt: "Focus on runway and ROI.",
      companyStateMarkdown: "### Blockers\n- none",
    });
    expect(prompt).toContain("expertise, not authority");
    expect(prompt).toContain("Focus on runway and ROI.");
    expect(prompt).toContain("Blockers");
    expect(prompt).toContain("Do not emit recommendation blocks");
    expect(prompt).toContain("@mention them (e.g. @CEO, @CTO)");
  });

  it("truncates long instruction excerpts", () => {
    const excerpt = truncateInstructionExcerpt("x".repeat(5_000), 100);
    expect(excerpt.length).toBeLessThan(200);
    expect(excerpt).toContain("[truncated for instruction excerpt token budget]");
  });
});
