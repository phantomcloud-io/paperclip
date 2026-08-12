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
  isDurableWorkTurn,
  mentionsDurableWorkIdentifier,
  narratesDurableWorkExecution,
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
      "Should I ask Shirley to rerun it, or wait until tomorrow?",
      "Who should own this?",
      "You want me to rerun it?",
    ]) {
      expect(detectOperationalClaims(question), question).toEqual([]);
    }
  });

  it("a claim fused to a question tail is STILL a claim (adversarial finding 1)", () => {
    // Whole-sentence question exemption was a structural bypass: the verbatim
    // incident text comma-spliced to a follow-up question went invisible.
    expect(
      detectOperationalClaims(
        "Shirley Nguyen is currently assigned to rerun the task VAN-241, and I'll update you " +
          "once there are findings — anything else you need?",
      ),
    ).toEqual(expect.arrayContaining(["in_flight_work"]));
    for (const [fused, expected] of [
      ["She's already rerunning it — anything else?", "reopen_or_resume"],
      ["It's done — want a summary?", "completion"],
      ["I reassigned it to Shirley — want me to do anything else?", "assignment"],
      ["You have 3 approvals waiting — should I walk you through them?", "count"],
      ["It's done, right?", "completion"],
    ] as const) {
      expect(detectOperationalClaims(fused), fused).toContain(expected);
    }
  });

  it("question-tail evasion via nonstandard joiners still classifies (re-review N2)", () => {
    for (const [fused, expected] of [
      ["She's already rerunning it - anything else?", "reopen_or_resume"],
      ["She's already rerunning it… anything else?", "reopen_or_resume"],
      [
        "Shirley Nguyen is currently assigned to rerun the task VAN-241 and is there anything else you need?",
        "in_flight_work",
      ],
    ] as const) {
      expect(detectOperationalClaims(fused), fused).toContain(expected);
    }
  });

  it("a question's if-hypothesis is not an assertion (re-review N3)", () => {
    expect(
      detectOperationalClaims("If the rerun is still in progress, do you want me to wait?"),
    ).toEqual([]);
    // The same hypothesis as a STATEMENT still classifies — only question
    // protases are exempt.
    expect(
      detectOperationalClaims("The rerun is still in progress, so we should wait."),
    ).toContain("in_flight_work");
  });

  it("contraction shapes classify (re-review N5)", () => {
    for (const [claim, expected] of [
      ["She's investigating.", "in_flight_work"],
      ["She's working on it.", "in_flight_work"],
      ["He's looking into it.", "in_flight_work"],
      ["She's done.", "completion"],
      ["They're finished.", "completion"],
    ] as const) {
      expect(detectOperationalClaims(claim), claim).toContain(expected);
    }
  });

  it("catches copular state, perfective events, and passive past (adversarial finding 2)", () => {
    for (const [claim, expected] of [
      ["The rerun is underway.", "in_flight_work"],
      ["It's in progress.", "in_flight_work"],
      ["The investigation is ongoing.", "in_flight_work"],
      ["That's with Shirley now.", "in_flight_work"],
      ["She has it now.", "in_flight_work"],
      ["They have it from here.", "in_flight_work"],
      ["Shirley is on top of it.", "in_flight_work"],
      ["Shirley picked it up this morning.", "in_flight_work"],
      ["She took it over.", "in_flight_work"],
      ["Work on VAN-241 has started.", "in_flight_work"],
      ["The team already started on that.", "in_flight_work"],
      ["The rerun on VAN-241 went out an hour ago.", "in_flight_work"],
      ["I've already sent it back to Shirley.", "reopen_or_resume"],
      ["VAN-241 was rerun this morning.", "reopen_or_resume"],
      ["It got restarted overnight.", "reopen_or_resume"],
    ] as const) {
      expect(detectOperationalClaims(claim), claim).toContain(expected);
    }
    // "The ball is with you" / diagnostic "is with the <thing>" shapes stay
    // conversational — only pronoun-subject possession claims classify.
    expect(detectOperationalClaims("The decision is with you.")).toEqual([]);
    expect(detectOperationalClaims("The problem is with the cache configuration.")).toEqual([]);
  });

  it("accept-conditional offer prose is an offer, not a state claim (re-review must-fix 2)", () => {
    for (const offer of [
      "Accept the card and you're all set.",
      "Here's the card — Shirley will pick it up once you accept.",
      "Once you accept, Shirley kicks it off and I'll update you when it lands.",
    ]) {
      const claims = detectOperationalClaims(offer);
      expect(claims, offer).not.toContain("completion");
      expect(claims, offer).not.toContain("in_flight_work");
    }
    // Past-tense acceptance is NOT conditional — a claimed accept + completion
    // still classifies.
    expect(detectOperationalClaims("I accepted it — all set.")).toContain("completion");
  });

  it("advisory idioms on the new arms stay conversational (re-review D4)", () => {
    for (const prose of [
      "That's with the caveat that timelines may slip.",
      "That is with the understanding that things may change.",
      "That's with respect to the Q3 numbers.",
      "Planning is underway for the offsite.",
      "The discussion is ongoing between the two teams.",
      "Negotiations are still in motion.",
      "Enrollment is in progress for the beta cohort.",
      "Your proposal is in hand.",
      "Raising the price takes it over our target.",
      "They picked it up quickly during onboarding.",
      "Now the real work has begun.",
      "We have started looking at vendor options as an idea.",
      "She has it easy compared to last quarter.",
    ]) {
      expect(detectOperationalClaims(prose), prose).toEqual([]);
    }
  });

  it("historical framing cannot smuggle a present in-flight clause (re-review D3)", () => {
    expect(
      detectOperationalClaims("Shirley picked this up last week and is still working on it."),
    ).toContain("in_flight_work");
    expect(
      detectOperationalClaims("At the time she took it over, and the rerun is underway."),
    ).toContain("in_flight_work");
  });

  it("history-framed prose is not an in-flight claim (adversarial finding 5)", () => {
    for (const history of [
      "Historically, Shirley was assigned to similar work.",
      "Last sprint, Michael was assigned to the login issues.",
      "Previously she was assigned to the refresh work, so she knows the area.",
    ]) {
      expect(detectOperationalClaims(history), history).toEqual([]);
    }
    // Without the historical frame, past-tense assignment still classifies.
    expect(detectOperationalClaims("Shirley was assigned to the refresh work.")).toContain(
      "in_flight_work",
    );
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
    // Delegation-primary happy path (re-review must-fix 2): the offer
    // describing its own artifact count passes with card+delegation evidence…
    const primary: OperationalClaimEvidence = {
      delegationOutcome: "primary",
      recommendationAttached: true,
    };
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "I'll file it as one task for Shirley — accept to proceed.",
        evidence: primary,
      }),
    ).toEqual([]);
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "Accept the card and you're all set.",
        evidence: primary,
      }),
    ).toEqual([]);
    // …while fabricated completion and wrong approval counts still gate there.
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "Shirley already finished the groundwork on this.",
        evidence: primary,
      }),
    ).toEqual(["completion"]);
    expect(
      findUnlicensedOperationalClaims({
        spokenText: "You have three approvals waiting.",
        evidence: { ...primary, approvalsPendingCount: 1 },
      }),
    ).toEqual(["count"]);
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

/**
 * The enforcement envelope (founder rule, 2026-08-11 second ruling):
 *
 *   "Operational enforcement should be strict when Proxy is acting on durable
 *    Paperclip work; normal conversation should not require mutation receipts."
 *
 * These eight sentences are the LIVE HARM the envelope exists to end. An
 * independent audit ran them against the shipped classifier and six of the
 * eight classify — and on a strategy turn with no handler and no card, none of
 * those classes is licensed, so the gate replaced the ENTIRE reply with "I
 * didn't catch enough to act on that."
 *
 * The classifier is NOT weakened here (it must keep its recall: every one of
 * these shapes IS a fabrication when uttered about durable work). What changes
 * is that a turn outside the durable-work envelope is observed, not replaced.
 */
const CEO_STRATEGY_SENTENCES = [
  "Three tasks stand out as the highest leverage: pricing, onboarding, and the mobile launch.",
  "Once engineering has finished the migration we can ship the pricing change.",
  "That's a solid plan. We're on it as a company priority this quarter.",
  "The competitor shipped a similar feature last month, so speed matters.",
  "I'd frame it as two issues: acquisition cost and retention.",
  "Good to go from my side — what else is on your mind?",
  "If we hire two engineers, the roadmap compresses by about a month.",
  "That's with the caveat that timelines may slip.",
] as const;

describe("isDurableWorkTurn — the enforcement envelope", () => {
  it("ordinary CEO strategy prose is NOT a durable-work turn (no signal, no work narration)", () => {
    for (const sentence of CEO_STRATEGY_SENTENCES) {
      expect(
        isDurableWorkTurn({
          utteranceResolvesWorkId: false,
          deterministicHandlerRan: false,
          // The envelope AS SHIPPED: the claim class is deliberately not an
          // input here (see narratesDurableWorkExecution — measurement only).
          referencesDurableWorkObject: mentionsDurableWorkIdentifier(sentence),
          recommendationAttached: false,
        }),
        `"${sentence}" must fall OUTSIDE the enforcement envelope`,
      ).toBe(false);
    }
  });

  it("the harm is real: most of those sentences DO classify — the envelope, not the classifier, is the fix", () => {
    const classifying = CEO_STRATEGY_SENTENCES.filter(
      (sentence) => detectOperationalClaims(sentence).length > 0,
    );
    // Deliberately asserted as "several", not an exact list: the classifier is
    // free to grow its recall. What must never regress is that classifying a
    // strategy sentence no longer costs the founder their reply.
    expect(classifying.length).toBeGreaterThanOrEqual(5);
    for (const sentence of classifying) {
      expect(
        findUnlicensedOperationalClaims({ spokenText: sentence, evidence: NO_EVIDENCE }).length,
      ).toBeGreaterThan(0);
    }
  });

  it("each durable-work signal on its own pulls the turn back into fail-closed enforcement", () => {
    const outside = {
      utteranceResolvesWorkId: false,
      utteranceResolvesWorkReferent: false,
      deterministicHandlerRan: false,
      referencesDurableWorkObject: false,
      recommendationAttached: false,
    };
    expect(isDurableWorkTurn(outside)).toBe(false);
    // THE incident's own signal: "on van 241." resolves a durable work ID.
    expect(isDurableWorkTurn({ ...outside, utteranceResolvesWorkId: true })).toBe(true);
    // Matrix 18: English reference resolved against the salient work set.
    expect(isDurableWorkTurn({ ...outside, utteranceResolvesWorkReferent: true })).toBe(true);
    expect(isDurableWorkTurn({ ...outside, deterministicHandlerRan: true })).toBe(true);
    expect(isDurableWorkTurn({ ...outside, referencesDurableWorkObject: true })).toBe(true);
    expect(isDurableWorkTurn({ ...outside, recommendationAttached: true })).toBe(true);
  });

  it("conversationMode never enters the envelope on its own — no mode, in either direction", () => {
    // The mode arm was removed after adversarial review: decision/incident/
    // review are unreachable in v1 AND mode-as-envelope made every sentence of
    // an entire meeting fail-closed, which is the harm this change ends. Mode
    // is logged on every gate decision instead. Brainstorm is covered by the
    // same rule, which is how "brainstorm must never be replaced" holds.
    const bare = {
      utteranceResolvesWorkId: false,
      deterministicHandlerRan: false,
      referencesDurableWorkObject: false,
      recommendationAttached: false,
    };
    expect(isDurableWorkTurn(bare)).toBe(false);
    // …but brainstorming ABOUT durable work is still durable-work talk: an
    // explicit signal enforces regardless of how the room is framed.
    expect(isDurableWorkTurn({ ...bare, utteranceResolvesWorkId: true })).toBe(true);
  });
});

describe("narratesDurableWorkExecution — MEASUREMENT ONLY, and why it is not enforced", () => {
  it("it does flag the identifier-less fabrication — which is why it looked like the answer", () => {
    // The verbatim production reply with the identifier token removed. Nothing
    // lexical catches it; the CLASSES do. The work-referent signal is what
    // arms enforcement for these shapes once the founder named durable work.
    for (const fabrication of [
      "Shirley Nguyen is currently assigned to rerun the task.",
      "Shirley is rerunning the org-refresh investigation now.",
      "I've already reassigned the onboarding rewrite to Shirley and she's on it.",
      "Consider it handled — I filed the task and dispatched it.",
    ]) {
      expect(mentionsDurableWorkIdentifier(fabrication), `lexical: ${fabrication}`).toBe(false);
      const claims = findUnlicensedOperationalClaims({
        spokenText: fabrication,
        evidence: NO_EVIDENCE,
      });
      expect(claims.length, `unlicensed: ${fabrication}`).toBeGreaterThan(0);
      expect(narratesDurableWorkExecution(claims), `narration: ${fabrication}`).toBe(true);
    }
  });

  it("…and it flags ordinary business speech just as hard, which is why it must not enforce", () => {
    // THE reason this signal is measurement-only. Every one of these is a
    // sentence a founder says constantly, and every one of them would have had
    // the founder's reply destroyed. Requiring a mutation receipt for "I'll
    // circle back on that" is the founder's rule violated in the other
    // direction. Pinned so nobody wires this signal into enforcement without
    // first adding the work-referent conjunct.
    for (const sentence of [
      "I'll follow up on the pricing question.",
      "Let me circle back on that.",
      "I'll let you know what I find.",
      "We'll keep you posted.",
      "I'll come back to you on the hiring plan.",
      "I'll report back after the investor call.",
      "I'll take care of it.",
      "We moved it to next quarter.",
      "I handed it to legal.",
      "We filed a patent in March.",
      "We resumed hiring in March.",
      "We reopened the Austin office.",
      "China reopened and demand came back.",
    ]) {
      expect(
        narratesDurableWorkExecution(
          findUnlicensedOperationalClaims({ spokenText: sentence, evidence: NO_EVIDENCE }),
        ),
        `ordinary business speech would be destroyed: ${sentence}`,
      ).toBe(true);
      // …and the envelope as SHIPPED lets every one of them through, because
      // the claim class is not wired into it.
      expect(
        isDurableWorkTurn({
          utteranceResolvesWorkId: false,
          deterministicHandlerRan: false,
          referencesDurableWorkObject: mentionsDurableWorkIdentifier(sentence),
          recommendationAttached: false,
        }),
        sentence,
      ).toBe(false);
    }
  });

  it("count and completion are excluded from the set", () => {
    expect(narratesDurableWorkExecution(["count"])).toBe(false);
    expect(narratesDurableWorkExecution(["completion"])).toBe(false);
    expect(narratesDurableWorkExecution([])).toBe(false);
  });

  it("the classifier keeps its full recall — 'we're on it' still classifies", () => {
    // Reverted deliberately: narrowing this arm was only needed while the
    // claim class drove enforcement. With the class measurement-only, the
    // classifier stays exactly as shipped and the pinned sentence survives
    // because no ENVELOPE signal fires, not because it stopped classifying.
    expect(detectOperationalClaims("We're on it as a company priority this quarter.")).toContain(
      "in_flight_work",
    );
    expect(detectOperationalClaims("She's on it.")).toContain("in_flight_work");
  });
});

describe("mentionsDurableWorkIdentifier — the reply-side work reference", () => {
  it("catches a durable identifier spoken in EITHER the utterance or the reply", () => {
    // Adversarial hole (a): the founder asks a strategy question, so nothing in
    // the utterance resolves — but the reply narrates operations about a real
    // task. That reply must stay fail-closed.
    expect(
      mentionsDurableWorkIdentifier(
        "I've already reassigned VAN-241 to Shirley and she's on it.",
      ),
    ).toBe(true);
    expect(mentionsDurableWorkIdentifier("rerun VAN-241")).toBe(true);
    expect(mentionsDurableWorkIdentifier("FRAG-12")).toBe(true);
  });

  it("ordinary prose names no durable work object", () => {
    for (const sentence of CEO_STRATEGY_SENTENCES) {
      expect(mentionsDurableWorkIdentifier(sentence), sentence).toBe(false);
    }
    // Lowercase / STT-mangled forms are the DB-backed resolver's job, not this
    // lexical one — matching them here would drag ordinary prose in.
    expect(mentionsDurableWorkIdentifier("on van 241.")).toBe(false);
    expect(mentionsDurableWorkIdentifier("we shipped it in Q3")).toBe(false);
    expect(mentionsDurableWorkIdentifier("")).toBe(false);
    expect(mentionsDurableWorkIdentifier(null)).toBe(false);
  });

  it("the company's own prefix keeps standards and version tokens out of enforcement", () => {
    // Ordinary business prose that matches the bare identifier SHAPE. Without
    // prefix scoping every one of these would drag a purely conversational
    // turn into fail-closed enforcement (adversarial review question (b)).
    const businessTokens = [
      "We're on it — SOC-2 is the gate for the enterprise deal.",
      "Once we've finished the COVID-19 backlog we can ship the pricing change.",
      "Two issues block ISO-9001 certification.",
    ];
    for (const prose of businessTokens) {
      expect(mentionsDurableWorkIdentifier(prose), `bare shape: ${prose}`).toBe(true);
      expect(mentionsDurableWorkIdentifier(prose, "VAN"), `scoped: ${prose}`).toBe(false);
    }
    // The real work object still matches under its own prefix.
    expect(mentionsDurableWorkIdentifier("I've already reassigned VAN-241.", "VAN")).toBe(true);
    expect(mentionsDurableWorkIdentifier("I've already reassigned VAN-241.", "van")).toBe(true);
    // …and only under its own prefix.
    expect(mentionsDurableWorkIdentifier("I've already reassigned VAN-241.", "FRAG")).toBe(false);
    // An unknown or malformed prefix falls back to the bare shape: an
    // unreadable prefix must never become a licence to fabricate.
    expect(mentionsDurableWorkIdentifier("Reassigned VAN-241.", null)).toBe(true);
    expect(mentionsDurableWorkIdentifier("Reassigned VAN-241.", "")).toBe(true);
    expect(mentionsDurableWorkIdentifier("Reassigned VAN-241.", "x")).toBe(true);
  });

  it("PRODUCTION prefix shape: cloud tenants are alphanumeric, and both directions must hold", () => {
    // middleware/auth.ts issuePrefixForCloudStack mints "PC" + 4 hex chars, so
    // ~98.5% of real prefixes contain a digit. An all-letter guard rejected
    // them and silently fell back to the bare shape, inverting the signal BOTH
    // ways. This is the regression pin for that ship-blocker.
    for (const prefix of ["PC1142", "PC66DE", "PC7037", "PC1A2B"]) {
      // The tenant's REAL identifier is detected…
      expect(
        mentionsDurableWorkIdentifier(`I reassigned ${prefix}-241 to Shirley.`, prefix),
        `real identifier under ${prefix}`,
      ).toBe(true);
      // …and ordinary business tokens are NOT, which is the live harm.
      expect(
        mentionsDurableWorkIdentifier(
          "We're on it — SOC-2 is the gate for the enterprise deal.",
          prefix,
        ),
        `SOC-2 under ${prefix}`,
      ).toBe(false);
      expect(
        mentionsDurableWorkIdentifier("Once we've finished the COVID-19 backlog…", prefix),
        `COVID-19 under ${prefix}`,
      ).toBe(false);
    }
    // The bare shape must also SEE the production identifier, or the two-step
    // pre-check at the call site never reaches the prefix read.
    expect(mentionsDurableWorkIdentifier("I reassigned PC1A2B-241 to Shirley.")).toBe(true);
    // A prefix may not start with a digit, and metacharacters can never reach
    // the interpolation (alphanumeric-only guard).
    expect(mentionsDurableWorkIdentifier("Reassigned VAN-241.", "1AB")).toBe(true); // falls back
    expect(mentionsDurableWorkIdentifier("Reassigned VAN-241.", "V.N")).toBe(true); // falls back
    expect(mentionsDurableWorkIdentifier("Reassigned VxN-241.", "V.N")).toBe(false); // not a regex wildcard
    // The stored prefix's CASE must not matter: issues.ts mints identifiers as
    // `${issuePrefix}-${n}`, inheriting whatever case the row holds.
    expect(mentionsDurableWorkIdentifier("I reassigned pc1a2b-241.", "pc1a2b")).toBe(true);
    expect(mentionsDurableWorkIdentifier("I reassigned PC1A2B-241.", "pc1a2b")).toBe(true);
    expect(mentionsDurableWorkIdentifier("I reassigned pc1a2b-241.", "PC1A2B")).toBe(true);
    // …but the BARE fallback stays case-sensitive, or lowercase prose walks in.
    expect(mentionsDurableWorkIdentifier("on van 241.")).toBe(false);
    expect(mentionsDurableWorkIdentifier("we booked van-2 for the offsite")).toBe(false);
  });
});
