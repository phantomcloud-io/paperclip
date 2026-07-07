import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { conferenceRoomIssueCompletedHook } from "../features/conference-room/issue-completed-hook.js";

const notifyRecommendationIssueCompleted = vi.fn().mockResolvedValue(null);

vi.mock("../services/conference-rooms.js", () => ({
  conferenceRoomService: () => ({
    notifyRecommendationIssueCompleted,
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe("conferenceRoomIssueCompletedHook", () => {
  it("delegates completed issues to conference room service", async () => {
    const db = {} as Db;
    const issue = {
      id: "issue-1",
      companyId: "company-1",
      identifier: "PHA-1046",
      title: "Fix routing",
      originKind: "conference_room_recommendation",
      originId: "message-1",
      assigneeAgentId: "agent-1",
    };

    await conferenceRoomIssueCompletedHook({ db, issue });

    expect(notifyRecommendationIssueCompleted).toHaveBeenCalledWith(issue);
  });
});
