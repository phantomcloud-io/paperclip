import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const logActivityMock = vi.hoisted(() => vi.fn());

vi.mock("./activity-log.js", () => ({
  logActivity: logActivityMock,
}));

import { notifyWorkNeedsYou } from "./room-work-needs-you.js";

function makeDb(existingRows: unknown[] = []) {
  const limit = vi.fn().mockResolvedValue(existingRows);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  const select = vi.fn().mockReturnValue({ from });
  return { select } as unknown as Db;
}

describe("notifyWorkNeedsYou", () => {
  beforeEach(() => {
    logActivityMock.mockReset();
    logActivityMock.mockResolvedValue(undefined);
  });

  it("skips when blockedReasonType is not founder_input", async () => {
    await notifyWorkNeedsYou(makeDb(), {
      id: "issue-1",
      companyId: "co-1",
      title: "Blocked task",
      blockedReasonType: "external_dependency",
      createdByUserId: "user-1",
    });
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("dedupes when activity_log already has work.needs_you for the issue", async () => {
    await notifyWorkNeedsYou(makeDb([{ id: "act-1" }]), {
      id: "issue-1",
      companyId: "co-1",
      title: "Need input",
      blockedReasonType: "founder_input",
      createdByUserId: "user-1",
    });
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("emits work.needs_you when founder_input and no prior activity", async () => {
    await notifyWorkNeedsYou(makeDb(), {
      id: "issue-1",
      companyId: "co-1",
      title: "Need input",
      blockedReasonType: "founder_input",
      responsibleUserId: "user-2",
    });
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "conference_room.work.needs_you",
        entityId: "issue-1",
        details: expect.objectContaining({
          issueId: "issue-1",
          userId: "user-2",
          blockedReasonType: "founder_input",
        }),
      }),
    );
  });
});
