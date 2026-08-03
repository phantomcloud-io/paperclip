import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveProjectFromOrganizationRecommendation,
  formatOrganizationChangeReceiptBody,
  renameProjectFromOrganizationRecommendation,
} from "../services/organization-change-from-recommendation.js";
import {
  isWorkingContextFresh,
  readWorkingContext,
  resolveProjectIdFromWorkingContext,
  writeWorkingContext,
} from "../services/conference-room-working-context.js";

const mockSelectLimit = vi.hoisted(() => vi.fn());
const mockSelectWhere = vi.hoisted(() => vi.fn(() => ({ limit: mockSelectLimit })));
const mockSelectFrom = vi.hoisted(() => vi.fn(() => ({ where: mockSelectWhere })));
const mockSelect = vi.hoisted(() => vi.fn(() => ({ from: mockSelectFrom })));

const mockProjectUpdate = vi.hoisted(() => vi.fn());
const mockProjectService = vi.hoisted(() => vi.fn(() => ({ update: mockProjectUpdate })));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
}));

vi.mock("../services/projects.js", () => ({
  projectService: mockProjectService,
}));

const mockDb = {
  select: mockSelect,
} as unknown as import("@paperclipai/db").Db;

describe("formatOrganizationChangeReceiptBody", () => {
  it("names the project in the create receipt", () => {
    expect(formatOrganizationChangeReceiptBody({ projectName: "Phantom Agent" })).toBe(
      "Done — **Phantom Agent** is set up. I'll keep related work there.",
    );
  });

  it("formats rename receipts with old and new names", () => {
    expect(
      formatOrganizationChangeReceiptBody({
        action: "rename_project",
        projectName: "Conference Room Mobile",
        previousProjectName: "Mobile",
      }),
    ).toBe("Done — **Mobile** is now **Conference Room Mobile**.");
  });

  it("formats archive receipts calmly", () => {
    expect(
      formatOrganizationChangeReceiptBody({
        action: "archive_project",
        projectName: "Legacy Import",
      }),
    ).toBe("Done — **Legacy Import** is archived.");
  });
});

describe("organization change accept handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSelect.mockImplementation(() => ({ from: mockSelectFrom }));
    mockSelectFrom.mockImplementation(() => ({ where: mockSelectWhere }));
    mockSelectWhere.mockImplementation(() => ({ limit: mockSelectLimit }));
  });

  it("rename is idempotent when the project already has the target name", async () => {
    mockSelectLimit.mockResolvedValueOnce([
      { id: "proj-1", name: "Conference Room Mobile", archivedAt: null },
    ]);

    const result = await renameProjectFromOrganizationRecommendation(mockDb, {
      companyId: "co-1",
      recommendation: {
        title: "Conference Room Mobile",
        action: "rename_project",
        projectName: "Mobile",
        newProjectName: "Conference Room Mobile",
      },
      roomId: "room-1",
      sourceMessageId: "msg-1",
      actorUserId: "user-1",
    });

    expect(result).toMatchObject({
      action: "rename_project",
      projectId: "proj-1",
      projectName: "Conference Room Mobile",
      changed: false,
    });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("rename updates the project when the name differs", async () => {
    mockSelectLimit.mockResolvedValueOnce([
      { id: "proj-1", name: "Mobile", archivedAt: null },
    ]);
    mockProjectUpdate.mockResolvedValueOnce({
      id: "proj-1",
      name: "Conference Room Mobile",
    });

    const result = await renameProjectFromOrganizationRecommendation(mockDb, {
      companyId: "co-1",
      recommendation: {
        title: "Fallback Name",
        action: "rename_project",
        projectName: "Mobile",
        newProjectName: "Conference Room Mobile",
      },
      roomId: "room-1",
      sourceMessageId: "msg-1",
      actorUserId: "user-1",
    });

    expect(result.changed).toBe(true);
    expect(mockProjectUpdate).toHaveBeenCalledWith("proj-1", {
      name: "Conference Room Mobile",
    });
  });

  it("archive is idempotent when the project is already archived", async () => {
    mockSelectLimit.mockResolvedValueOnce([
      {
        id: "proj-legacy",
        name: "Legacy Import",
        archivedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);

    const result = await archiveProjectFromOrganizationRecommendation(mockDb, {
      companyId: "co-1",
      recommendation: {
        title: "Archive Legacy Import",
        action: "archive_project",
        projectName: "Legacy Import",
      },
      roomId: "room-1",
      sourceMessageId: "msg-1",
      actorUserId: "user-1",
    });

    expect(result).toMatchObject({
      action: "archive_project",
      projectId: "proj-legacy",
      changed: false,
    });
    expect(mockProjectUpdate).not.toHaveBeenCalled();
  });

  it("archive sets archivedAt when the project is active", async () => {
    mockSelectLimit.mockResolvedValueOnce([
      { id: "proj-legacy", name: "Legacy Import", archivedAt: null },
    ]);
    mockProjectUpdate.mockResolvedValueOnce({
      id: "proj-legacy",
      name: "Legacy Import",
      archivedAt: new Date("2026-08-02T00:00:00.000Z"),
    });

    const result = await archiveProjectFromOrganizationRecommendation(mockDb, {
      companyId: "co-1",
      recommendation: {
        title: "Archive Legacy Import",
        action: "archive_project",
        targetProjectId: "proj-legacy",
      },
      roomId: "room-1",
      sourceMessageId: "msg-1",
      actorUserId: "user-1",
    });

    expect(result.changed).toBe(true);
    expect(mockProjectUpdate).toHaveBeenCalledWith(
      "proj-legacy",
      expect.objectContaining({ archivedAt: expect.any(Date) }),
    );
  });
});

describe("conference-room-working-context", () => {
  it("round-trips working context on room metadata", () => {
    const metadata = writeWorkingContext(null, {
      projectId: "proj-1",
      setAt: "2026-08-01T12:00:00.000Z",
      sourceMessageId: "msg-1",
    });
    expect(readWorkingContext(metadata)).toEqual({
      projectId: "proj-1",
      setAt: "2026-08-01T12:00:00.000Z",
      sourceMessageId: "msg-1",
    });
  });

  it("treats context as fresh within seven days", () => {
    const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    expect(
      isWorkingContextFresh({
        projectId: "proj-1",
        setAt: recent,
      }),
    ).toBe(true);
  });

  it("expires context after seven days", () => {
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    expect(
      isWorkingContextFresh({
        projectId: "proj-1",
        setAt: stale,
      }),
    ).toBe(false);
  });

  it("uses fresh working context when task recommendation omits projectName", () => {
    const setAt = new Date().toISOString();
    const metadata = writeWorkingContext(null, {
      projectId: "proj-focus",
      setAt,
      sourceMessageId: "msg-org",
    });
    expect(
      resolveProjectIdFromWorkingContext({ projectName: undefined }, metadata),
    ).toBe("proj-focus");
  });

  it("prefers explicit projectName over working context", () => {
    const metadata = writeWorkingContext(null, {
      projectId: "proj-focus",
      setAt: new Date().toISOString(),
    });
    expect(
      resolveProjectIdFromWorkingContext({ projectName: "Other" }, metadata),
    ).toBeNull();
  });
});
