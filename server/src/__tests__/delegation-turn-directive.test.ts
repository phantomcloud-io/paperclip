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
    ["Thanks. Also, have the design team refresh the onboarding icons.", "the design team"],
    ["ask the frontend engineer to fix the broken nav", "the frontend engineer"],
    ["tell the copywriter to soften the launch email", "the copywriter"],
    ["Ask Emily to draft the investor update", "Emily"],
    ["have Sarah to review the contract before Friday", "Sarah"],
    ["Have Michael investigate the flaky checkout flow", "Michael"],
    ["please have Jordan summarize the customer calls", "Jordan"],
    ["can you have Michael look at the churn numbers?", "Michael"],
    ["Have Sarah bring the numbers to Thursday's board meeting", "Sarah"],
    ["Have Michael ping the vendor about the renewal", "Michael"],
    ["Have Priya embed the tracking snippet on the pricing page", "Priya"],
    ["find someone to own onboarding", "someone"],
    ["ask someone from support to triage the backlog", "someone from support"],
    ["can you get someone on this today?", "someone"],
    ["assign this to the research group", "the research group"],
    ["hand it off to operations", "operations"],
    ["delegate the vendor review to procurement", "procurement"],
    ["Let's assign this to the research group", "the research group"],
    ["could we delegate the vendor review to procurement?", "procurement"],
    ["can the platform team fix the login bug?", "the platform team"],
    ["should the team own this going forward?", "the team"],
    ["can QA investigate why uploads stall?", "QA"],
    ["could marketing handle the launch post?", "marketing"],
    ["would legal take a look at the new terms?", "legal"],
    ["Would the design team review the new flow?", "the design team"],
    ["Let the team decide on the stack", "the team"],
    ["Context line one\nHave the team investigate the drop in signups", "the team"],
    ["- have the design team fix the icons", "the design team"],
    ["I want you to ask the team to pause deploys", "the team"],
    ["Will you have Michael investigate the outage, please?", "Michael"],
  ])("detects %j", (utterance, actorPhrase) => {
    expect(detectDelegationIntent(utterance)).toEqual({ actorPhrase });
  });

  it("captures the actor words EXACTLY, never trailing schedule or filler words", () => {
    expect(detectDelegationIntent("hand it off to operations by Friday")).toEqual({
      actorPhrase: "operations",
    });
    expect(
      detectDelegationIntent("delegate the vendor review to procurement before the audit"),
    ).toEqual({ actorPhrase: "procurement" });
    expect(detectDelegationIntent("assign this to the research group today please")).toEqual({
      actorPhrase: "the research group",
    });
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
    "You have Sarah on the team, right?",
    "You have Emily to thank for the smooth launch",
    "I have Emily to thank for that intro",
    "We tried to get Sarah to agree last week and failed",
    "Let's get the team together on Friday to talk roadmap",
    "Let's get the team some help before the launch",
    "Have the team lunch catered on Friday",
    // Causation about THINGS, not actors.
    "can you get the tests to pass?",
    "I can't get the build to work",
    // Questions ABOUT the team are not requests OF the team.
    "Will the team be at the offsite next week?",
    "Should the team be worried about the runway?",
    "How could the team have missed this bug?",
    "Can the team see the analytics dashboard, or is it admin-only?",
    "Will the team dinner be expensed?",
    "Would the team offsite work better in March?",
    "should the team offsite be in Denver?",
    // Questions about things that share modal shape with delegation.
    "would the fix work here?",
    "will the deploy fix it?",
    "Could the migration take over a week?",
    "Would the rollout take over the weekend?",
    "Could the new pricing take care of the churn problem?",
    // Embedded, hypothetical, and reported speech never fires: only
    // request-position delegation counts.
    "Every time we ask the team to rush, quality drops",
    "What happens if we ask the team to pause the launch?",
    "I don't want to ask the team to work the weekend",
    "We shouldn't ask the team to take this on right now",
    "Sarah suggested we ask the design team to simplify the flow",
    "Did you ask the team to update the roadmap?",
    "Their CTO said, and I quote, ask the team to slow down",
    "A client asked: can the team handle enterprise SSO?",
    "can you help me ask the team for feedback next week",
    "I asked the team yesterday and they said it's fine",
    "The client asked the team to postpone the demo",
    // Relaying information is not delegating work.
    "Let the team know I said thanks",
    "Let the design team know we're pushing the date",
    // Back-off/permission statements are the opposite of a task card.
    "Take it slow and let the team breathe",
    "Let the team rest this weekend",
    "Let the team celebrate the launch first",
    "Let the team catch their breath",
    // The team as BENEFICIARY of have/get, never the delegate.
    "Get the team some help with QA",
    "Please get the team new laptops",
    "Have the team ready for Friday's demo",
    "have the team in mind when planning",
    "Then get the team's take on pricing",
    // Perception "tell" and prediction "will" are not requests.
    "Can you tell the team morale is low from the survey?",
    "Can you tell the team is burned out?",
    "Will the team fix this before launch?",
    // Non-actor noun phrases in delegation-shaped slots.
    "tell the truth to the board",
    // Negated delegation verbs.
    "don't ask the team about this yet",
    "we couldn't find someone to own onboarding",
    "We can't just hand this to the intern",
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

  it("the delegation directive wraps the user-model append (offer settlement may stack after it)", () => {
    expect(routeSource).toMatch(
      /appendDelegationTurnDirective\(\s*messagesWithUserModel,\s*delegationIntent\?\.actorPhrase,?\s*\)/,
    );
  });

  it("observability reports both directives independently, roles only", () => {
    expect(routeSource).toContain(
      "userModelDirectivePresent: messagesWithUserModel !== llmMessages",
    );
    expect(routeSource).toContain(
      "delegationDirectivePresent: messagesWithDelegation !== messagesWithUserModel",
    );
  });
});
