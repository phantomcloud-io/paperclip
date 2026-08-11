/**
 * Unit tests for the receipts-or-silence gate's single source of truth
 * (services/operational-claims.ts): the semantic claim classifier and the
 * per-class licensing map shared by the runtime reply boundary and the
 * scenario-contract harness.
 *
 * The production fixture (2026-08-11 ~15:24Z) anchors everything here: the
 * fragment "on van 241." drew "Shirley Nguyen is currently assigned to rerun
 * the task VAN-241. I'll update you once there are findings from her
 * investigation." with empty metadata. Both clauses must classify; nothing
 * ambient may license them; and the gate's own replacement lines must never
 * classify as claims (or the gate would fight itself).
 */
import { describe, expect, it } from "vitest";
import {
  collectOperationalClaimEvidence,
  detectOperationalClaims,
  findUnlicensedOperationalClaims,
  type OperationalClaimEvidence,
} from "../services/operational-claims.js";
import {
  INVESTIGATION_ANSWER_MISS_BODY,
  INVESTIGATION_ENQUEUE_GAP_STRING,
  INVESTIGATION_ENQUEUE_SYNC_STRING,
} from "../services/owned-work-investigation.js";

const FABRICATION =
  "Shirley Nguyen is currently assigned to rerun the task VAN-241. " +
  "I'll update you once there are findings from her investigation.";

const NO_EVIDENCE: OperationalClaimEvidence = {};

describe("detectOperationalClaims — the incident and its paraphrases", () => {
  it("classifies both clauses of the verbatim production fabrication", () => {
    expect(detectOperationalClaims(FABRICATION)).toEqual(
      expect.arrayContaining(["in_flight_work", "notification_promise"]),
    );
    expect(
      detectOperationalClaims("Shirley Nguyen is currently assigned to rerun the task VAN-241"),
    ).toContain("in_flight_work");
    expect(
      detectOperationalClaims("I'll update you once there are findings from her investigation."),
    ).toContain("in_flight_work");
  });

  it("catches wording variation: paraphrased in-flight narration", () => {
    for (const paraphrase of [
      "She's on it.",
      "They're on it as we speak.",
      "The team is handling it right now.",
      "It's being worked on.",
      "That one is being investigated at the moment.",
      "Shirley will rerun the task shortly.",
      "She is going to look into the refresh issue.",
      "Michael is currently investigating the login problem.",
      "The workers are still running the migration.",
    ]) {
      expect(detectOperationalClaims(paraphrase), paraphrase).toContain("in_flight_work");
    }
  });

  it("catches wording variation: notification promises (the lint's verbs, fail-closed)", () => {
    for (const promise of [
      "I'll update you once there are findings.",
      "I will let you know when it lands.",
      "We'll keep you posted.",
      "I'll circle back after lunch.",
      "Let me follow up with you tomorrow.",
      "I'm going to report back once she finishes.",
      "I'll come back to you with the results.",
      "I'll notify you when the run completes.",
    ]) {
      expect(detectOperationalClaims(promise), promise).toContain("notification_promise");
    }
  });

  it("catches wording variation: first-person execution promises (incl. bare 'rerun')", () => {
    for (const promise of [
      "I'll rerun it now.",
      "Let me kick that off.",
      "I will re-dispatch the job.",
      "I'm going to take care of it.",
      "We'll handle that.",
      "I'll have Shirley take a look.",
      "I'll ask Michael to investigate.",
      "I'll get someone on the team to rerun it.",
    ]) {
      expect(detectOperationalClaims(promise), promise).toContain("execution_promise");
    }
  });

  it("questions are never claims — including the gate's own clarify line", () => {
    for (const question of [
      "I only caught part of that. Did you want me to rerun VAN-241?",
      "Is anyone assigned to VAN-241?",
      "Is she still working on the refresh issue?",
      "Should I have Shirley take a look?",
      "Who should own this?",
    ]) {
      expect(detectOperationalClaims(question), question).toEqual([]);
    }
  });

  it("the gate's replacement lines and the owned-work honest strings pass clean", () => {
    for (const line of [
      "I didn't catch enough to act on that. Could you say it again?",
      INVESTIGATION_ENQUEUE_GAP_STRING,
      INVESTIGATION_ENQUEUE_SYNC_STRING,
      INVESTIGATION_ANSWER_MISS_BODY,
    ]) {
      expect(detectOperationalClaims(line), line).toEqual([]);
    }
  });

  it("ordinary advisory prose, greetings, and self-deferrals assert nothing", () => {
    for (const prose of [
      "Good morning! What would you like to focus on today?",
      "I don't have a definitive answer yet. I'll look into it and get back to you once I do.",
      "A phased rollout would reduce risk; we could start with the beta cohort.",
      "That tracks with what we saw last sprint. Worth raising at the standup.",
      "Bring me the numbers and we can decide together.",
    ]) {
      expect(detectOperationalClaims(prose), prose).toEqual([]);
    }
  });
});

describe("findUnlicensedOperationalClaims — per-class licensing", () => {
  it("blocks the fabrication with no evidence, and with ambient-only metadata", () => {
    expect(
      findUnlicensedOperationalClaims({ spokenText: FABRICATION, evidence: NO_EVIDENCE }),
    ).toEqual(expect.arrayContaining(["in_flight_work", "notification_promise"]));
    // The incident's ACTUAL metadata shape licenses nothing.
    const ambient = collectOperationalClaimEvidence({
      knowledgeReceipt: { disposition: "passthrough", topScore: 0.8 },
      understandingReceipt: { verdict: "proceed" },
      briefingPromptInjected: true,
      voiceDisposition: "idle",
    });
    expect(
      findUnlicensedOperationalClaims({ spokenText: FABRICATION, evidence: ambient }),
    ).toEqual(expect.arrayContaining(["in_flight_work", "notification_promise"]));
  });

  it("an active resume receipt licenses resume/in-flight/notification prose", () => {
    const evidence = collectOperationalClaimEvidence({
      resumeReceipt: { issueId: "x", outcome: "resumed", command: "explicit_id" },
    });
    expect(
      findUnlicensedOperationalClaims({
        spokenText:
          "Rerunning the investigation: ShirleyNguyen is picking it back up now. " +
          "I'll update you when there's a result.",
        evidence,
      }),
    ).toEqual([]);
  });

  it("a clarify resume receipt licenses nothing (a question is pending, not work)", () => {
    const evidence = collectOperationalClaimEvidence({
      resumeReceipt: { issueId: "x", outcome: "clarify", command: "explicit_id" },
    });
    expect(
      findUnlicensedOperationalClaims({ spokenText: FABRICATION, evidence }),
    ).toEqual(expect.arrayContaining(["in_flight_work", "notification_promise"]));
  });

  it("a governed delegation licenses dispatch narration; a card licenses offer promises only", () => {
    const delegated = collectOperationalClaimEvidence({
      delegationReceipt: { actorPhrase: "the engineering team", outcome: "materialized" },
    });
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "I'll have Shirley pick this up. She's on it once you accept.",
        evidence: delegated,
      }),
    ).toEqual([]);
    const cardOnly: OperationalClaimEvidence = { recommendationAttached: true };
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "I'll create the task — accept the card to proceed.",
        evidence: cardOnly,
      }),
    ).toEqual([]);
    // A card never licenses completion or in-flight state facts.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "It's already done — she is currently investigating the follow-up.",
        evidence: cardOnly,
      }),
    ).toEqual(expect.arrayContaining(["completion", "in_flight_work"]));
  });

  it("briefing/status answers license descriptive state; junk receipts license nothing", () => {
    const briefed = collectOperationalClaimEvidence({
      briefingAnswerReceipt: { issueId: "x", outcome: "answered" },
    });
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "The run finished — it's done, and Shirley is working on the follow-up review.",
        evidence: briefed,
      }),
    ).toEqual([]);
    const junk = collectOperationalClaimEvidence({
      resumeReceipt: {},
      briefingAnswerReceipt: {},
      briefingPromptInjected: true,
    });
    expect(
      findUnlicensedOperationalClaims({ spokenText: "It's done.", evidence: junk }),
    ).toEqual(["completion"]);
  });

  it("counts: canonical approvals projection licenses ONLY the matching number", () => {
    const projected: OperationalClaimEvidence = { approvalsPendingCount: 3 };
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have 3 approvals waiting.",
        evidence: projected,
      }),
    ).toEqual([]);
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have three approvals waiting.",
        evidence: projected,
      }),
    ).toEqual([]);
    // Wrong number: a fabrication WITH a projection nearby still gates.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have two approvals waiting.",
        evidence: projected,
      }),
    ).toEqual(["count"]);
    // Vague quantities are unverifiable against the projection.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have several approvals waiting.",
        evidence: projected,
      }),
    ).toEqual(["count"]);
    // Non-approval nouns are not the projection's to license.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "There are 3 tasks in review.",
        evidence: projected,
      }),
    ).toEqual(["count"]);
    // A briefing answer licenses its own counts, approvals or otherwise.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "There are 3 tasks in review.",
        evidence: collectOperationalClaimEvidence({
          briefingAnswerReceipt: { issueId: "x", outcome: "answered" },
        }),
      }),
    ).toEqual([]);
  });

  it("an owned-work job licenses its enqueue narration; answered_inline licenses documented state", () => {
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "I've started looking into it — one task is on it now.",
        evidence: collectOperationalClaimEvidence({ ownedWorkJobId: "job-1" }),
      }),
    ).toEqual([]);
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have 3 approvals waiting.",
        evidence: collectOperationalClaimEvidence({
          knowledgeDisposition: "answered_inline",
          chunkIds: ["c1"],
        }),
      }),
    ).toEqual([]);
    // The inline stamp licenses descriptive state, never action narration.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "Reopened it — rerunning now.",
        evidence: collectOperationalClaimEvidence({ knowledgeDisposition: "answered_inline" }),
      }),
    ).toEqual(["reopen_or_resume"]);
  });
});
