import { describe, expect, it } from "vitest";
import {
  isWorkingContextFresh,
  readWorkingContext,
  resolveProjectIdFromWorkingContext,
  writeWorkingContext,
} from "../services/conference-room-working-context.js";
import { formatOrganizationChangeReceiptBody } from "../services/organization-change-from-recommendation.js";

describe("formatOrganizationChangeReceiptBody", () => {
  it("names the project in the receipt", () => {
    expect(formatOrganizationChangeReceiptBody({ projectName: "Phantom Agent" })).toBe(
      "Done — **Phantom Agent** is set up. I'll keep related work there.",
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
