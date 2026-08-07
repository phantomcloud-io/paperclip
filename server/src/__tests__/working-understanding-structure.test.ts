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
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const servicesDir = path.resolve(here, "../services");

/**
 * The guards bind code, not prose: doc comments legitimately NAME the
 * forbidden internals while explaining why they are forbidden.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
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
];

describe("working-understanding structural guards", () => {
  it("bundle module never touches user-model internals", () => {
    const source = readService("working-understanding-bundle.ts");
    for (const forbidden of FORBIDDEN_PERSON_INTERNALS) {
      expect(source).not.toMatch(forbidden);
    }
  });

  it("sufficiency module never touches user-model internals", () => {
    const source = readService("understanding-sufficiency.ts");
    for (const forbidden of FORBIDDEN_PERSON_INTERNALS) {
      expect(source).not.toMatch(forbidden);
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

  it("sufficiency consumes the existing investigation-intent heuristic instead of forking one", () => {
    const source = readService("understanding-sufficiency.ts");
    expect(source).toMatch(/from "\.\/conference-room-investigation-gate\.js"/);
  });

  it("the Phase 1 assembler, once it exists, gets person context only via the seam loader", () => {
    const assemblerPath = path.join(servicesDir, "working-understanding.ts");
    if (!existsSync(assemblerPath)) {
      // Phase 1 has not landed; the rule binds the moment the file appears.
      return;
    }
    const source = stripComments(readFileSync(assemblerPath, "utf-8"));
    for (const forbidden of FORBIDDEN_PERSON_INTERNALS) {
      expect(source).not.toMatch(forbidden);
    }
    expect(source).toMatch(/from "\.\/conference-room-user-model-context\.js"/);
  });
});
