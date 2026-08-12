import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { planWorkReadyPushMessages } from "../src/push-send.js";

const companyId = randomUUID();
const roomId = randomUUID();
const messageId = randomUUID();
const userId = randomUUID();
const ownedWorkJobId = randomUUID();
const issueId = randomUUID();

function workReadyEvent(payload: Record<string, unknown>): PluginEvent {
  return {
    companyId,
    eventType: "conference_room.work.ready",
    entityId: messageId,
    payload,
  } as PluginEvent;
}

function mockDeps(overrides: Partial<Parameters<typeof planWorkReadyPushMessages>[1]> = {}) {
  return {
    readDevices: vi.fn(async () => [
      { deviceId: "device-1", expoPushToken: "ExponentPushToken[abc]", enabled: true },
    ]),
    readPreferences: vi.fn(async () => ({
      info_needed: true,
      proposed_work: true,
      work_ready: true,
      action_confirmation: true,
      security_sensitive: true,
    })),
    isDeviceRevoked: vi.fn(async () => false),
    logWarn: vi.fn(),
    ...overrides,
  };
}

describe("planWorkReadyPushMessages", () => {
  it("plans owned-work pushes with answerSnippet body and ownedWorkJobId data", async () => {
    const planned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        ownedWorkJobId,
        answerSnippet: "We chose Acme Cloud in March.",
      }),
      mockDeps(),
    );

    expect(planned).not.toBeNull();
    expect(planned?.messages).toHaveLength(1);
    expect(planned?.messages[0]?.body).toBe("We chose Acme Cloud in March.");
    expect(planned?.messages[0]?.title).toBe("Proxy has an update");
    expect(planned?.messages[0]?.priority).toBe("high");
    expect(planned?.messages[0]?.interruptionLevel).toBe("time-sensitive");
    expect(planned?.messages[0]?.channelId).toBe("proxy_alerts");
    expect(planned?.messages[0]?.data).toEqual({
      type: "work_ready",
      companyId,
      roomId,
      messageId,
      userId,
      ownedWorkJobId,
    });
  });

  it("still plans issue-backed work.ready pushes", async () => {
    const planned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        issueId,
      }),
      mockDeps(),
    );

    expect(planned).not.toBeNull();
    expect(planned?.messages[0]?.data).toEqual({
      type: "work_ready",
      companyId,
      roomId,
      messageId,
      userId,
      issueId,
    });
    expect(planned?.messages[0]?.body).toBe("Open Proxy for the answer.");
  });

  it("skips Wiki Maintainer / index-refresh work.ready pushes", async () => {
    const wikiPlanned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        issueId,
        assigneeAgentName: "Wiki Maintainer",
        title: "Capture decision: pricing",
      }),
      mockDeps(),
    );
    expect(wikiPlanned).toBeNull();

    const indexPlanned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        issueId,
        title: "index-refresh completed",
      }),
      mockDeps(),
    );
    expect(indexPlanned).toBeNull();
  });

  it("rejects events missing both issueId and ownedWorkJobId", async () => {
    const deps = mockDeps();
    const planned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
      }),
      deps,
    );

    expect(planned).toBeNull();
    expect(deps.logWarn).toHaveBeenCalledWith(
      "push-send: work.ready requires issueId or ownedWorkJobId",
      { companyId },
    );
  });

  it("notifies owned-work investigations even when work_ready preference is off", async () => {
    const planned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        ownedWorkJobId,
        answerSnippet: "Found it in the wiki.",
      }),
      mockDeps({
        readPreferences: vi.fn(async () => ({
          info_needed: true,
          proposed_work: true,
          work_ready: false,
          action_confirmation: true,
          security_sensitive: true,
        })),
      }),
    );

    expect(planned).not.toBeNull();
    expect(planned?.messages).toHaveLength(1);
    expect(planned?.messages[0]?.title).toBe("Proxy has an update");
  });

  it("still gates issue-backed work.ready on the work_ready preference", async () => {
    const planned = await planWorkReadyPushMessages(
      workReadyEvent({
        roomId,
        messageId,
        userId,
        issueId,
      }),
      mockDeps({
        readPreferences: vi.fn(async () => ({
          info_needed: true,
          proposed_work: true,
          work_ready: false,
          action_confirmation: true,
          security_sensitive: true,
        })),
      }),
    );

    expect(planned).toBeNull();
  });
});
