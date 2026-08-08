/**
 * Structural guard (S6-style): person context can enter Working Understanding
 * ONLY through the user-model seam. These tests read source files, so they
 * keep failing even if someone wires a parallel person-data path that unit
 * tests would never exercise.
 *
 * Rules:
 * - The bundle and sufficiency modules never import the user-model store or
 *   seam internals (selectRelevantInsights / renderUserModelForPrompt /
 *   userModelItems) — they receive rendered output via the bundle only.
 * - The sufficiency module never reads person markdown; the verdict is blind
 *   to person content by construction, not by convention.
 * - The future assembler (working-understanding.ts, Phase 1) must obtain
 *   person context exclusively from conference-room-user-model-context.js
 *   (the seam loader shared by both facilitator call sites).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const servicesDir = path.resolve(here, "../services");

/**
 * The guards bind code, not prose: doc comments legitimately NAME the
 * forbidden internals while explaining why they are forbidden. Trailing
 * comments are stripped too (none of the guarded files carry "//" inside
 * string literals).
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function readService(name: string): string {
  return stripComments(readFileSync(path.join(servicesDir, name), "utf-8"));
}

const FORBIDDEN_PERSON_INTERNALS = [
  /selectRelevantInsights/,
  /renderUserModelForPrompt/,
  /userModelItems/,
  /user_model_items/,
  /from "\.\/user-model\.js"/,
  /import\("\.\/user-model\.js"\)/,
];

/** Every Working Understanding service file, present and future, is guarded. */
function listWorkingUnderstandingServiceFiles(): string[] {
  return readdirSync(servicesDir).filter(
    (name) =>
      (name.startsWith("working-understanding") || name.startsWith("understanding-")) &&
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts"),
  );
}

describe("working-understanding structural guards", () => {
  it("covers the current module set (drift check for the file glob)", () => {
    expect(listWorkingUnderstandingServiceFiles()).toEqual(
      expect.arrayContaining(["working-understanding-bundle.ts", "understanding-sufficiency.ts"]),
    );
  });

  it("no Working Understanding service file — present or future — touches user-model internals", () => {
    for (const file of listWorkingUnderstandingServiceFiles()) {
      const source = readService(file);
      for (const forbidden of FORBIDDEN_PERSON_INTERNALS) {
        expect(source, `${file} must not match ${forbidden}`).not.toMatch(forbidden);
      }
    }
  });

  it("the verdict is blind to person content — sufficiency never reads person markdown", () => {
    const source = readService("understanding-sufficiency.ts");
    expect(source).not.toMatch(/person\s*\.\s*markdown/);
    expect(source).not.toMatch(/personMarkdown/);
  });

  it("bundle reads person markdown exactly once (the status derivation), never in the receipt", () => {
    const source = readService("working-understanding-bundle.ts");
    const occurrences = source.match(/person\.markdown/g) ?? [];
    expect(occurrences).toHaveLength(1);
    const receiptBody = source.slice(source.indexOf("export function buildUnderstandingReceipt"));
    expect(receiptBody).not.toMatch(/markdown/);
  });

  it("stays a platform capability — no project- or company-specific tokens in implementation logic", () => {
    // Working Understanding must work unchanged for any project or domain.
    // The dogfood project may appear in test fixtures and hosted-proof
    // scenarios, never in service logic; project knowledge belongs in the
    // state and knowledge sources the bundle consumes.
    for (const file of listWorkingUnderstandingServiceFiles()) {
      const source = readService(file);
      expect(source, `${file} must not name a specific project or company`).not.toMatch(/phantom/i);
      expect(source, `${file} must not carry issue identifiers`).not.toMatch(/\bPHA-\d/i);
      expect(source, `${file} must not pin a project id`).not.toMatch(/projectId\s*===?\s*"/);
      expect(source, `${file} must not pin a company id`).not.toMatch(/companyId\s*===?\s*"/);
    }
  });

  it("sufficiency consumes the existing investigation-intent heuristic instead of forking one", () => {
    const source = readService("understanding-sufficiency.ts");
    expect(source).toMatch(/from "\.\/conference-room-investigation-gate\.js"/);
  });

  it("the Phase 1 assembler, once it exists, gets person context only via the seam loader", () => {
    const assemblerPath = path.join(servicesDir, "working-understanding.ts");
    if (!existsSync(assemblerPath)) {
      // Phase 1 has not landed; the rule binds the moment the file appears —
      // and the glob test above already guards any differently-named sibling.
      return;
    }
    const source = stripComments(readFileSync(assemblerPath, "utf-8"));
    expect(source).toMatch(/from "\.\/conference-room-user-model-context\.js"/);
  });

  it("facilitator surfaces reach the context loaders ONLY via the assembler (S6 collapse)", () => {
    // The consumption-coverage invariant, as a standing kill: neither
    // facilitator call site may call a context loader directly again. Import
    // statements carry no "(", so these counts bind call sites, not imports.
    const route = stripComments(
      readFileSync(path.resolve(here, "../routes/conference-rooms.ts"), "utf-8"),
    );
    const handoff = readService("conference-room-facilitator-handoff.ts");
    const directLoaderCalls = [
      /retrieveFacilitatorKnowledge\(/,
      /loadFacilitatorProjectPromptBlocks\(/,
      /resolveFacilitatorMentionedSkillsMarkdown\(/,
      /loadUserModelMarkdownForFacilitatorTurn\(/,
      /deriveFacilitatorRoomKind\(/,
      /composeFacilitatorPersona\(/,
      /preferProjectMatchedKnowledge\(/,
      /formatFacilitatorKnowledgeMarkdown\(/,
      /buildFacilitatorKnowledgeQuery\(/,
      /collectWorkReceiptsFromMessages\(/,
    ];
    for (const call of directLoaderCalls) {
      expect(route, `route must not call ${call} directly`).not.toMatch(call);
      expect(handoff, `handoff must not call ${call} directly`).not.toMatch(call);
    }
    expect(route.match(/assembleWorkingUnderstanding\(/g)).toHaveLength(1);
    expect(handoff.match(/assembleWorkingUnderstanding\(/g)).toHaveLength(1);
    // The live Phase 2 wires, pinned where they are live: the verdict must
    // reach the enqueue, the posture must reach the prompt, and the receipt
    // must be built — deleting any of these lines fails here.
    expect(route).toMatch(/understandingVerdict:\s*understanding\?\.verdict/);
    expect(route).toMatch(/renderUnderstandingPostureMarkdown\(understanding\)/);
    expect(route).toMatch(/buildUnderstandingReceipt\(understandingBundle,\s*understanding\)/);
    // Verdicts apply to founder utterances only — the advisor-reply guard.
    expect(route).toMatch(/respondingToAdvisorHandoff\s*\?\s*undefined\s*:\s*assessUnderstandingSufficiency\(/);
    // The handoff surface computes no verdict at all.
    expect(handoff).not.toMatch(/assessUnderstandingSufficiency\(/);
    expect(handoff).not.toMatch(/understandingVerdict/);
    // The one remaining direct snapshotMarkdown call is the session-open
    // brief endpoint — not a facilitator turn. A second one is drift.
    expect(route.match(/\.snapshotMarkdown\(/g)).toHaveLength(1);
    expect(handoff).not.toMatch(/\.snapshotMarkdown\(/);
  });
});
