/**
 * Accept-path integrity sweep (Judgment/Execution lane, Step 1) — pins the
 * honesty fixes: verbal-accept failures reach the prompt, the staff-team
 * receipt promises only what code does, and the failure states never leak
 * into turns that didn't earn them.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildFacilitatorSystemPrompt } from "../services/conference-room-facilitator-stream.js";
import {
  formatTeamStaffingReceiptBody,
  type StaffedTeamMember,
} from "../services/team-staffing-from-recommendation.js";

describe("verbal-accept failure honesty in the prompt", () => {
  it("renders the failure directive only when the flag is set", () => {
    const failed = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {
      verbalAcceptFailed: true,
    });
    expect(failed).toContain("filing it FAILED on the platform side");
    expect(failed).toContain("Do NOT claim the work started.");
    expect(failed).toContain("try Accept again");
  });

  it("an absent flag leaves the prompt byte-identical to no flag at all", () => {
    const withoutKey = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {});
    const withUndefined = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {
      verbalAcceptFailed: undefined,
    });
    expect(withUndefined).toBe(withoutKey);
    expect(withoutKey).not.toContain("filing it FAILED");
  });

  it("failure and success directives are mutually exclusive states, never both rendered from one truthful turn", () => {
    // The route sets recommendationJustAccepted OR verbalAcceptFailed, never
    // both; if both ever render, the prompt is lying in one direction.
    const failed = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {
      verbalAcceptFailed: true,
    });
    expect(failed).not.toContain("it was accepted and filed this turn");
    const accepted = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {
      recommendationJustAccepted: true,
    });
    expect(accepted).not.toContain("filing it FAILED");
  });
});

describe("staff-team receipt honesty", () => {
  const member = (name: string, created: boolean): StaffedTeamMember => ({
    id: `agent-${name}`,
    name,
    role: "engineer",
    title: name,
    created,
  });

  it("never promises follow-through no code performs", () => {
    const body = formatTeamStaffingReceiptBody({
      title: "Launch pod",
      members: [member("Repo Engineer", true), member("Product Partner", false)],
    });
    expect(body).not.toContain("I'll put them to work");
    expect(body).toContain("ready for assignments");
    expect(body).toContain("They report to me");
  });

  it("keeps the roster detail for every created/reused mix", () => {
    const allNew = formatTeamStaffingReceiptBody({
      title: "Pod",
      members: [member("A", true), member("B", true)],
    });
    expect(allNew).toContain("Onboarded");
    const allReused = formatTeamStaffingReceiptBody({
      title: "Pod",
      members: [member("A", false)],
    });
    expect(allReused).toContain("already filled");
    for (const body of [allNew, allReused]) {
      expect(body).not.toContain("I'll put them to work");
    }
  });
});

describe("structural pins — the honesty wiring cannot be deleted quietly", () => {
  const here = new URL(".", import.meta.url).pathname;
  const routeSource = readFileSync(`${here}../routes/conference-rooms.ts`, "utf-8");
  const serviceSource = readFileSync(`${here}../services/conference-rooms.ts`, "utf-8");

  it("verbalAcceptFailed is assigned exactly once, inside the accept catch", () => {
    const assignments = routeSource.match(/verbalAcceptFailed = true/g) ?? [];
    expect(assignments).toHaveLength(1);
    // Success and failure flags come from the same try/catch — success in the
    // try, failure in the catch — so both can never be true for one turn.
    expect(routeSource).toMatch(
      /acceptRoomRecommendation\(roomId, pendingRec\.messageId[\s\S]{0,120}recommendationJustAccepted = true;[\s\S]{0,600}catch[\s\S]{0,400}verbalAcceptFailed = true;/,
    );
  });

  it("the failure flag reaches assistant-message metadata", () => {
    expect(routeSource).toMatch(/verbalAcceptFailed \? \{ verbalAcceptFailed: true \}/);
  });

  it("the failure note replies to the assistant message, never the trigger", () => {
    const noteBlock = routeSource.slice(routeSource.indexOf("didn't go through on my side"));
    expect(noteBlock).toMatch(/inReplyToRoomMessageId: assistantMessageId/);
  });

  it("explicit null disables the wakeup default; undefined wires the real one", () => {
    expect(serviceSource).toMatch(
      /if \(deps\.enqueueWakeup !== undefined\) return deps\.enqueueWakeup;/,
    );
    expect(serviceSource).toMatch(/await import\("\.\/heartbeat\.js"\)/);
  });

  it("the multi-repo dispatch stall is surfaced on the accept receipt", () => {
    expect(serviceSource).toContain(
      "needs a repository choice before an agent can run it",
    );
    expect(serviceSource).toMatch(/repository_scope_required/);
    expect(serviceSource).toMatch(/repoScopeNote\s*\?\s*`\$\{formatWorkReceiptRoomBody\(receipt\)\}/);
  });
});

describe("delegation outranks self-investigation (the 2026-08-08 natural-path routing failure)", () => {
  const testDir = new URL(".", import.meta.url).pathname;
  const streamSource = readFileSync(
    `${testDir}../services/conference-room-facilitator-stream.ts`,
    "utf-8",
  );

  it("the operating principles carry the semantic delegation rule, not a single literal phrase", () => {
    expect(streamSource).toContain("Delegation outranks self-investigation");
    // Semantic breadth: team, role, and named-actor forms all present, so the
    // rule cannot quietly narrow back to one sentence shape.
    expect(streamSource).toContain("have the team look into");
    expect(streamSource).toContain("ask the frontend engineer to");
    expect(streamSource).toContain("can QA investigate");
    expect(streamSource).toContain("even when the verb sounds like discovery");
  });

  it("the rule commands a task card and produce_work classification, forbidding replacement retrieval", () => {
    const rule = streamSource.slice(streamSource.indexOf("Delegation outranks self-investigation"));
    expect(rule.slice(0, 900)).toContain("ONE task recommendation");
    expect(rule.slice(0, 900)).toContain("produce_work");
    expect(rule.slice(0, 900)).toContain("do NOT open your own investigation");
  });
});
