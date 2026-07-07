import { describe, expect, it } from "vitest";
import {
  buildKnowledgeOrSearchQuery,
  extractKnowledgeSearchTerms,
  pathBoostPatternForQuery,
  planKnowledgeRetrieveAttempts,
} from "../services/knowledge-retrieve-search.js";

describe("knowledge-retrieve-search", () => {
  it("extracts unique terms sorted longest-first", () => {
    expect(extractKnowledgeSearchTerms("knowledge base hosted")).toEqual([
      "knowledge",
      "hosted",
      "base",
    ]);
  });

  it("builds OR query for websearch_to_tsquery", () => {
    expect(buildKnowledgeOrSearchQuery(["migration", "hosted"])).toBe("migration | hosted");
    expect(buildKnowledgeOrSearchQuery(["migration"])).toBeNull();
  });

  it("plans AND then OR then term fallback attempts", () => {
    const attempts = planKnowledgeRetrieveAttempts("knowledge base hosted");
    expect(attempts[0]).toEqual({ searchQuery: "knowledge base hosted", mode: "plain" });
    expect(attempts[1]).toEqual({
      searchQuery: "knowledge | hosted | base",
      mode: "websearch",
    });
    expect(attempts.slice(2).map((a) => a.searchQuery)).toEqual(["knowledge", "hosted", "base"]);
  });

  it("uses single plain attempt for one-word queries", () => {
    expect(planKnowledgeRetrieveAttempts("migration")).toEqual([
      { searchQuery: "migration", mode: "plain" },
    ]);
  });

  it("builds path boost pattern from longest term", () => {
    expect(pathBoostPatternForQuery("hosted migration validation")).toBe("%validation%");
  });
});
