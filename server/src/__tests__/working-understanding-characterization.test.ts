/**
 * Characterization baseline for Phase 1 of Working Understanding
 * (proxy-mobile docs/plans/2026-08-07-working-understanding-plan.md).
 *
 * These tests pin the CURRENT behavior of the facilitator prompt composition
 * and the knowledge-adequacy loader contract — the surfaces the Phase 1
 * extraction must preserve byte-for-byte. They deliberately touch neither
 * routes/conference-rooms.ts nor conference-room-facilitator-handoff.ts:
 * they encode what those call sites currently produce through the pure
 * builder, so `buildFacilitatorPromptInputsFromBundle` can later be asserted
 * against the same fixtures.
 *
 * If one of these fails after a refactor, the refactor changed live prompt
 * bytes — that is a finding, not a test to update casually.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MIN_KNOWLEDGE_TOP_SCORE,
  assessKnowledgeAdequacy,
} from "../services/conference-room-knowledge-context.js";
import {
  buildFacilitatorSystemPrompt,
  loadProxyOperatingPrinciplesForFacilitator,
  type FacilitatorPromptOptions,
} from "../services/conference-room-facilitator-stream.js";
import {
  GOLDEN_PROMPT_SCENARIOS,
  buildGoldenPrompt,
} from "./fixtures/working-understanding-golden-scenarios.js";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";

const here = path.dirname(fileURLToPath(import.meta.url));

const ROOM_TITLE = "Phantom HQ";

const FULL_OPTS: FacilitatorPromptOptions = {
  conversationMode: "discussion",
  instructionExcerpt: "PERSONA_EXCERPT — You are Proxy, calm and direct.",
  workingContextMarkdown: "WORKING_CONTEXT_SECTION — Current focus: Phantom Agent",
  projectMemoryMarkdown: "PROJECT_MEMORY_SECTION — Purpose: agent platform",
  userModelMarkdown: "USER_MODEL_SECTION — Prefers outcomes over machinery",
  completedIssueContext: "COMPLETED_ISSUE_SECTION — PHA-1046 findings",
  recentWorkReceiptsMarkdown: "WORK_RECEIPTS_SECTION — Accepted: PHA-1050",
  mentionedSkillsMarkdown: "SKILLS_SECTION — @paperclip-board",
  presentHumanParticipants: [{ name: "Ben", userId: "user-1" }],
  actOnBehalfEnabled: true,
  accessibleRooms: [{ id: "room-2", title: "Launch", projectId: null }],
};

const COMPANY_STATE = "COMPANY_STATE_SECTION — ### Task counts";
const KNOWLEDGE = "KNOWLEDGE_SECTION — Relevant Company Knowledge";

function orderedIndices(prompt: string, markers: string[]): number[] {
  return markers.map((marker) => {
    const index = prompt.indexOf(marker);
    expect(index, `marker missing from prompt: ${marker}`).toBeGreaterThanOrEqual(0);
    return index;
  });
}

describe("buildFacilitatorSystemPrompt — golden byte-exact baseline", () => {
  /**
   * A failure here means live facilitator prompt BYTES changed — including
   * separators, section positions, and always-on sections like presence and
   * act-on-behalf. That is a reviewed decision: regenerate the fixture only
   * per the instructions in fixtures/working-understanding-golden-scenarios.ts.
   */
  it.each(GOLDEN_PROMPT_SCENARIOS)("$name matches its golden fixture byte-for-byte", (scenario) => {
    const golden = readFileSync(path.join(here, "fixtures", scenario.fixtureFile), "utf-8");
    expect(buildGoldenPrompt(scenario)).toBe(golden);
  });
});

describe("buildFacilitatorSystemPrompt — composition baseline", () => {
  it("is deterministic: identical inputs produce identical bytes", () => {
    const a = buildFacilitatorSystemPrompt(ROOM_TITLE, COMPANY_STATE, KNOWLEDGE, FULL_OPTS);
    const b = buildFacilitatorSystemPrompt(ROOM_TITLE, COMPANY_STATE, KNOWLEDGE, FULL_OPTS);
    expect(a).toBe(b);
  });

  it("composes sections in the current authoritative order", () => {
    const prompt = buildFacilitatorSystemPrompt(ROOM_TITLE, COMPANY_STATE, KNOWLEDGE, FULL_OPTS);
    const indices = orderedIndices(prompt, [
      "The following agent persona is authoritative for tone, voice, and conversational behavior:",
      "PERSONA_EXCERPT",
      "Operating contracts (authoritative — override soft helpdesk habits):",
      "You are Proxy, the room facilitator — a live governance space for humans and seated domain advisors.",
      "Room context:",
      `- You are Proxy, the default facilitator in the "${ROOM_TITLE}" room.`,
      "Conversation mode: Discussion",
      "Humans presently in this room (live presence — authoritative):",
      "- Ben",
      "WORKING_CONTEXT_SECTION",
      "PROJECT_MEMORY_SECTION",
      "COMPLETED_ISSUE_SECTION",
      "WORK_RECEIPTS_SECTION",
      "Live company state (authoritative snapshot — prefer this over chat memory):",
      "COMPANY_STATE_SECTION",
      "KNOWLEDGE_SECTION",
      "SKILLS_SECTION",
      "Act on behalf (private Proxy thread only):",
      "Accessible rooms for this user (same authz as Chat rail):",
      "- id: room-2 | title: Launch",
      "Apply the following about this person to how you respond this turn (it is authoritative, and overrides generic helpfulness):",
      "USER_MODEL_SECTION",
      "%%RESPONSIBILITY%%",
    ]);
    const sorted = [...indices].sort((a, b) => a - b);
    expect(indices).toEqual(sorted);
  });

  it("starts with the operating principles when no persona excerpt is present", () => {
    const prompt = buildFacilitatorSystemPrompt(ROOM_TITLE, undefined, undefined, {});
    expect(prompt.startsWith(loadProxyOperatingPrinciplesForFacilitator())).toBe(true);
    expect(prompt).not.toContain("agent persona is authoritative");
  });

  it("omits every optional section whose markdown is absent or whitespace", () => {
    const prompt = buildFacilitatorSystemPrompt(ROOM_TITLE, "   ", "", {
      userModelMarkdown: "  \n",
      workingContextMarkdown: undefined,
      recentWorkReceiptsMarkdown: "",
    });
    expect(prompt).not.toContain(
      "Apply the following about this person to how you respond this turn",
    );
    expect(prompt).not.toContain(
      "Live company state (authoritative snapshot — prefer this over chat memory):",
    );
    expect(prompt).not.toContain("WORKING_CONTEXT_SECTION");
  });

  it("trims section markdown before insertion (user model shown as exemplar)", () => {
    const prompt = buildFacilitatorSystemPrompt(ROOM_TITLE, undefined, undefined, {
      userModelMarkdown: "\n\n  USER_MODEL_SECTION — trimmed  \n",
    });
    expect(prompt).toContain(
      "Apply the following about this person to how you respond this turn (it is authoritative, and overrides generic helpfulness):\nUSER_MODEL_SECTION — trimmed",
    );
  });

  it("brainstorm mode swaps dispatch machinery for exploration policy", () => {
    const brainstorm = buildFacilitatorSystemPrompt(ROOM_TITLE, undefined, undefined, {
      conversationMode: "brainstorm",
    });
    const discussion = buildFacilitatorSystemPrompt(ROOM_TITLE, undefined, undefined, {});
    expect(brainstorm).toContain("Conversation mode: Brainstorm");
    expect(brainstorm).not.toContain('"kind":"staff_team"');
    expect(discussion).toContain("Conversation mode: Discussion");
    expect(discussion).toContain('"kind":"staff_team"');
  });

  it("post-accept turns carry the one-short-sentence directive", () => {
    const prompt = buildFacilitatorSystemPrompt(ROOM_TITLE, undefined, undefined, {
      recommendationJustAccepted: true,
    });
    expect(prompt).toContain(
      "The founder just affirmed your pending recommendation — it was accepted and filed this turn",
    );
    expect(prompt).toContain("Do NOT summarize the task.");
  });

  it("the one-ask ceiling and thin-signals fail-closed rule are present verbatim (Phase 2 replaces this static text with the computed verdict)", () => {
    const principles = loadProxyOperatingPrinciplesForFacilitator();
    expect(principles).toContain(
      "- At most one clarifying or forward ask per turn — never a checklist. Fail closed when signals are thin: answer plainly and stop rather than invent a steering question.",
    );
    expect(principles).toContain(
      "- Judgment order (light): Founder intent → Company state (store-backed only; never invent) → Working Context → Knowledge → Execution.",
    );
  });
});

describe("assessKnowledgeAdequacy — loader contract baseline", () => {
  function resultWithScores(scores: number[]): CompanyKnowledgeRetrieveResult {
    return {
      companyId: "company-1",
      wikiId: "wiki-1",
      indexVersion: 1,
      query: "q",
      chunks: scores.map((score, i) => ({
        chunkId: `chunk-${i}`,
        path: `wiki/${i}.md`,
        title: null,
        text: "text",
        score,
        sourceType: "wiki",
      })),
      citations: [],
    };
  }

  it("null and empty results are no_chunks", () => {
    expect(assessKnowledgeAdequacy(null)).toEqual({
      adequate: false,
      reason: "no_chunks",
      topScore: null,
      chunkCount: 0,
    });
    expect(assessKnowledgeAdequacy(resultWithScores([]))).toEqual({
      adequate: false,
      reason: "no_chunks",
      topScore: null,
      chunkCount: 0,
    });
  });

  it("a top score exactly at the default threshold is adequate (>= semantics)", () => {
    expect(assessKnowledgeAdequacy(resultWithScores([DEFAULT_MIN_KNOWLEDGE_TOP_SCORE]))).toEqual({
      adequate: true,
      reason: "adequate",
      topScore: DEFAULT_MIN_KNOWLEDGE_TOP_SCORE,
      chunkCount: 1,
    });
  });

  it("just below the default threshold is below_score", () => {
    const belowThreshold = DEFAULT_MIN_KNOWLEDGE_TOP_SCORE - 0.001;
    expect(assessKnowledgeAdequacy(resultWithScores([belowThreshold]))).toEqual({
      adequate: false,
      reason: "below_score",
      topScore: belowThreshold,
      chunkCount: 1,
    });
  });

  it("adequacy keys on the best chunk, not the first", () => {
    const adequacy = assessKnowledgeAdequacy(resultWithScores([0.02, 0.55, 0.04]));
    expect(adequacy.adequate).toBe(true);
    expect(adequacy.topScore).toBe(0.55);
  });

  it("minChunks override gates on count even when scores pass", () => {
    expect(
      assessKnowledgeAdequacy(resultWithScores([0.9]), { minChunks: 2 }),
    ).toMatchObject({ adequate: false, reason: "below_score", chunkCount: 1 });
  });
});
