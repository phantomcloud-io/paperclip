import { describe, expect, it } from "vitest";
import {
  advisorMentionsAfterAgentReply,
  advisorMentionsAfterFacilitatorFirst,
  messageHasFacilitatorIntent,
  messageMentionsFacilitator,
  resolveAgentReplyFollowUp,
  shouldDeferToAdvisorsOnly,
  shouldRouteFacilitatorAfterAgentReply,
  shouldRouteFacilitatorFirst,
} from "./conference-room-message-routing.js";
import { buildAgentMentionHref } from "./project-mentions.js";

const facilitator = { agentId: "ceo-1", name: "Atlas" };
const advisors = [
  { agentId: "cto-1", name: "CTO" },
  { agentId: "cmo-1", name: "CMO" },
  { agentId: "finance-1", name: "Finance" },
];

describe("conference-room-message-routing", () => {
  it("detects @CEO and facilitator name mentions", () => {
    expect(messageMentionsFacilitator("@CEO guide this", facilitator)).toBe(true);
    expect(messageMentionsFacilitator("@Atlas please lead", facilitator)).toBe(true);
    expect(messageMentionsFacilitator("@Finance only", facilitator)).toBe(false);
  });

  it("detects facilitator intent from guide/brainstorm/collaboration verbs", () => {
    expect(messageHasFacilitatorIntent("@CEO guide @CTO", "discussion")).toBe(true);
    expect(messageHasFacilitatorIntent("@CEO work with the @CTO", "discussion")).toBe(true);
    expect(messageHasFacilitatorIntent("brainstorm pricing with @CTO", "discussion")).toBe(true);
    expect(messageHasFacilitatorIntent("@Finance runway?", "discussion")).toBe(false);
    expect(messageHasFacilitatorIntent("@CTO thoughts?", "brainstorm")).toBe(true);
  });

  it("defers to advisors only for direct advisor questions", () => {
    expect(
      shouldDeferToAdvisorsOnly({
        body: "@Finance what is our runway?",
        conversationMode: "discussion",
        facilitator,
        advisors,
      }),
    ).toBe(true);

    expect(
      shouldDeferToAdvisorsOnly({
        body: "@CEO guide this as a brainstorm. @CTO @CMO discuss pricing tiers.",
        conversationMode: "discussion",
        facilitator,
        advisors,
      }),
    ).toBe(false);
  });

  it("routes facilitator first when @CEO and @advisor appear in discussion mode", () => {
    const body = "@CEO work with the @CTO to resolve this";
    const routing = {
      body,
      conversationMode: "discussion" as const,
      facilitator,
      advisors,
    };

    expect(shouldRouteFacilitatorFirst(routing)).toBe(true);
    expect(shouldDeferToAdvisorsOnly(routing)).toBe(false);
    expect(advisorMentionsAfterFacilitatorFirst(routing)).toEqual(["cto-1"]);
  });

  it("routes facilitator first for guided multi-advisor brainstorm prompts", () => {
    const body =
      "@CEO guide this as a brainstorm. @CTO @CMO discuss pricing tiers for hosted Paperclip.";
    const routing = {
      body,
      conversationMode: "discussion" as const,
      facilitator,
      advisors,
    };

    expect(shouldRouteFacilitatorFirst(routing)).toBe(true);

    expect(advisorMentionsAfterFacilitatorFirst(routing)).toEqual(["cto-1", "cmo-1"]);
  });

  it("routes facilitator first in brainstorm mode when @CEO is mentioned with advisors", () => {
    const body = "@CEO @CTO @CMO pricing tiers?";
    const routing = {
      body,
      conversationMode: "brainstorm" as const,
      facilitator,
      advisors,
    };
    expect(shouldRouteFacilitatorFirst(routing)).toBe(true);
    expect(shouldDeferToAdvisorsOnly(routing)).toBe(false);
  });

  it("matches markdown agent links for facilitator and advisors", () => {
    const ceoLink = `[CEO](${buildAgentMentionHref(facilitator.agentId, "CEO")})`;
    const ctoLink = `[CTO](${buildAgentMentionHref("cto-1", "CTO")})`;
    const body = `${ceoLink} guide this. ${ctoLink} share infra costs.`;

    expect(messageMentionsFacilitator(body, facilitator)).toBe(true);
    expect(
      shouldDeferToAdvisorsOnly({
        body,
        conversationMode: "discussion",
        facilitator,
        advisors,
      }),
    ).toBe(false);
  });

  it("routes facilitator after advisor @mentions CEO", () => {
    const input = {
      body: "My tier table above — @CEO does that align with buyer profile?",
      authorAgentId: "cto-1",
      facilitator,
      advisors,
    };
    expect(shouldRouteFacilitatorAfterAgentReply(input)).toBe(true);
    expect(advisorMentionsAfterAgentReply(input)).toEqual([]);
  });

  it("routes advisors after CEO @mentions seated advisor", () => {
    const input = {
      body: "Good framing. @CTO where do you see natural paywall seams?",
      authorAgentId: facilitator.agentId,
      facilitator,
      advisors,
    };
    expect(shouldRouteFacilitatorAfterAgentReply(input)).toBe(false);
    expect(advisorMentionsAfterAgentReply(input)).toEqual(["cto-1"]);
  });

  it("ignores self-mentions in advisor follow-up routing", () => {
    const input = {
      body: "@CTO I already covered infra — @CEO your turn",
      authorAgentId: "cto-1",
      facilitator,
      advisors,
    };
    expect(advisorMentionsAfterAgentReply(input)).toEqual([]);
    expect(shouldRouteFacilitatorAfterAgentReply(input)).toBe(true);
  });

  it("resolves facilitator follow-up for advisor @CEO handoff", () => {
    expect(
      resolveAgentReplyFollowUp({
        body: "@CEO — anything from the demand side?",
        authorAgentId: "cto-1",
        assistantMessageId: "msg-cto-1",
        facilitator,
        advisors,
      }),
    ).toEqual({ kind: "facilitator", replyToAgentMessageId: "msg-cto-1" });
  });

  it("resolves advisor follow-up when CEO @mentions seated advisor", () => {
    expect(
      resolveAgentReplyFollowUp({
        body: "Good framing. @CTO where do you see paywall seams?",
        authorAgentId: facilitator.agentId,
        assistantMessageId: "msg-ceo-1",
        facilitator,
        advisors,
      }),
    ).toEqual({
      kind: "advisors",
      replyToRoomMessageId: "msg-ceo-1",
      agentIds: ["cto-1"],
    });
  });
});
