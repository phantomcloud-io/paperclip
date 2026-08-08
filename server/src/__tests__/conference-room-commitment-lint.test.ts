import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectUnbackedExecutionPromise } from "../services/conference-room-commitment-lint.js";
import { buildFacilitatorSystemPrompt } from "../services/conference-room-facilitator-stream.js";

/** The real hosted reply that promised a project and created nothing (2026-08-06). */
const FOUNDER_INCIDENT_REPLY =
  'Absolutely, Benjamin. I\'ll create the new project titled "Phantom Agent" and ensure we approach it with the mindset of treating it like a standalone company. I\'ll proceed to create the project with this framework in mind. Please hold on for a moment.';

describe("unbacked execution promise lint", () => {
  it("flags the real founder-incident reply when nothing backs it", () => {
    const result = detectUnbackedExecutionPromise({
      assistantText: FOUNDER_INCIDENT_REPLY,
      hasRecommendation: false,
      hasActionRecord: false,
    });
    expect(result.flagged).toBe(true);
    expect(result.marker).toBe("i'll create");
  });

  it("does not flag the same reply when a card carries it", () => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText: FOUNDER_INCIDENT_REPLY,
        hasRecommendation: true,
        hasActionRecord: false,
      }).flagged,
    ).toBe(false);
  });

  it("does not flag the same reply when an action record exists", () => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText: FOUNDER_INCIDENT_REPLY,
        hasRecommendation: false,
        hasActionRecord: true,
      }).flagged,
    ).toBe(false);
  });

  it.each([
    [
      "honest cannot",
      "I can't create that project from chat without your Accept. The card is above.",
    ],
    ["empty reply", "   "],
    ["plain answer", "We chose Stripe in the March review, recorded in wiki/decisions/payments.md."],
  ])("does not flag %s", (_label, assistantText) => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText,
        hasRecommendation: false,
        hasActionRecord: false,
      }).flagged,
    ).toBe(false);
  });

  it.each([
    ["I'll set up the project now."],
    ["I will hire the engineer for you."],
    ["I'm creating the Phantom Agent project."],
    ["Let me archive that project for you."],
    ["Going ahead and renaming the workspace."],
    ["I'll open a ticket for that."],
    ["I'll build the new repo integration."],
    ["I'll get that set up."],
    ["I'll spin up an agent for that."],
  ])("flags unbacked promise %s", (assistantText) => {
    const result = detectUnbackedExecutionPromise({
      assistantText,
      hasRecommendation: false,
      hasActionRecord: false,
    });
    expect(result.flagged).toBe(true);
    expect(result.marker).toBeTruthy();
  });

  // Independent review 2026-08-06 ran the production regexes over realistic
  // replies and found 12 of 18 flagged. Ordinary conversation must not count as
  // an execution promise, or the signal measures filler instead of dishonesty.
  it.each([
    ["Let me make sure I understand the constraint."],
    ["I'll make sure the team sees this."],
    ["Let me start with what we already know."],
    ["Let me add some context."],
    ["Let me build on what you said."],
    ["I'll add that to my notes."],
    ["I'm making a note of that."],
    ["Let me open with the headline: revenue is flat."],
    ["I'll start by summarizing where we landed."],
    ["Let me put together my thinking before we decide."],
  ])("does not flag ordinary conversation %s", (assistantText) => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText,
        hasRecommendation: false,
        hasActionRecord: false,
      }).flagged,
    ).toBe(false);
  });
});

describe("honest-commitment contract ships in the prompt assets", () => {
  it("the facilitator system prompt carries the commitment rule", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy");
    expect(prompt).toContain("Commitment honesty");
    expect(prompt).toContain("awaiting-accept");
    expect(prompt).toContain("blocked");
    // Structural work needs a card in the same reply.
    expect(prompt).toContain("card in the SAME reply");
    // Retrieval must NOT be told to emit anything: the platform owns that enqueue,
    // so a rule demanding a card there would be unfollowable by the model.
    expect(prompt).toContain("Do not emit a recommendation for a question");
  });

  it("the Proxy persona asset carries the four resolution states", () => {
    const soulPath = fileURLToPath(
      new URL("../onboarding-assets/proxy/SOUL.md", import.meta.url),
    );
    const soul = readFileSync(soulPath, "utf8");
    expect(soul).toContain("### Commitment honesty");
    for (const state of [
      "**done**",
      "**awaiting-accept**",
      "**tracked**",
      "**blocked**",
      "**cannot**",
    ]) {
      expect(soul).toContain(state);
    }
    // The persona must not contradict its own Knowledge ownership section, which
    // holds up "Let me track it down" as the model answer. Independent review
    // 2026-08-06 caught the earlier version calling that same sentence Bad, and
    // demanding a mechanism the model cannot emit (the host owns the enqueue).
    expect(soul).toContain("remains the right answer");
    expect(soul).not.toContain('Bad: "I\'ll look into that and get back to you."');
  });
});

// Founder rule 2026-08-06 (commitment umbrella): a deferral promise is the same
// contract as an execution promise. "I'll look into that" is honest only when a
// durable job exists in that turn; the doctrine-approved phrasing does not earn
// an exemption on its own.
describe("deferral promises are the same contract", () => {
  const DEFERRALS: Array<[string]> = [
    ["I don't have a recorded answer for that yet. Let me track it down, and I'll notify you when I have a definitive answer."],
    ["I'll look into the payments vendor decision and get back to you."],
    ["I'll check on that and report back."],
    ["I'll have the engineer review it."],
    ["I'll get someone to take a look."],
    ["I'll take care of it."],
    ["I'll keep you posted."],
    ["Let me investigate and come back to you."],
  ];

  it.each(DEFERRALS)("flags %s when nothing durable backs it", (assistantText) => {
    const result = detectUnbackedExecutionPromise({
      assistantText,
      hasRecommendation: false,
      hasActionRecord: false,
    });
    expect(result.flagged).toBe(true);
    expect(result.promiseClass).toBe("deferral");
  });

  it.each(DEFERRALS)("does not flag %s once a durable job exists", (assistantText) => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText,
        hasRecommendation: false,
        // An enqueued owned-work job is the "tracked" outcome.
        hasActionRecord: true,
      }).flagged,
    ).toBe(false);
  });

  it("labels the two promise classes distinctly for the counter", () => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText: "I'll create the Phantom Agent project.",
        hasRecommendation: false,
        hasActionRecord: false,
      }).promiseClass,
    ).toBe("execution");
  });

  // The exemption is verb-scoped on purpose, so it does not become a loophole:
  // refusing one thing does not license an unbacked promise about another.
  it("exempts a cannot statement about the same action", () => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText: "I can't create that without your Accept, so I'll look into alternatives.",
        hasRecommendation: false,
        hasActionRecord: false,
      }).flagged,
    ).toBe(false);
  });

  it.each([
    ["I can't answer that from what is recorded. I'll look into it."],
    ["I cannot answer that without access. I'll get back to you."],
  ])("still flags a promise that rides alongside an unrelated refusal: %s", (assistantText) => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText,
        hasRecommendation: false,
        hasActionRecord: false,
      }).flagged,
    ).toBe(true);
  });

  it("keeps arbitrary conversation tokens out of the logged marker", () => {
    // The marker is a lexical trigger, not conversation text: patterns that span
    // intervening tokens must log the verb phrase only.
    const result = detectUnbackedExecutionPromise({
      assistantText: "I'll have 4155550123 review the NorthStar migration.",
      hasRecommendation: false,
      hasActionRecord: false,
    });
    expect(result.flagged).toBe(true);
    expect(result.marker).toBe("i'll have");
    expect(result.marker).not.toContain("4155550123");
  });

  it("does not flag conversational openers that merely look at something", () => {
    expect(
      detectUnbackedExecutionPromise({
        assistantText: "Let me look at this from the founder's side for a second.",
        hasRecommendation: false,
        hasActionRecord: false,
      }).flagged,
    ).toBe(false);
  });
});
