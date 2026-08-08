/**
 * Deterministic delegation detection + post-history turn-directive
 * (Judgment/Execution lane, founder GO 2026-08-08).
 *
 * The 2026-08-08 natural-path replay proved a mid-prompt delegation rule does
 * not land on the production model: the founder's delegation was routed to
 * self-investigation with no recommendation card. The fix is deterministic
 * detection of "founder delegated work to another actor" plus a directive on
 * the proven post-history seam. These tests are the semantic boundary pins:
 * every guard that separates delegation from possession, causation, and
 * questions about things is killed here if it regresses.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appendDelegationTurnDirective,
  appendUserModelTurnDirective,
  buildDelegationTurnDirective,
  DELEGATION_TURN_DIRECTIVE_PREFIX,
  USER_MODEL_TURN_DIRECTIVE_PREFIX,
} from "../services/conference-room-facilitator-stream.js";
import { detectDelegationIntent } from "../services/understanding-sufficiency.js";

const ACCEPTANCE_SENTENCE =
  "Have the engineering team look into why the organization view in the " +
  "Proxy mobile app doesn't refresh after new agents are created.";

describe("detectDelegationIntent: delegation to another actor is detected", () => {
  it("detects the unchanged Step 2 acceptance sentence, actor phrase intact", () => {
    expect(detectDelegationIntent(ACCEPTANCE_SENTENCE)).toEqual({
      actorPhrase: "the engineering team",
    });
  });

  it.each([
    ["ask the design team to refresh the onboarding icons", "the design team"],
    ["let the growth team own the retention push", "the growth team"],
    ["can you get the platform team on this?", "the platform team"],
    ["ask the frontend engineer to fix the broken nav", "the frontend engineer"],
    ["tell the copywriter to soften the launch email", "the copywriter"],
    ["Ask Emily to draft the investor update", "Emily"],
    ["have Sarah to review the contract before Friday", "Sarah"],
    ["Have Michael investigate the flaky checkout flow", "Michael"],
    ["please have Jordan summarize the customer calls", "Jordan"],
    ["find someone to own onboarding", "someone"],
    ["ask someone from support to triage the backlog", "someone from support"],
    ["can you get someone on this today?", "someone"],
    ["assign this to the research group", "the research group"],
    ["hand it off to operations", "operations"],
    ["delegate the vendor review to procurement", "procurement"],
    ["can the platform team fix the login bug?", "the platform team"],
    ["should the team own this going forward?", "the team"],
    ["can QA investigate why uploads stall?", "QA"],
    ["could marketing handle the launch post?", "marketing"],
    ["would legal take a look at the new terms?", "legal"],
  ])("detects %j", (utterance, actorPhrase) => {
    expect(detectDelegationIntent(utterance)).toEqual({ actorPhrase });
  });

  it("is not anchored to discovery verbs, software vocabulary, or one team name", () => {
    // Same delegation shape across unrelated domains; the detector is a
    // platform capability, not a Phantom or engineering feature.
    for (const utterance of [
      "Have the catering team look into why the Tuesday orders keep arriving late.",
      "Have the accounting team look into the duplicate March invoices.",
      "ask the events crew to plan the offsite",
    ]) {
      expect(detectDelegationIntent(utterance)).not.toBeNull();
    }
  });
});

describe("detectDelegationIntent: semantic boundaries (mutation pins)", () => {
  it.each([
    // Self-reference is never delegation; the facilitator IS the addressee.
    "can you look into why the organization view doesn't refresh?",
    "can you check the deploy logs?",
    "could you investigate the crash from this morning?",
    "can Proxy handle this for me?",
    "would you take a look at this?",
    // Speaker-side actors are not delegates.
    "assign it to me for now",
    "hand this off to us",
    "could we investigate that next week?",
    // Possession/existence readings of "have/get", not delegation.
    "do we have the team for this?",
    "do we have the engineering team staffed?",
    "do we have someone for design?",
    "I have Metro running on my machine",
    "I have Xcode installed already",
    "you have Metro running, right?",
    "I have the deck to review tonight",
    // Causation about THINGS, not actors.
    "can you get the tests to pass?",
    "I can't get the build to work",
    // Questions about things that share modal shape with delegation.
    "would the fix work here?",
    "will the deploy fix it?",
    // Negated delegation verbs.
    "don't ask the team about this yet",
    "we couldn't find someone to own onboarding",
    // No actor at all.
    "have the report ready by Friday",
    "I need help building the onboarding flow",
    "Where are we with Phantom Agent?",
  ])("rejects %j", (utterance) => {
    expect(detectDelegationIntent(utterance)).toBeNull();
  });

  it("returns null for empty, whitespace, and wall-of-text inputs", () => {
    expect(detectDelegationIntent("")).toBeNull();
    expect(detectDelegationIntent("   \n ")).toBeNull();
    const wall = `${"context ".repeat(80)}${ACCEPTANCE_SENTENCE}`;
    expect(wall.length).toBeGreaterThan(600);
    expect(detectDelegationIntent(wall)).toBeNull();
  });

  it("base-form verbs ending in -eed survive the participle guard", () => {
    expect(detectDelegationIntent("Have Michael proceed with the rollout")).toEqual({
      actorPhrase: "Michael",
    });
  });

  it("decides only THAT delegation occurred: the result carries the founder's actor words and nothing else", () => {
    const intent = detectDelegationIntent(ACCEPTANCE_SENTENCE);
    expect(Object.keys(intent!)).toEqual(["actorPhrase"]);
  });
});

describe("buildDelegationTurnDirective: seam contract", () => {
  it("returns null when no actor phrase exists (absent, empty, whitespace)", () => {
    expect(buildDelegationTurnDirective(null)).toBeNull();
    expect(buildDelegationTurnDirective(undefined)).toBeNull();
    expect(buildDelegationTurnDirective("")).toBeNull();
    expect(buildDelegationTurnDirective("   ")).toBeNull();
  });

  it("emits role system, never user, with the framing prefix and the actor quoted", () => {
    const directive = buildDelegationTurnDirective("the engineering team")!;
    expect(directive.role).toBe("system");
    expect(directive.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(directive.content).toContain('"the engineering team"');
  });

  it("is constrained to the missing transition: no self-investigation, one card, produce_work, no execution claims before Accept", () => {
    const content = buildDelegationTurnDirective("the engineering team")!.content;
    expect(content).toContain("Do NOT investigate this yourself");
    expect(content).toContain("ONE task recommendation");
    expect(content).toContain("produce_work");
    expect(content).toContain("ready for their Accept");
    expect(content).toContain(
      "Do not claim anyone is assigned or working until the card is accepted",
    );
    // The directive delegates selection to judgment; it never picks the agent.
    expect(content).toContain("Using your judgment and the roster");
  });

  it("contains no em dashes, by policy", () => {
    expect(buildDelegationTurnDirective("the engineering team")!.content).not.toMatch(/—/);
    expect(DELEGATION_TURN_DIRECTIVE_PREFIX).not.toMatch(/—/);
  });
});

describe("appendDelegationTurnDirective: append contract", () => {
  const history = [
    { role: "user" as const, content: "[Ben]: hello" },
    { role: "assistant" as const, content: "hi" },
  ];

  it("returns the SAME array when there is nothing to append", () => {
    expect(appendDelegationTurnDirective(history, undefined)).toBe(history);
    expect(appendDelegationTurnDirective(history, "")).toBe(history);
  });

  it("appends without mutating the input", () => {
    const before = [...history];
    const out = appendDelegationTurnDirective(history, "the engineering team");
    expect(history).toEqual(before);
    expect(out).toHaveLength(history.length + 1);
    expect(out[out.length - 1]!.role).toBe("system");
  });

  it("stacks AFTER the user-model directive so the turn requirement is last", () => {
    const withUserModel = appendUserModelTurnDirective(history, "- insight");
    const out = appendDelegationTurnDirective(withUserModel, "the engineering team");
    expect(out).toHaveLength(history.length + 2);
    expect(out[out.length - 2]!.content.startsWith(USER_MODEL_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(out[out.length - 1]!.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX)).toBe(true);
  });
});

describe("structural pins: the route wiring cannot be deleted quietly", () => {
  const here = new URL(".", import.meta.url).pathname;
  const routeSource = readFileSync(`${here}../routes/conference-rooms.ts`, "utf-8");

  it("the facilitator route detects delegation from the founder's raw message body", () => {
    expect(routeSource).toContain("detectDelegationIntent(messageBody)");
  });

  it("advisor-handoff turns never compute delegation (agent-authored text)", () => {
    expect(routeSource).toMatch(
      /respondingToAdvisorHandoff\s*\?\s*null\s*:\s*detectDelegationIntent\(messageBody\)/,
    );
  });

  it("the delegation directive wraps the user-model append, so it lands LAST", () => {
    expect(routeSource).toMatch(
      /appendDelegationTurnDirective\(\s*messagesWithUserModel,\s*delegationIntent\?\.actorPhrase,?\s*\)/,
    );
  });

  it("observability reports both directives independently, roles only", () => {
    expect(routeSource).toContain(
      "userModelDirectivePresent: messagesWithUserModel !== llmMessages",
    );
    expect(routeSource).toContain(
      "delegationDirectivePresent: facilitatorMessages !== messagesWithUserModel",
    );
  });
});
