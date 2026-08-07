/**
 * Golden-prompt scenarios for the Working Understanding characterization
 * baseline. Shared between the test (working-understanding-characterization
 * .test.ts) and the regeneration snippet below, so the two can never drift.
 *
 * The .golden.txt fixtures beside this file are the byte-exact output of
 * buildFacilitatorSystemPrompt for each scenario at the baseline commit.
 * A diff in a golden means live facilitator prompt bytes changed — that is a
 * reviewed decision, never a casual snapshot update. To regenerate after such
 * a decision, run from server/:
 *
 *   pnpm exec tsx -e 'import("./src/__tests__/fixtures/working-understanding-golden-scenarios.js").then(m => m.writeGoldenFixtures())'
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFacilitatorSystemPrompt,
  type FacilitatorPromptOptions,
} from "../../services/conference-room-facilitator-stream.js";

export type GoldenPromptScenario = {
  name: string;
  fixtureFile: string;
  roomTitle: string;
  companyStateMarkdown?: string;
  knowledgeMarkdown?: string;
  opts: FacilitatorPromptOptions;
};

const COMPANY_STATE = "COMPANY_STATE_SECTION — ### Task counts\n- Open: 3";
const KNOWLEDGE = "KNOWLEDGE_SECTION — Relevant Company Knowledge (path: wiki/decisions/browser.md)";

export const GOLDEN_PROMPT_SCENARIOS: GoldenPromptScenario[] = [
  {
    name: "full discussion turn with act-on-behalf and presence (call site A shape)",
    fixtureFile: "working-understanding-prompt-full-discussion.golden.txt",
    roomTitle: "Phantom HQ",
    companyStateMarkdown: COMPANY_STATE,
    knowledgeMarkdown: KNOWLEDGE,
    opts: {
      conversationMode: "discussion",
      instructionExcerpt: "PERSONA_EXCERPT — You are Proxy, calm and direct.",
      workingContextMarkdown: "WORKING_CONTEXT_SECTION — Current focus: Phantom Agent",
      projectMemoryMarkdown: "PROJECT_MEMORY_SECTION — Purpose: agent platform",
      userModelMarkdown: "USER_MODEL_SECTION — Prefers outcomes over machinery",
      completedIssueContext: "COMPLETED_ISSUE_SECTION — PHA-1046 findings",
      recentWorkReceiptsMarkdown: "WORK_RECEIPTS_SECTION — Accepted: PHA-1050",
      mentionedSkillsMarkdown: "SKILLS_SECTION — @paperclip-board",
      presentHumanParticipants: [
        { name: "Ben", userId: "user-1" },
        { name: "", userId: "user-2" },
      ],
      actOnBehalfEnabled: true,
      accessibleRooms: [
        { id: "room-2", title: "Launch", projectId: null },
        { id: "room-3", title: "Engineering", projectId: "project-9" },
      ],
    },
  },
  {
    name: "brainstorm with objective",
    fixtureFile: "working-understanding-prompt-brainstorm.golden.txt",
    roomTitle: "Phantom HQ",
    companyStateMarkdown: COMPANY_STATE,
    opts: {
      conversationMode: "brainstorm",
      modeObjective: "Find the launch narrative",
      userModelMarkdown: "USER_MODEL_SECTION — Prefers outcomes over machinery",
      presentHumanParticipants: [{ name: "Ben", userId: "user-1" }],
    },
  },
  {
    name: "ending brainstorm (summary directive variant)",
    fixtureFile: "working-understanding-prompt-ending-brainstorm.golden.txt",
    roomTitle: "Phantom HQ",
    opts: {
      conversationMode: "brainstorm",
      modeObjective: "Find the launch narrative",
      endingBrainstorm: true,
    },
  },
  {
    name: "advisor handoff turn (call site B shape)",
    fixtureFile: "working-understanding-prompt-advisor-handoff.golden.txt",
    roomTitle: "Phantom HQ",
    companyStateMarkdown: COMPANY_STATE,
    knowledgeMarkdown: KNOWLEDGE,
    opts: {
      conversationMode: "discussion",
      instructionExcerpt: "PERSONA_EXCERPT — You are Proxy, calm and direct.",
      respondingToAdvisorHandoff: true,
      recentWorkReceiptsMarkdown: "WORK_RECEIPTS_SECTION — Accepted: PHA-1050",
      presentHumanParticipants: [],
    },
  },
  {
    name: "facilitating seated advisors variant",
    fixtureFile: "working-understanding-prompt-facilitating-advisors.golden.txt",
    roomTitle: "Phantom HQ",
    companyStateMarkdown: COMPANY_STATE,
    opts: {
      conversationMode: "discussion",
      facilitatingSeatedAdvisors: true,
      recommendationJustAccepted: true,
    },
  },
  {
    name: "discussion turn with the computed understanding posture (Phase 2)",
    fixtureFile: "working-understanding-prompt-with-posture.golden.txt",
    roomTitle: "Phantom HQ",
    companyStateMarkdown: COMPANY_STATE,
    knowledgeMarkdown: KNOWLEDGE,
    opts: {
      conversationMode: "discussion",
      instructionExcerpt: "PERSONA_EXCERPT — You are Proxy, calm and direct.",
      userModelMarkdown: "USER_MODEL_SECTION — Prefers outcomes over machinery",
      presentHumanParticipants: [{ name: "Ben", userId: "user-1" }],
      understandingPostureMarkdown: [
        "Understanding posture (computed for this turn — authoritative over the generic ask rules above):",
        "- Sufficient context: answer or recommend directly from what you already have.",
        "- Do not ask a clarifying question. At most one short forward question, only if it moves the beat.",
      ].join("\n"),
    },
  },
];

export function buildGoldenPrompt(scenario: GoldenPromptScenario): string {
  return buildFacilitatorSystemPrompt(
    scenario.roomTitle,
    scenario.companyStateMarkdown,
    scenario.knowledgeMarkdown,
    scenario.opts,
  );
}

/** Regeneration entry point — see the header comment for when this is allowed. */
export function writeGoldenFixtures(): void {
  const fixturesDir = path.dirname(fileURLToPath(import.meta.url));
  for (const scenario of GOLDEN_PROMPT_SCENARIOS) {
    writeFileSync(path.join(fixturesDir, scenario.fixtureFile), buildGoldenPrompt(scenario));
  }
}
