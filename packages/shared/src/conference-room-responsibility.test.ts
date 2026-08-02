import { describe, expect, it } from "vitest";
import {
  isKnowledgeRetrievalResponsibility,
  parseRoomResponsibility,
} from "./conference-room-responsibility.js";

describe("conference-room-responsibility", () => {
  it("parses and strips a responsibility block", () => {
    const raw = [
      "I'll track that down and get back to you.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"knowledge_retrieval","owner":"proxy","needsApproval":false,"backgroundAllowed":true}',
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const { cleanedBody, responsibility } = parseRoomResponsibility(raw);
    expect(cleanedBody).toBe("I'll track that down and get back to you.");
    expect(responsibility).toEqual({
      kind: "knowledge_retrieval",
      owner: "proxy",
      needsApproval: false,
      backgroundAllowed: true,
    });
    expect(isKnowledgeRetrievalResponsibility(responsibility)).toBe(true);
  });

  it("strips invalid JSON inside a matched block", () => {
    const raw = [
      "Checking our records.",
      "",
      "%%RESPONSIBILITY%%",
      "{not valid json",
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const { cleanedBody, responsibility } = parseRoomResponsibility(raw);
    expect(cleanedBody).toBe("Checking our records.");
    expect(responsibility).toBeNull();
  });

  it("strips a block with a non-whitelisted kind", () => {
    const raw = [
      "On it.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"unknown_kind","owner":"proxy"}',
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    const { cleanedBody, responsibility } = parseRoomResponsibility(raw);
    expect(cleanedBody).toBe("On it.");
    expect(responsibility).toBeNull();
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
    });
  });
});
