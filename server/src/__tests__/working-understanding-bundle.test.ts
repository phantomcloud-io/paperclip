import { describe, expect, it } from "vitest";
import {
  buildUnderstandingReceipt,
  derivePersonContextSignal,
  type UnderstandingSufficiency,
  type WorkingUnderstandingBundle,
} from "../services/working-understanding-bundle.js";

const PERSON_MARKER = "PERSON_STATEMENT_MARKER prefers deep work before nine";
const CHUNK_MARKER = "CHUNK_TEXT_MARKER browser stream layering decision";
const COMPANY_MARKER = "COMPANY_MARKDOWN_MARKER task counts";

function makeBundle(): WorkingUnderstandingBundle {
  return {
    surface: "facilitator_stream",
    companyId: "company-1",
    roomId: "room-1",
    assembledAt: "2026-08-07T12:00:00.000Z",
    company: { status: "loaded", markdown: COMPANY_MARKER },
    knowledge: {
      status: "loaded",
      query: "browser stream",
      result: {
        companyId: "company-1",
        wikiId: "wiki-1",
        indexVersion: 3,
        query: "browser stream",
        chunks: [
          {
            chunkId: "chunk-1",
            path: "wiki/decisions/browser.md",
            title: "Browser",
            text: CHUNK_MARKER,
            score: 0.62,
            sourceType: "wiki",
          },
        ],
        citations: [{ path: "wiki/decisions/browser.md", chunkId: "chunk-1" }],
      },
      adequacy: { adequate: true, reason: "adequate", topScore: 0.62, chunkCount: 1 },
      markdown: `Relevant Company Knowledge:\n${CHUNK_MARKER}`,
    },
    project: {
      status: "loaded",
      turnHome: {
        projectId: "project-1",
        projectName: "Phantom Agent",
        source: "room_project",
        memory: {},
      },
      workingContextMarkdown: "Working Context: Phantom Agent",
    },
    person: { status: "loaded", markdown: `## About this person\n- ${PERSON_MARKER}` },
    persona: { status: "loaded", instructionExcerpt: "You are Proxy." },
    skills: { status: "skipped" },
    workReceipts: { status: "empty" },
  };
}

function makeSufficiency(): UnderstandingSufficiency {
  return {
    verdict: "proceed",
    askBudget: 1,
    signals: {
      knowledge: { adequate: true, reason: "adequate", topScore: 0.62, chunkCount: 1 },
      companyDepth: { goals: 2, activeIssues: 3, agents: 4, integrations: 1 },
      projectFocus: "room_project",
      personContext: "present",
      intent: { investigation: false, produce: false },
      capability: { status: "not_evaluated" },
    },
    reasons: ["knowledge_adequate", "known_project_focus"],
  };
}

describe("derivePersonContextSignal", () => {
  it("maps skipped to withheld (surface deliberately compiles nothing)", () => {
    expect(derivePersonContextSignal({ status: "skipped" })).toBe("withheld");
  });

  it("maps loaded markdown to present", () => {
    expect(derivePersonContextSignal({ status: "loaded", markdown: "x" })).toBe("present");
  });

  it("maps empty status, missing markdown, and whitespace markdown to empty", () => {
    expect(derivePersonContextSignal({ status: "empty" })).toBe("empty");
    expect(derivePersonContextSignal({ status: "loaded" })).toBe("empty");
    expect(derivePersonContextSignal({ status: "loaded", markdown: "  \n" })).toBe("empty");
  });
});

describe("buildUnderstandingReceipt", () => {
  it("carries verdict, budget, reasons, per-source statuses, and adequacy numbers", () => {
    const receipt = buildUnderstandingReceipt(makeBundle(), makeSufficiency());
    expect(receipt).toEqual({
      surface: "facilitator_stream",
      companyId: "company-1",
      roomId: "room-1",
      assembledAt: "2026-08-07T12:00:00.000Z",
      verdict: "proceed",
      askBudget: 1,
      reasons: ["knowledge_adequate", "known_project_focus"],
      sources: {
        company: "loaded",
        knowledge: "loaded",
        project: "loaded",
        person: "loaded",
        persona: "loaded",
        skills: "skipped",
        workReceipts: "empty",
      },
      knowledge: { adequate: true, reason: "adequate", topScore: 0.62, chunkCount: 1 },
      projectFocus: "room_project",
      personContext: "present",
    });
  });

  it("never carries source content — person statements, chunk text, and markdown stay out", () => {
    const serialized = JSON.stringify(buildUnderstandingReceipt(makeBundle(), makeSufficiency()));
    expect(serialized).not.toContain(PERSON_MARKER);
    expect(serialized).not.toContain(CHUNK_MARKER);
    expect(serialized).not.toContain(COMPANY_MARKER);
    expect(serialized).not.toContain("About this person");
    expect(serialized).not.toContain("chunk-1");
    expect(serialized).not.toContain("wiki/decisions");
  });

  it("has exactly the declared key set — new fields must be a deliberate decision", () => {
    const receipt = buildUnderstandingReceipt(makeBundle(), makeSufficiency());
    expect(Object.keys(receipt).sort()).toEqual([
      "askBudget",
      "assembledAt",
      "companyId",
      "knowledge",
      "personContext",
      "projectFocus",
      "reasons",
      "roomId",
      "sources",
      "surface",
      "verdict",
    ]);
  });

  it("copies reasons and adequacy — mutating the receipt cannot corrupt the verdict", () => {
    const sufficiency = makeSufficiency();
    const bundle = makeBundle();
    const receipt = buildUnderstandingReceipt(bundle, sufficiency);
    receipt.reasons.push("tampered");
    receipt.knowledge.chunkCount = 99;
    expect(sufficiency.reasons).toEqual(["knowledge_adequate", "known_project_focus"]);
    expect(bundle.knowledge.adequacy.chunkCount).toBe(1);
  });
});
