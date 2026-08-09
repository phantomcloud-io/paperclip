/**
 * Continuation settlement pins (P2a). The deterministic part is the TARGET:
 * it comes only from the greeting's referencedWork metadata. The founder's
 * words select intent, never the object.
 */
import { describe, expect, it } from "vitest";
import {
  detectContinuationSettlement,
  isContinuationReply,
} from "../services/commitment-resume.js";

const CEO = "ceo-1";
const WORK = {
  issueId: "11111111-1111-4111-8111-111111111111",
  identifier: "VAN-241",
  title: "Look into why the organization view doesn't refresh after new agents are created",
};

type Msg = {
  id?: string;
  authorType: string;
  authorAgentId: string | null;
  authorUserId?: string | null;
  body: string;
  metadata?: Record<string, unknown> | null;
};

const greeting = (metadata: Record<string, unknown> | null = { referencedWork: WORK }): Msg => ({
  id: "greet-1",
  authorType: "agent",
  authorAgentId: CEO,
  body: "Still here. Want to keep going on the organization view work?",
  metadata,
});
const user = (body: string, id = "u1"): Msg => ({
  id,
  authorType: "user",
  authorAgentId: null,
  authorUserId: "user-1",
  body,
});

const settle = (history: Msg[], reply: string) =>
  detectContinuationSettlement({ history, userMessageBody: reply, ceoAgentId: CEO });

describe("isContinuationReply", () => {
  it.each([
    "Yes, please continue with that work",
    "yes continue",
    "Yes.",
    "Sure",
    "keep going",
    "please continue",
    "Resume that",
    "carry on",
    "ok, proceed",
  ])("accepts %j", (body) => {
    expect(isContinuationReply(body)).toBe(true);
  });

  it.each([
    "Actually, let's talk about billing instead",
    "What's the status of the migration?",
    "continue is a strange word when you think about it, linguistically speaking, and this message is far too long to be a continuation reply because it rambles on",
    "no, stop that work",
    // Review B1 shapes, run-proven false resumptions before the fix: the
    // remainder after the verb must stay target-neutral.
    "continue? I'm not sure",
    "keep going with the OTHER thing",
    "continue the other task instead",
    "resume tomorrow, not today",
    "proceed with caution though",
    "don't continue",
    "do not continue",
    "please don't proceed",
  ])("rejects %j", (body) => {
    expect(isContinuationReply(body)).toBe(false);
  });
});

describe("detectContinuationSettlement", () => {
  it("resolves the founder's exact sentence against the greeting's referenced work", () => {
    const history = [user("earlier"), greeting(), user("Yes, please continue with that work", "u2")];
    expect(settle(history, "Yes, please continue with that work")).toEqual({
      ...WORK,
      greetingMessageId: "greet-1",
    });
  });

  it("a bare affirmative after a work-referencing greeting also settles", () => {
    const history = [user("earlier"), greeting(), user("Yes.", "u2")];
    expect(settle(history, "Yes.")?.issueId).toBe(WORK.issueId);
  });

  it("never settles without referencedWork metadata: the words alone are not a target", () => {
    const history = [user("earlier"), greeting(null), user("Yes, please continue with that work", "u2")];
    expect(settle(history, "Yes, please continue with that work")).toBeNull();
    const noMeta = [user("earlier"), greeting({}), user("yes continue", "u2")];
    expect(settle(noMeta, "yes continue")).toBeNull();
  });

  it("immediacy: an intervening Proxy turn without a reference breaks the settlement", () => {
    const history = [
      user("earlier"),
      greeting(),
      {
        id: "a2",
        authorType: "agent",
        authorAgentId: CEO,
        body: "Anything else on your mind?",
        metadata: null,
      },
      user("yes continue", "u2"),
    ];
    expect(settle(history, "yes continue")).toBeNull();
  });

  it("non-continuation replies never settle even against a perfect greeting", () => {
    const history = [user("earlier"), greeting(), user("What's our runway?", "u2")];
    expect(settle(history, "What's our runway?")).toBeNull();
  });
});
