/**
 * Offer-affirmation settlement (founder GO 2026-08-08, replay-4 trace).
 *
 * The traced failure: Proxy offered "If you'd like, I can assign them to
 * investigate why the organization view in the Proxy mobile app isn't
 * refreshing after new agents are created." The founder said "Yes." and the
 * turn became plain conversation: no card, no task, no assignment, and a
 * live commitment-lint hit on the resulting "I'll assign ..." prose.
 *
 * Required semantics (founder-locked): an affirmative reply settles against
 * the IMMEDIATELY preceding Proxy message when it contains a concrete offer
 * of assignable work, and only then. A bare "Yes" is never delegation on its
 * own; an offer must be concrete enough to reconstruct the work; a pending
 * recommendation card keeps the existing verbal-accept path and never
 * duplicates; stale offers never settle.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appendDelegationTurnDirective,
  appendOfferSettlementTurnDirective,
  appendUserModelTurnDirective,
  buildOfferSettlementTurnDirective,
  DELEGATION_TURN_DIRECTIVE_PREFIX,
  detectAssignableWorkOffer,
  detectOfferAffirmationSettlement,
  OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX,
  USER_MODEL_TURN_DIRECTIVE_PREFIX,
} from "../services/conference-room-facilitator-stream.js";

const TRACED_OFFER =
  "If you'd like, I can assign them to investigate why the organization view " +
  "in the Proxy mobile app isn't refreshing after new agents are created.";

describe("detectAssignableWorkOffer: concrete offers of assignable work", () => {
  it.each([
    [TRACED_OFFER],
    ["I can have Michael look at the checkout drop-off tomorrow morning."],
    ["I could ask the design team to explore a refreshed icon set for onboarding."],
    ["Would you like me to create a task for the onboarding redesign work?"],
    ["Shall I file an issue for the flaky login tests we discussed?"],
    ["Want me to assign QA to verify the fix across devices?"],
    ["I can set up a project for the billing migration and outline the phases."],
  ])("detects %j", (body) => {
    expect(detectAssignableWorkOffer(body)).not.toBeNull();
  });

  it("role and personish to-verb forms keep firing while thing-causation stays out", () => {
    // Controls for the causation guard: ask/tell keep the role form, and
    // personish actors keep have/get + to-verb.
    expect(
      detectAssignableWorkOffer("I can ask the vendor to expedite the shipment."),
    ).not.toBeNull();
    expect(
      detectAssignableWorkOffer("I can get Sarah to sign off on the contract today."),
    ).not.toBeNull();
    expect(
      detectAssignableWorkOffer("I can have the team set up the staging pipeline this week."),
    ).not.toBeNull();
  });

  it("same-shape delegate offers detect coherently regardless of the noun", () => {
    // Round-3 review caught "the contractor redo" missing while "the designer
    // rework" fired; the minimal-actor fix makes both fire for the same reason.
    expect(
      detectAssignableWorkOffer("I can have the contractor redo the landing page copy."),
    ).not.toBeNull();
    expect(
      detectAssignableWorkOffer("I can have the designer rework the hero section copy."),
    ).not.toBeNull();
  });

  it("documented residual: single capitalized service names still read as personish", () => {
    // Accepted with rationale: the founder affirmed this exact quoted work,
    // the card is Accept-gated, and judgment maps the real assignee. If this
    // pin starts failing, the residual got fixed; move these into the
    // negative table.
    expect(
      detectAssignableWorkOffer("I can have Stripe retry the failed charges from Tuesday."),
    ).not.toBeNull();
  });

  it("documented recall limits: caveated offers and unlisted intros stay out by doctrine", () => {
    // High-precision tradeoffs, intentionally accepted: a contrast caveat
    // withdraws the clause even when the offer is genuine, and context intros
    // outside the whitelist do not anchor an offer.
    expect(
      detectAssignableWorkOffer(
        "I can assign them to investigate the refresh bug, but it will take until Friday.",
      ),
    ).toBeNull();
    expect(
      detectAssignableWorkOffer(
        "Given the roadmap pressure, I can assign the team to derisk the launch.",
      ),
    ).toBeNull();
    // The verb2 participle guard also trades away team/thing verb1+gerund
    // complements. Silent recall misses (the turn behaves as before this
    // seam existed); personish actors are exempt and still fire.
    for (const missed of [
      "I can have the platform team start debugging the webhook failures.",
      "I can have the team keep testing the beta through Friday.",
      "I can have the support team continue triaging the backlog.",
      "I can have the growth team run pricing experiments next sprint.",
    ]) {
      expect(detectAssignableWorkOffer(missed)).toBeNull();
    }
    expect(
      detectAssignableWorkOffer("I can have Michael keep digging into the churn data."),
    ).not.toBeNull();
  });

  it("returns the offer sentence itself, not the surrounding message", () => {
    const body = `The engineering team is currently available and ready to take on new tasks.\n\n${TRACED_OFFER} Would you like to proceed with that?`;
    expect(detectAssignableWorkOffer(body)?.sentence).toBe(TRACED_OFFER);
  });

  it.each([
    // Vague helpfulness is not reconstructable work.
    ["I can help with that."],
    ["I can help you think through the trade-offs here."],
    ["Happy to help however you need."],
    // Self-investigation offers belong to owned-work, not task cards.
    ["I can look into it and get back to you once I know more."],
    ["I can have a look at the logs."],
    // Negated or withdrawn offers.
    ["I can't assign anyone to this right now."],
    ["I cannot create a task until the project is chosen."],
    ["We don't want me to assign the team before the budget lands."],
    // No offer lead at all.
    ["The engineering team is currently available and ready to take on new tasks."],
    ["Assign whoever you think is best."],
    // Concrete verb, no work description to reconstruct.
    ["I can create a task."],
    ["Would you like me to proceed with that?"],
    [""],
    // Non-governed "assign": no delegate and no durable work object.
    ["I can assign more weight to the retention metrics in the next summary if you want."],
    ["I can assign a rough probability to each risk if that helps."],
    // Filler and anaphora are not reconstructable work.
    ["I can create a task for you whenever you want."],
    ["I can create a task for it if you'd like."],
    // Thing-actors after have/get read as state, not delegation.
    ["I can get the deck ready by Thursday."],
    ["I can get the numbers together for Friday's board meeting."],
    ["I can set up the team call for Monday if that helps."],
    // Consult/relay continuations are not assignments.
    ["I can ask the team's opinion later if useful."],
    // Contrast after the offer clause withdraws it.
    ["I could assign someone to investigate this, but I recommend we wait until the migration lands."],
    ["Earlier I said I could assign someone to investigate this, but we decided to wait."],
    ["You told me last week I could assign the team to this, but priorities changed."],
    // Reported and hypothetical leads are not offers on the table.
    ["The advisor suggested I could have Marcus handle the rollout next sprint."],
    ["If we hired a PM, I could delegate the roadmap grooming to them."],
    // Blockquoted prose is quoted history, never a live offer.
    ["> I can assign them to investigate the refresh bug in the mobile app"],
    // Withdrawal between the lead and the governed clause.
    ["I can no longer assign them to investigate the refresh bug."],
    ["I can never assign them to investigate the refresh bug."],
    // Everyday self-work: the state word after the minimal thing-actor is
    // what the guards inspect now.
    ["I can get the slides updated with the new numbers."],
    ["I can have the report ready for the investors by Monday."],
    ["I can get the deck polished before the board meeting."],
    // Reported/recall past slipping through the conditional intro.
    ["When you asked about it last week, I could have Marcus handle the rollout."],
    ["If you recall, I could assign them to investigate this back in March."],
    // Digit-bearing capitals are labels, never people.
    ["I can assign Q3 priorities to the review agenda."],
    ["I can get Q4 numbers ready by Friday."],
    // Causation about things through "to <verb>": not delegation.
    ["I can get the tests to pass before the release."],
    ["I can get the build to work again by tonight."],
    ["I can get the board to approve the budget this week."],
    // Irregular participles and bare "to" after thing-actors.
    ["I can get the deck sent to the investors tonight."],
    ["I can get the invoice paid before month end."],
    ["I can get the slides to the board by Friday."],
    // Team compound-noun logistics: the participle sits one word later.
    ["I can have the team standup moved to 9am if that helps."],
    ["I can have the team sync moved to next week."],
    ["I can get the team photo retaken at the offsite."],
  ])("rejects %j", (body) => {
    expect(detectAssignableWorkOffer(body)).toBeNull();
  });
});

type HistoryMessage = {
  id?: string;
  authorType: string;
  authorUserId: string | null;
  authorAgentId: string | null;
  body: string;
  metadata?: Record<string, unknown> | null;
};

const CEO = "ceo-1";
const user = (body: string, id = "u1"): HistoryMessage => ({
  id,
  authorType: "user",
  authorUserId: "user-1",
  authorAgentId: null,
  body,
});
const ceo = (body: string, id = "a1", metadata: Record<string, unknown> | null = null): HistoryMessage => ({
  id,
  authorType: "agent",
  authorUserId: null,
  authorAgentId: CEO,
  body,
  metadata,
});

const settle = (history: HistoryMessage[], reply: string) =>
  detectOfferAffirmationSettlement({ history, userMessageBody: reply, ceoAgentId: CEO });

describe("detectOfferAffirmationSettlement: founder-pinned scenarios", () => {
  it('"I can assign the engineering team to investigate X" then "Yes" settles with the exact offer', () => {
    const history = [user("How are the engineering team?"), ceo(TRACED_OFFER, "offer-1"), user("Yes.", "u2")];
    expect(settle(history, "Yes.")).toEqual({
      offerMessageId: "offer-1",
      offerSentence: TRACED_OFFER,
    });
  });

  it('named-teammate offer then "Yes" settles', () => {
    const history = [
      user("what about checkout?"),
      ceo("I can have Michael look at the checkout drop-off tomorrow morning.", "offer-2"),
      user("Yes", "u2"),
    ];
    expect(settle(history, "Yes")?.offerMessageId).toBe("offer-2");
  });

  it('role/team offer then "Sure" settles', () => {
    const history = [
      user("the onboarding icons feel stale"),
      ceo("I could ask the design team to explore a refreshed icon set for onboarding.", "offer-3"),
      user("Sure", "u2"),
    ];
    expect(settle(history, "Sure")?.offerMessageId).toBe("offer-3");
  });

  it('ordinary conversational "Yes" with no prior work offer never settles', () => {
    const history = [
      user("hey"),
      ceo("Happy New Year to you too, Benjamin! What goals are on your mind?"),
      user("Yes.", "u2"),
    ];
    expect(settle(history, "Yes.")).toBeNull();
  });

  it('a prior assistant QUESTION followed by "Yes" never invents a task', () => {
    const history = [
      user("thinking about focus"),
      ceo("Should we prioritize retention over acquisition this quarter?"),
      user("Yes.", "u2"),
    ];
    expect(settle(history, "Yes.")).toBeNull();
  });

  it('an existing pending recommendation keeps the verbal-accept path: no settlement', () => {
    const history = [
      user("staff it"),
      ceo(
        "If you'd like, I can assign the team to investigate the refresh defect across devices.",
        "card-1",
        { recommendation: { status: "pending", kind: "organization_change", title: "Staff the team" } },
      ),
      user("Yes.", "u2"),
    ];
    expect(settle(history, "Yes.")).toBeNull();
  });

  it("a stale, non-immediate offer never settles", () => {
    const history = [
      user("what about the org view bug?"),
      ceo(TRACED_OFFER, "offer-old"),
      user("Actually, first: how is the billing migration?", "u2"),
      ceo("Billing migration is on track for the 15th.", "a2"),
      user("Yes.", "u3"),
    ];
    expect(settle(history, "Yes.")).toBeNull();
  });

  it("an intervening Proxy greeting breaks immediacy (the most recent Proxy turn is what settles)", () => {
    const history = [
      user("org view bug?"),
      ceo(TRACED_OFFER, "offer-old"),
      ceo("Evening, Benjamin. What's most important today?", "greeting-1"),
      user("Yes.", "u2"),
    ];
    expect(settle(history, "Yes.")).toBeNull();
  });

  it('an ACCEPTED card plus "go ahead" never re-settles into a duplicate', () => {
    const history = [
      user("staff it"),
      ceo(
        "If you'd like, I can assign the team to investigate the refresh defect across devices.",
        "card-accepted",
        {
          recommendation: {
            status: "accepted",
            kind: "organization_change",
            title: "Staff the team",
          },
        },
      ),
      user("go ahead", "u2"),
    ];
    expect(settle(history, "go ahead")).toBeNull();
  });

  it("a non-affirmative reply never settles even against a perfect offer", () => {
    const history = [user("org view?"), ceo(TRACED_OFFER, "offer-1"), user("Yes, but what about billing first?", "u2")];
    expect(settle(history, "Yes, but what about billing first?")).toBeNull();
  });
});

describe("buildOfferSettlementTurnDirective: seam contract", () => {
  it("returns null when there is nothing to settle", () => {
    expect(buildOfferSettlementTurnDirective(null)).toBeNull();
    expect(buildOfferSettlementTurnDirective(undefined)).toBeNull();
    expect(buildOfferSettlementTurnDirective("   ")).toBeNull();
  });

  it("emits role system with the framing prefix and the quoted offer", () => {
    const directive = buildOfferSettlementTurnDirective(TRACED_OFFER)!;
    expect(directive.role).toBe("system");
    expect(directive.content.startsWith(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(directive.content).toContain(`"${TRACED_OFFER}"`);
  });

  it("is constrained to settlement: one card, preserved content, produce_work, no execution claims before Accept", () => {
    const content = buildOfferSettlementTurnDirective(TRACED_OFFER)!.content;
    expect(content).toContain("Settle that exact offer now");
    expect(content).toContain("exactly ONE task recommendation");
    expect(content).toContain("preserving the actor, the work, and any project");
    expect(content).toContain("produce_work");
    expect(content).toContain("Do NOT re-offer");
    expect(content).toContain("ready for their Accept");
    expect(content).toContain("Do not claim anyone is assigned or working until the card is accepted");
  });

  it("contains no em dashes, by policy", () => {
    expect(buildOfferSettlementTurnDirective(TRACED_OFFER)!.content).not.toMatch(/—/);
    expect(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX).not.toMatch(/—/);
  });
});

describe("appendOfferSettlementTurnDirective: append contract and ordering", () => {
  const history = [
    { role: "user" as const, content: "[Ben]: hello" },
    { role: "assistant" as const, content: "hi" },
  ];

  it("returns the SAME array when there is nothing to append", () => {
    expect(appendOfferSettlementTurnDirective(history, undefined)).toBe(history);
    expect(appendOfferSettlementTurnDirective(history, "")).toBe(history);
  });

  it("appends without mutating the input", () => {
    const before = [...history];
    const out = appendOfferSettlementTurnDirective(history, TRACED_OFFER);
    expect(history).toEqual(before);
    expect(out).toHaveLength(history.length + 1);
    expect(out[out.length - 1]!.role).toBe("system");
  });

  it("stacks LAST, after the user-model and delegation directives", () => {
    const stacked = appendOfferSettlementTurnDirective(
      appendDelegationTurnDirective(appendUserModelTurnDirective(history, "- insight"), "the team"),
      TRACED_OFFER,
    );
    expect(stacked).toHaveLength(history.length + 3);
    expect(stacked[stacked.length - 3]!.content.startsWith(USER_MODEL_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(stacked[stacked.length - 2]!.content.startsWith(DELEGATION_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(stacked[stacked.length - 1]!.content.startsWith(OFFER_SETTLEMENT_TURN_DIRECTIVE_PREFIX)).toBe(true);
  });
});

describe("structural pins: the route wiring cannot be deleted quietly", () => {
  const here = new URL(".", import.meta.url).pathname;
  const routeSource = readFileSync(`${here}../routes/conference-rooms.ts`, "utf-8");

  it("settlement is computed from the affirmation history and gated on every sibling consumer", () => {
    // Continuation outranks offer settlement (VAN-241 pre-dispatch gap,
    // 2026-08-12): a clarify/reopen affirmative must resume, not mint a card.
    expect(routeSource).toMatch(
      /respondingToAdvisorHandoff \|\|\s*retryUserMessageId \|\|\s*endingBrainstorm \|\|\s*recommendationJustAccepted \|\|\s*verbalAcceptFailed \|\|\s*effectiveSummarizeIssueId \|\|\s*continuationTarget\s*\?\s*null\s*:\s*detectOfferAffirmationSettlement\(/,
    );
  });

  it("continuation settlement is computed before offer settlement so resume outranks card minting", () => {
    const continuationAt = routeSource.indexOf("const continuationTarget =");
    const offerAt = routeSource.indexOf("const offerSettlement =");
    expect(continuationAt).toBeGreaterThan(-1);
    expect(offerAt).toBeGreaterThan(-1);
    expect(continuationAt).toBeLessThan(offerAt);
  });

  it("the settlement directive wraps the delegation append, so it lands LAST", () => {
    expect(routeSource).toMatch(
      /appendOfferSettlementTurnDirective\(\s*messagesWithDelegation,\s*offerSettlement\?\.offerSentence,?\s*\)/,
    );
  });

  it("observability reports all three directives independently at INFO, roles and booleans only", () => {
    const logBlock = routeSource.slice(routeSource.indexOf("facilitatorPayloadRoles"));
    expect(routeSource).toMatch(/logger\.info\(\s*\{\s*facilitatorPayloadRoles/);
    expect(logBlock.slice(0, 600)).toContain("userModelDirectivePresent: messagesWithUserModel !== llmMessages");
    expect(logBlock.slice(0, 600)).toContain(
      "delegationDirectivePresent: messagesWithDelegation !== messagesWithUserModel",
    );
    expect(logBlock.slice(0, 600)).toContain(
      "offerSettlementDirectivePresent: facilitatorMessages !== messagesWithDelegation",
    );
  });

  it("the prose-offer lint exists as a log-only sibling of the commitment lint", () => {
    expect(routeSource).toContain("conference room prose work offer without card");
    expect(routeSource).toMatch(
      /postRecommendation == null && !recommendationJustAccepted[\s\S]{0,200}detectAssignableWorkOffer\(cleanedResponse \?\? ""\)/,
    );
  });
});
