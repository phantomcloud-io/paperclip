import { describe, expect, it } from "vitest";
import {
  collectWorkReceiptsFromMessages,
  formatWorkReceiptRoomBody,
  formatWorkReceiptsForPrompt,
  workReceiptFromAcceptedRecommendation,
} from "../services/conference-room-work-receipts.js";

describe("conference-room-work-receipts", () => {
  it("formats a founder-facing receipt without backend product names", () => {
    const body = formatWorkReceiptRoomBody({
      title: "Hire Your First Engineer",
      description: "Define role, scorecard, interview stages.",
      issueId: "iss-1",
      issueIdentifier: "PHA-42",
    });
    expect(body).toContain("Hire Your First Engineer");
    expect(body).toContain("PHA-42");
    expect(body).not.toContain("Define role");
    expect(body.toLowerCase()).not.toContain("paperclip");
    expect(body.toLowerCase()).not.toContain("task summary");
  });

  it("builds prompt receipts that forbid false incompleteness", () => {
    const prompt = formatWorkReceiptsForPrompt([
      {
        title: "Hire Your First Engineer",
        description: "Define role and scorecard.",
        issueId: "iss-1",
        issueIdentifier: "PHA-42",
      },
    ]);
    expect(prompt).toContain("Recent work receipts");
    expect(prompt).toContain("never say you lack details");
    expect(prompt).toContain("PHA-42");
  });

  it("collects accepted recommendation receipts from message metadata", () => {
    const receipts = collectWorkReceiptsFromMessages([
      {
        metadata: {
          recommendation: {
            status: "accepted",
            title: "Hire Your First Engineer",
            description: "Plan body",
            issueId: "iss-1",
            issueIdentifier: "PHA-42",
          },
        },
      },
      { metadata: { recommendation: { status: "pending", title: "Skip", issueId: "iss-2" } } },
    ]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.title).toBe("Hire Your First Engineer");
    expect(workReceiptFromAcceptedRecommendation({ status: "pending", title: "x", issueId: "1" })).toBeNull();
  });
});
