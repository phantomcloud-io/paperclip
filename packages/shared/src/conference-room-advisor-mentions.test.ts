import { describe, expect, it } from "vitest";
import { buildAgentMentionHref } from "./project-mentions.js";
import { resolveSeatedAdvisorMentions } from "./conference-room-advisor-mentions.js";

describe("resolveSeatedAdvisorMentions", () => {
  const advisors = [
    { agentId: "finance-1", name: "Finance" },
    { agentId: "cto-1", name: "CTO" },
  ];

  it("matches plain @Name mentions for seated advisors", () => {
    expect(resolveSeatedAdvisorMentions("@Finance what is the runway?", advisors)).toEqual([
      "finance-1",
    ]);
  });

  it("matches markdown agent mention links for seated advisors", () => {
    const body = `Please review [Finance](${buildAgentMentionHref("finance-1")})`;
    expect(resolveSeatedAdvisorMentions(body, advisors)).toEqual(["finance-1"]);
  });

  it("ignores mentions of agents not seated as advisors", () => {
    const body = `[@QA](${buildAgentMentionHref("qa-1")}) thoughts?`;
    expect(resolveSeatedAdvisorMentions(body, advisors)).toEqual([]);
  });

  it("dedupes multiple mention forms for the same advisor", () => {
    const body = `@Finance and [Finance](${buildAgentMentionHref("finance-1")})`;
    expect(resolveSeatedAdvisorMentions(body, advisors)).toEqual(["finance-1"]);
  });
});
