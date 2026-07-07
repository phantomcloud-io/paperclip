import { describe, expect, it } from "vitest";
import { facilitatorStreamRequestSchema } from "./conference-room.js";

describe("facilitatorStreamRequestSchema", () => {
  it("allows retry without a new body", () => {
    expect(
      facilitatorStreamRequestSchema.parse({
        retryUserMessageId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toEqual({
      retryUserMessageId: "550e8400-e29b-41d4-a716-446655440000",
    });
  });

  it("allows summarizing a completed issue without a new body", () => {
    expect(
      facilitatorStreamRequestSchema.parse({
        summarizeCompletedIssueId: "550e8400-e29b-41d4-a716-446655440001",
        completionSummaryMessageId: "550e8400-e29b-41d4-a716-446655440002",
      }),
    ).toEqual({
      summarizeCompletedIssueId: "550e8400-e29b-41d4-a716-446655440001",
      completionSummaryMessageId: "550e8400-e29b-41d4-a716-446655440002",
    });
  });

  it("allows reply to advisor message without a new body", () => {
    expect(
      facilitatorStreamRequestSchema.parse({
        replyToAgentMessageId: "550e8400-e29b-41d4-a716-446655440003",
      }),
    ).toEqual({
      replyToAgentMessageId: "550e8400-e29b-41d4-a716-446655440003",
    });
  });

  it("requires body when not ending brainstorm or retrying", () => {
    expect(() => facilitatorStreamRequestSchema.parse({})).toThrow(
      /body is required unless endBrainstorm, retryUserMessageId, replyToAgentMessageId, or summarizeCompletedIssueId is set/,
    );
  });
});
