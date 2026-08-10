import { describe, expect, it, beforeEach } from "vitest";
import {
  clearPreparedSessionOpenStoreForTests,
  computeSessionOpenSnapshotVersion,
  getLatestPreparedForPrincipal,
  getPreparedSessionOpen,
  hashSessionOpenText,
  invalidatePreparedForRoom,
  isPrepareRateLimited,
  markPreparedConsumed,
  PREPARE_MIN_INTERVAL_MS,
  PREPARE_TTL_MS,
  putPreparedSessionOpen,
} from "../services/session-open-prepared-store.js";
import type { SessionOpenBrief } from "../services/conference-room-session-open.js";

function brief(
  body: string,
  greetingKind: SessionOpenBrief["greetingKind"] = "session_open",
): SessionOpenBrief {
  return {
    body,
    voiceDisposition: "listen",
    greetingKind,
    hideInTranscript: true,
    usedSignals: {
      hasName: false,
      hasWorkingContext: false,
      openInvestigationCount: 0,
      recentlyCompletedInvestigationCount: 0,
      openTaskCount: 0,
      pendingApprovalsCount: null,
    },
  };
}

describe("session-open-prepared-store", () => {
  beforeEach(() => clearPreparedSessionOpenStoreForTests());

  it("stores prepare without consuming and without side-effect flags", () => {
    const b = brief("What are we working on today?");
    const record = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: b,
      snapshotVersion: "snap-a",
      channel: "voice",
    });
    expect(record.textHash).toBe(hashSessionOpenText(b.body));
    expect(getPreparedSessionOpen(record.briefingId)?.consumedAt).toBeUndefined();
    expect(getPreparedSessionOpen(record.briefingId)?.committedMessageId).toBeUndefined();
  });

  it("replaces prior unconsumed prepare for same room+principal", () => {
    const first = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("Old"),
      snapshotVersion: "snap-old",
      channel: "voice",
    });
    const second = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("New"),
      snapshotVersion: "snap-new",
      channel: "voice",
    });
    expect(getPreparedSessionOpen(first.briefingId)).toBeUndefined();
    expect(getLatestPreparedForPrincipal("r1", "u1")?.briefingId).toBe(second.briefingId);
    expect(second.text).toBe("New");
  });

  it("marks consumed for commit idempotency payload", () => {
    const record = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("Hello"),
      snapshotVersion: "snap-a",
      channel: "voice",
    });
    markPreparedConsumed(record.briefingId, {
      messageId: "m1",
      text: "Hello",
      textHash: hashSessionOpenText("Hello"),
      greetingKind: "session_open",
      outcome: "prepared",
    });
    const again = getPreparedSessionOpen(record.briefingId);
    expect(again?.committedMessageId).toBe("m1");
    expect(again?.committedOutcome).toBe("prepared");
    expect(again?.consumedAt).toBeTypeOf("number");
  });

  it("invalidates unconsumed prepare on room chat / world writes", () => {
    const record = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("Hello"),
      snapshotVersion: "snap-a",
      channel: "voice",
    });
    invalidatePreparedForRoom("r1");
    expect(getPreparedSessionOpen(record.briefingId)).toBeUndefined();
  });

  it("keeps consumed records when invalidating the room", () => {
    const record = putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("Hello"),
      snapshotVersion: "snap-a",
      channel: "voice",
    });
    markPreparedConsumed(record.briefingId, {
      messageId: "m1",
      text: "Hello",
      textHash: hashSessionOpenText("Hello"),
      greetingKind: "session_open",
      outcome: "prepared",
    });
    invalidatePreparedForRoom("r1");
    expect(getPreparedSessionOpen(record.briefingId)?.committedMessageId).toBe("m1");
  });

  it("rate-limits rapid prepare for the same principal", () => {
    const now = 1_000_000;
    putPreparedSessionOpen({
      companyId: "c1",
      roomId: "r1",
      principalId: "u1",
      brief: brief("Hello"),
      snapshotVersion: "snap-a",
      channel: "voice",
      now,
    });
    expect(isPrepareRateLimited("r1", "u1", now + PREPARE_MIN_INTERVAL_MS - 1)).toBe(true);
    expect(isPrepareRateLimited("r1", "u1", now + PREPARE_MIN_INTERVAL_MS)).toBe(false);
  });

  it("exposes 45s TTL constant for mobile latch alignment", () => {
    expect(PREPARE_TTL_MS).toBe(45_000);
  });

  it("snapshot version changes when body or greeting kind changes", () => {
    const a = computeSessionOpenSnapshotVersion({
      greetingKind: "session_open",
      brief: brief("A"),
      firstUseIntroDelivered: true,
      unansweredGreeting: false,
    });
    const b = computeSessionOpenSnapshotVersion({
      greetingKind: "session_open",
      brief: brief("B"),
      firstUseIntroDelivered: true,
      unansweredGreeting: false,
    });
    const c = computeSessionOpenSnapshotVersion({
      greetingKind: "soft_reopen",
      brief: brief("A", "soft_reopen"),
      firstUseIntroDelivered: true,
      unansweredGreeting: true,
    });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });
});
