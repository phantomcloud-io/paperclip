import { describe, expect, it } from "vitest";
import {
  isKnowledgeRetrievalComplete,
  isKnowledgeRetrievalResponsibility,
  knowledgeRetrievalNeedsInvestigation,
  parseRoomResponsibility,
} from "./conference-room-responsibility.js";

describe("conference-room-responsibility", () => {
  it("parses and strips a responsibility block", () => {
    const raw = [
      "I'll track that down and get back to you.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"knowledge_retrieval","owner":"proxy","answered":false,"grounded":false,"needsApproval":false,"backgroundAllowed":true}',
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const parsed = parseRoomResponsibility(raw);
    expect(parsed.cleanedBody).toBe("I'll track that down and get back to you.");
    expect(parsed.blockPresent).toBe(true);
    expect(parsed.blockValid).toBe(true);
    expect(parsed.responsibility).toEqual({
      kind: "knowledge_retrieval",
      owner: "proxy",
      answered: false,
      grounded: false,
      needsApproval: false,
      backgroundAllowed: true,
    });
    expect(isKnowledgeRetrievalResponsibility(parsed.responsibility)).toBe(true);
    expect(knowledgeRetrievalNeedsInvestigation(parsed.responsibility)).toBe(true);
  });

  it("parses answered and grounded complete retrieval", () => {
    const raw =
      'We chose Acme.\n%%RESPONSIBILITY%%\n{"kind":"knowledge_retrieval","answered":true,"grounded":true}\n%%/RESPONSIBILITY%%';
    const parsed = parseRoomResponsibility(raw);
    expect(parsed.blockValid).toBe(true);
    expect(isKnowledgeRetrievalComplete(parsed.responsibility)).toBe(true);
    expect(knowledgeRetrievalNeedsInvestigation(parsed.responsibility)).toBe(false);
  });

  it("treats missing answered/grounded on knowledge_retrieval as needing investigation", () => {
    const parsed = parseRoomResponsibility(
      'Checking.\n%%RESPONSIBILITY%%\n{"kind":"knowledge_retrieval","owner":"proxy"}\n%%/RESPONSIBILITY%%',
    );
    expect(parsed.blockValid).toBe(true);
    expect(isKnowledgeRetrievalComplete(parsed.responsibility)).toBe(false);
    expect(knowledgeRetrievalNeedsInvestigation(parsed.responsibility)).toBe(true);
  });

  it("strips invalid JSON inside a matched block", () => {
    const raw = [
      "Checking our records.",
      "",
      "%%RESPONSIBILITY%%",
      "{not valid json",
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const parsed = parseRoomResponsibility(raw);
    expect(parsed.cleanedBody).toBe("Checking our records.");
    expect(parsed.blockPresent).toBe(true);
    expect(parsed.blockValid).toBe(false);
    expect(parsed.responsibility).toBeNull();
  });

  it("strips a block with a non-whitelisted kind", () => {
    const raw = [
      "On it.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"unknown_kind","owner":"proxy"}',
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const parsed = parseRoomResponsibility(raw);
    expect(parsed.cleanedBody).toBe("On it.");
    expect(parsed.blockValid).toBe(false);
    expect(parsed.responsibility).toBeNull();
  });

  it("parses produce_work and organization_judgment kinds", () => {
    expect(
      parseRoomResponsibility(
        'Ship it.\n%%RESPONSIBILITY%%\n{"kind":"produce_work","owner":"proxy"}\n%%/RESPONSIBILITY%%',
      ).responsibility?.kind,
    ).toBe("produce_work");

    expect(
      parseRoomResponsibility(
        'New home needed.\n%%RESPONSIBILITY%%\n{"kind":"organization_judgment"}\n%%/RESPONSIBILITY%%',
      ).responsibility?.kind,
    ).toBe("organization_judgment");
  });

  it("leaves body unchanged when no block is present", () => {
    expect(parseRoomResponsibility("Plain facilitator reply.")).toEqual({
      cleanedBody: "Plain facilitator reply.",
      responsibility: null,
      blockPresent: false,
      blockValid: false,
    });
  });
});
