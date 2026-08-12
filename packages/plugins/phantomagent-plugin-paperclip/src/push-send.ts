import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { buildNotificationCopy } from "./push-copy.js";

/**
 * Expo Push API endpoint. Tokens are ExponentPushToken[…] values stored on
 * device records at registration time; Expo fans out to APNs/FCM using the
 * credentials already uploaded to EAS for this project.
 */
export const EXPO_PUSH_SEND_URL = "https://exp.host/--/api/v2/push/send";

export const NOTIFICATION_CATEGORY_KEYS = [
  "info_needed",
  "proposed_work",
  "work_ready",
  "action_confirmation",
  "security_sensitive",
] as const;
export type NotificationCategoryKey = (typeof NOTIFICATION_CATEGORY_KEYS)[number];

/**
 * Must match proxy-mobile `PROXY_SECURE_ACCESS_CATEGORY`. Expo attaches
 * Approve / View action buttons when this id is set on the push message.
 */
/** Must match proxy-mobile `PROXY_SECURE_ACCESS_CATEGORY` (no `:` / `-`). */
export const PROXY_SECURE_ACCESS_CATEGORY_ID = "proxySecureAccess";

/**
 * Must match proxy-mobile `PROXY_PROPOSED_WORK_CATEGORY`. Expo attaches
 * Approve / View action buttons for recommendation_pending.
 */
export const PROXY_PROPOSED_WORK_CATEGORY_ID = "proxyProposedWork";

/**
 * Must match proxy-mobile `PROXY_SECURE_CHANNEL_ID`. Android 8+ heads-up
 * requires a HIGH-importance channel; without this, Expo lands on Default
 * (shade / Notification Center only).
 */
export const PROXY_SECURE_CHANNEL_ID = "proxy_secure_access";

/**
 * Must match proxy-mobile `PROXY_ALERTS_CHANNEL_ID`. Used for Results ready,
 * confirmations, questions, and mentions — same HIGH importance as Access so
 * banners show under Focus / Driving (paired with interruptionLevel).
 */
export const PROXY_ALERTS_CHANNEL_ID = "proxy_alerts";

/** Founder-facing interrupts that must break through Focus the way Access does. */
function withFounderAlertDelivery(
  message: Omit<ExpoPushMessage, "interruptionLevel" | "priority" | "channelId"> &
    Partial<Pick<ExpoPushMessage, "interruptionLevel" | "priority" | "channelId">>,
  channelId: typeof PROXY_SECURE_CHANNEL_ID | typeof PROXY_ALERTS_CHANNEL_ID = PROXY_ALERTS_CHANNEL_ID,
): ExpoPushMessage {
  return {
    ...message,
    sound: message.sound ?? "default",
    priority: "high",
    interruptionLevel: "time-sensitive",
    channelId,
  };
}

export interface DevicePushTarget {
  deviceId: string;
  expoPushToken: string;
  enabled: boolean;
}

export interface NotificationPreferences {
  info_needed: boolean;
  proposed_work: boolean;
  work_ready: boolean;
  action_confirmation: boolean;
  security_sensitive: boolean;
}

export type InteractionPendingPushData = {
  type: "interaction_pending";
  companyId: string;
  interactionId: string;
  issueId: string;
  notificationCategory: NotificationCategoryKey;
  /** Duplicated for clients that only read category from data when backgrounded. */
  categoryId?: string;
};

export type RoomMentionPushData = {
  type: "room_mention";
  companyId: string;
  roomId: string;
  messageId: string;
};

export type RecommendationPendingPushData = {
  type: "recommendation_pending";
  companyId: string;
  roomId: string;
  messageId: string;
  userId: string;
  /** Duplicated for clients that only read category from data when backgrounded. */
  categoryId?: string;
};

export type WorkReadyPushData = {
  type: "work_ready";
  companyId: string;
  roomId: string;
  messageId: string;
  userId: string;
  issueId?: string;
  ownedWorkJobId?: string;
};

export type WorkBlockedPushData = {
  type: "work_blocked";
  companyId: string;
  roomId: string;
  issueId: string;
  userId: string;
};

export type WorkNeedsYouPushData = {
  type: "work_needs_you";
  companyId: string;
  issueId: string;
  userId: string;
  roomId?: string;
};

export type ExpoPushData =
  | InteractionPendingPushData
  | RoomMentionPushData
  | RecommendationPendingPushData
  | WorkReadyPushData
  | WorkBlockedPushData
  | WorkNeedsYouPushData;

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  /** Expo / APNs category — action buttons (security_sensitive / recommendation_pending). */
  categoryId?: string;
  /**
   * iOS interruption level (Expo Push API uses kebab-case).
   * `time-sensitive` shows the system TIME-SENSITIVE badge above the title.
   * Requires the Time Sensitive Notifications entitlement on the app binary.
   */
  interruptionLevel?: "passive" | "active" | "time-sensitive" | "critical";
  sound?: "default";
  priority?: "high" | "normal" | "default";
  /** Android notification channel (must exist on device — Proxy creates HIGH). */
  channelId?: string;
  /**
   * iOS: allow a Notification Service Extension to mutate content before
   * display. Harmless without an NSE; set for security_sensitive in case one
   * is added later for category / interruption repair.
   */
  mutableContent?: boolean;
  data: ExpoPushData;
}

export interface ExpoPushTicket {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error?: string };
}

export type ReadDevices = (companyId: string, userId: string) => Promise<DevicePushTarget[]>;
export type ReadPreferences = (companyId: string, userId: string) => Promise<NotificationPreferences>;
export type IsDeviceRevoked = (companyId: string, deviceId: string) => Promise<boolean>;
export type DisableDevice = (companyId: string, userId: string, deviceId: string) => Promise<void>;
export type ResolveAssigneeUserId = (issueId: string, companyId: string) => Promise<string | null>;
export type ResolvePushCopyContext = (
  companyId: string,
  userId: string,
  issueId: string,
  interactionId: string,
) => Promise<{
  interactionTitle: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  /**
   * `request_confirmation` payload actionType from the pending row —
   * `"browser_takeover"` marks a grant-signing approval whose push body
   * must carry the grant-class line (SEC-DEC-712 / AUTH-PLANE-S1 Stage 6).
   * Optional so existing test doubles keep compiling; absent means unknown.
   */
  actionType?: string | null;
}>;

export interface PushSendDeps {
  readDevices: ReadDevices;
  readPreferences: ReadPreferences;
  isDeviceRevoked: IsDeviceRevoked;
  disableDevice: DisableDevice;
  resolveAssigneeUserId: ResolveAssigneeUserId;
  resolvePushCopyContext: ResolvePushCopyContext;
  /** Injected for tests; production uses ctx.http.fetch. */
  httpFetch: (url: string, init?: RequestInit) => Promise<Response>;
  logWarn: (message: string, meta?: Record<string, unknown>) => void;
}

function isNotificationCategoryKey(value: unknown): value is NotificationCategoryKey {
  return typeof value === "string" && (NOTIFICATION_CATEGORY_KEYS as readonly string[]).includes(value);
}

function parseExpoTickets(body: unknown): ExpoPushTicket[] {
  if (typeof body !== "object" || body === null) return [];
  const data = (body as { data?: unknown }).data;
  if (Array.isArray(data)) return data as ExpoPushTicket[];
  if (data && typeof data === "object") return [data as ExpoPushTicket];
  return [];
}

/**
 * Build the Expo messages for one interaction event. Pure — no I/O.
 * Returns null when the event should be ignored (malformed / no assignee /
 * category disabled / no eligible devices).
 */
export async function planPushMessages(
  event: PluginEvent,
  deps: Pick<
    PushSendDeps,
    | "readDevices"
    | "readPreferences"
    | "isDeviceRevoked"
    | "resolveAssigneeUserId"
    | "resolvePushCopyContext"
    | "logWarn"
  >,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const issueId = typeof event.entityId === "string" ? event.entityId : null;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null || !issueId) {
    deps.logWarn("push-send: ignoring malformed interaction event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const interactionId = typeof record.interactionId === "string" ? record.interactionId : null;
  const category = record.notificationCategory;
  if (!interactionId || !isNotificationCategoryKey(category)) {
    deps.logWarn("push-send: missing interactionId or notificationCategory", { companyId, issueId });
    return null;
  }

  const userId = await deps.resolveAssigneeUserId(issueId, companyId);
  if (!userId) {
    // Agent-only assignment — mobile board-user Approvals + Expo push both skip
    // (XOR: assigneeAgentId clears assigneeUserId). Same gate as listPending.
    deps.logWarn("push-send: skipping — issue has no assigneeUserId", {
      companyId,
      issueId,
      interactionId,
      category,
    });
    return null;
  }

  const preferences = await deps.readPreferences(companyId, userId);
  if (!preferences[category]) {
    deps.logWarn("push-send: skipping — category disabled in preferences", {
      companyId,
      issueId,
      userId,
      interactionId,
      category,
    });
    return null;
  }

  // Prefer event-embedded titles (no extra I/O); fall back to pending list.
  let interactionTitle =
    typeof record.interactionTitle === "string" ? record.interactionTitle : null;
  let issueIdentifier =
    typeof record.identifier === "string"
      ? record.identifier
      : typeof record.issueIdentifier === "string"
        ? record.issueIdentifier
        : null;
  let issueTitle = typeof record.issueTitle === "string" ? record.issueTitle : null;
  // AUTH-PLANE-S1 Stage 6: browser_takeover confirmations at low/medium risk
  // tier arrive as action_confirmation, and only the browser-access route
  // embeds actionType in the event details — resolve it from the pending row
  // otherwise so their push copy carries the grant-class line too.
  // request_checkbox_confirmation can never be browser_takeover (no
  // actionType field on its payload), so skip the extra lookup for it.
  // security_sensitive needs no actionType: its class line is unconditional
  // in buildNotificationCopy.
  let actionType = typeof record.actionType === "string" ? record.actionType : null;
  const interactionKind =
    typeof record.interactionKind === "string" ? record.interactionKind : null;
  const couldBeUntaggedTakeover =
    category === "action_confirmation"
    && actionType === null
    && (interactionKind === null || interactionKind === "request_confirmation");
  if (!interactionTitle || !issueIdentifier || couldBeUntaggedTakeover) {
    try {
      const resolved = await deps.resolvePushCopyContext(companyId, userId, issueId, interactionId);
      interactionTitle = interactionTitle ?? resolved.interactionTitle;
      issueIdentifier = issueIdentifier ?? resolved.issueIdentifier;
      issueTitle = issueTitle ?? resolved.issueTitle;
      actionType = actionType ?? resolved.actionType ?? null;
    } catch (error) {
      deps.logWarn("push-send: failed to resolve copy context", {
        companyId,
        issueId,
        interactionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const copy = buildNotificationCopy(category, {
    interactionTitle,
    issueIdentifier,
    issueTitle,
    actionType,
  });
  const devices = await deps.readDevices(companyId, userId);
  const messages: ExpoPushMessage[] = [];
  const deviceIds: string[] = [];

  for (const device of devices) {
    if (device.enabled === false || !device.expoPushToken) continue;
    if (await deps.isDeviceRevoked(companyId, device.deviceId)) continue;
    const data: InteractionPendingPushData = {
      type: "interaction_pending",
      companyId,
      interactionId,
      issueId,
      notificationCategory: category,
    };
    const isSecure = category === "security_sensitive";
    if (isSecure) {
      data.categoryId = PROXY_SECURE_ACCESS_CATEGORY_ID;
    }
    // All founder approval categories are TIME-SENSITIVE so Driving/Focus
    // cannot silence confirmations the way Access alone used to break through.
    messages.push(
      withFounderAlertDelivery(
        {
          to: device.expoPushToken,
          title: copy.title,
          body: copy.body,
          data,
          ...(isSecure
            ? {
                categoryId: PROXY_SECURE_ACCESS_CATEGORY_ID,
                mutableContent: true,
              }
            : {}),
        },
        isSecure ? PROXY_SECURE_CHANNEL_ID : PROXY_ALERTS_CHANNEL_ID,
      ),
    );
    deviceIds.push(device.deviceId);
  }

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for assignee", {
      companyId,
      issueId,
      userId,
      interactionId,
      category,
      deviceCount: devices.length,
    });
    return null;
  }
  return { userId, messages, deviceIds };
}

/**
 * POST planned messages to Expo and disable devices whose tokens Expo reports
 * as permanently dead (`DeviceNotRegistered`). Never throws — callers log.
 */
export async function sendPlannedPush(
  planned: { userId: string; messages: ExpoPushMessage[]; deviceIds: string[] },
  companyId: string,
  deps: Pick<PushSendDeps, "httpFetch" | "disableDevice" | "logWarn">,
): Promise<void> {
  let response: Response;
  try {
    response = await deps.httpFetch(EXPO_PUSH_SEND_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(planned.messages),
    });
  } catch (error) {
    deps.logWarn("push-send: Expo request failed", {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  if (!response.ok) {
    let detail: string | undefined;
    try {
      detail = (await response.text()).slice(0, 500);
    } catch {
      // ignore
    }
    deps.logWarn("push-send: Expo returned non-OK status", {
      companyId,
      status: response.status,
      detail,
    });
    return;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    deps.logWarn("push-send: Expo response was not JSON", { companyId });
    return;
  }

  const titles = planned.messages.map((m) => m.title);
  deps.logWarn("push-send: Expo accepted", {
    companyId,
    userId: planned.userId,
    messageCount: planned.messages.length,
    titles,
    interruptionLevel: planned.messages[0]?.interruptionLevel ?? null,
  });

  const tickets = parseExpoTickets(body);
  for (let i = 0; i < tickets.length; i += 1) {
    const ticket = tickets[i];
    const deviceId = planned.deviceIds[i];
    if (!ticket || !deviceId) continue;
    if (ticket.status === "error" && ticket.details?.error === "DeviceNotRegistered") {
      try {
        await deps.disableDevice(companyId, planned.userId, deviceId);
      } catch (error) {
        deps.logWarn("push-send: failed to disable stale device", {
          companyId,
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

/**
 * Plan Expo messages for a room @mention. Mentions always notify when the
 * mentioned user has an eligible device (no interaction-category gate).
 */
export async function planRoomMentionPushMessages(
  event: PluginEvent,
  deps: Pick<PushSendDeps, "readDevices" | "isDeviceRevoked" | "logWarn">,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) {
    deps.logWarn("push-send: ignoring malformed room mention event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const roomId = typeof record.roomId === "string" ? record.roomId : null;
  const messageId =
    typeof record.messageId === "string"
      ? record.messageId
      : typeof event.entityId === "string"
        ? event.entityId
        : null;
  const mentionedUserId =
    typeof record.mentionedUserId === "string" ? record.mentionedUserId : null;
  if (!roomId || !messageId || !mentionedUserId) {
    deps.logWarn("push-send: missing room mention fields", { companyId });
    return null;
  }

  const roomTitle =
    typeof record.roomTitle === "string" && record.roomTitle.trim()
      ? record.roomTitle.trim()
      : "a room";
  const snippet =
    typeof record.snippet === "string" && record.snippet.trim()
      ? record.snippet.trim()
      : "You were mentioned";

  const devices = await deps.readDevices(companyId, mentionedUserId);
  const messages: ExpoPushMessage[] = [];
  const deviceIds: string[] = [];
  for (const device of devices) {
    if (device.enabled === false || !device.expoPushToken) continue;
    if (await deps.isDeviceRevoked(companyId, device.deviceId)) continue;
    messages.push(
      withFounderAlertDelivery({
        to: device.expoPushToken,
        title: `Mentioned in ${roomTitle}`,
        body: snippet,
        data: {
          type: "room_mention",
          companyId,
          roomId,
          messageId,
        },
      }),
    );
    deviceIds.push(device.deviceId);
  }

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for room mention", {
      companyId,
      roomId,
      mentionedUserId,
      deviceCount: devices.length,
    });
    return null;
  }
  return { userId: mentionedUserId, messages, deviceIds };
}

/** Full handler used from plugin setup — catch-all so the event bus never sees a throw. */
export async function handleInteractionCreatedPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "issue.thread_interaction.created") return;
    const planned = await planPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function handleRoomMentionCreatedPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "room.mention.created") return;
    const planned = await planRoomMentionPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected room mention handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function titleSnippet(value: unknown, maxLen = 80): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

async function collectEligibleDeviceMessages(
  companyId: string,
  userId: string,
  deps: Pick<PushSendDeps, "readDevices" | "isDeviceRevoked">,
  buildMessage: (expoPushToken: string) => ExpoPushMessage,
): Promise<{ messages: ExpoPushMessage[]; deviceIds: string[]; deviceCount: number }> {
  const devices = await deps.readDevices(companyId, userId);
  const messages: ExpoPushMessage[] = [];
  const deviceIds: string[] = [];
  for (const device of devices) {
    if (device.enabled === false || !device.expoPushToken) continue;
    if (await deps.isDeviceRevoked(companyId, device.deviceId)) continue;
    messages.push(buildMessage(device.expoPushToken));
    deviceIds.push(device.deviceId);
  }
  return { messages, deviceIds, deviceCount: devices.length };
}

/**
 * Plan Expo messages for a conference-room recommendation reminder.
 * Gated by `proposed_work` preference. Approve/View shade via categoryId.
 */
export async function planRecommendationPendingPushMessages(
  event: PluginEvent,
  deps: Pick<PushSendDeps, "readDevices" | "readPreferences" | "isDeviceRevoked" | "logWarn">,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) {
    deps.logWarn("push-send: ignoring malformed recommendation reminder event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const roomId = typeof record.roomId === "string" ? record.roomId : null;
  const messageId =
    typeof record.messageId === "string"
      ? record.messageId
      : typeof event.entityId === "string"
        ? event.entityId
        : null;
  const userId = typeof record.userId === "string" ? record.userId : null;
  if (!roomId || !messageId || !userId) {
    deps.logWarn("push-send: missing recommendation reminder fields", { companyId });
    return null;
  }

  const preferences = await deps.readPreferences(companyId, userId);
  if (!preferences.proposed_work) {
    return null;
  }

  const snippet = titleSnippet(record.title);
  const body = snippet
    ? `Proxy is ready to start: ${snippet}`
    : "Proxy is ready to start.";

  const { messages, deviceIds, deviceCount } = await collectEligibleDeviceMessages(
    companyId,
    userId,
    deps,
    (expoPushToken) => {
      const data: RecommendationPendingPushData = {
        type: "recommendation_pending",
        companyId,
        roomId,
        messageId,
        userId,
        categoryId: PROXY_PROPOSED_WORK_CATEGORY_ID,
      };
      return withFounderAlertDelivery({
        to: expoPushToken,
        title: "Approval needed",
        body,
        categoryId: PROXY_PROPOSED_WORK_CATEGORY_ID,
        data,
      });
    },
  );

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for recommendation reminder", {
      companyId,
      roomId,
      userId,
      deviceCount,
    });
    return null;
  }
  return { userId, messages, deviceIds };
}

/**
 * Plan Expo messages when conference-room work is ready.
 * Issue-backed results respect `work_ready`. Owned-work investigations
 * ("I'll get back to you") always notify — that promise is the notify contract.
 */
export async function planWorkReadyPushMessages(
  event: PluginEvent,
  deps: Pick<PushSendDeps, "readDevices" | "readPreferences" | "isDeviceRevoked" | "logWarn">,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) {
    deps.logWarn("push-send: ignoring malformed work.ready event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const roomId = typeof record.roomId === "string" ? record.roomId : null;
  const messageId =
    typeof record.messageId === "string"
      ? record.messageId
      : typeof event.entityId === "string"
        ? event.entityId
        : null;
  const issueId = typeof record.issueId === "string" ? record.issueId : null;
  const ownedWorkJobId =
    typeof record.ownedWorkJobId === "string" ? record.ownedWorkJobId : null;
  const userId = typeof record.userId === "string" ? record.userId : null;
  if (!roomId || !messageId || !userId) {
    deps.logWarn("push-send: missing work.ready fields", { companyId });
    return null;
  }
  if (!issueId && !ownedWorkJobId) {
    deps.logWarn("push-send: work.ready requires issueId or ownedWorkJobId", { companyId });
    return null;
  }

  // Knowledge upkeep (Wiki Maintainer / index routines) must not heads-up.
  // Prefer not emitting conference_room.work.ready; this is the push-send net.
  const assigneeAgentName =
    typeof record.assigneeAgentName === "string" ? record.assigneeAgentName : "";
  const workTitle = typeof record.title === "string" ? record.title : "";
  const recommendationTitle =
    typeof record.recommendationTitle === "string" ? record.recommendationTitle : "";
  if (
    /wiki\s*maintainer/i.test(assigneeAgentName) ||
    /index-refresh|nightly-wiki-lint|cursor-window-processing|refresh\s+llm\s+wiki|llm\s+wiki\s+index|wiki\s+index\s+refresh/i.test(
      `${workTitle}\n${recommendationTitle}`,
    )
  ) {
    return null;
  }

  // Owned investigation follow-ups always attempt push. Issue-backed results
  // still honor the Results ready preference.
  if (!ownedWorkJobId) {
    const preferences = await deps.readPreferences(companyId, userId);
    if (!preferences.work_ready) {
      return null;
    }
  }

  const answerSnippet = titleSnippet(record.answerSnippet, 120);
  const body = answerSnippet ?? "Open Proxy for the answer.";

  const { messages, deviceIds, deviceCount } = await collectEligibleDeviceMessages(
    companyId,
    userId,
    deps,
    (expoPushToken) => {
      const data: WorkReadyPushData = {
        type: "work_ready",
        companyId,
        roomId,
        messageId,
        userId,
        ...(issueId ? { issueId } : {}),
        ...(ownedWorkJobId ? { ownedWorkJobId } : {}),
      };
      return withFounderAlertDelivery({
        to: expoPushToken,
        title: "Proxy has an update",
        body,
        data,
      });
    },
  );

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for work.ready", {
      companyId,
      roomId,
      issueId,
      ownedWorkJobId,
      userId,
      deviceCount,
    });
    return null;
  }
  return { userId, messages, deviceIds };
}

/**
 * Plan Expo messages when conference-room work needs the founder.
 * Gated by `info_needed` preference.
 */
export async function planWorkNeedsYouPushMessages(
  event: PluginEvent,
  deps: Pick<PushSendDeps, "readDevices" | "readPreferences" | "isDeviceRevoked" | "logWarn">,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) {
    deps.logWarn("push-send: ignoring malformed work.needs_you event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const issueId =
    typeof record.issueId === "string"
      ? record.issueId
      : typeof event.entityId === "string"
        ? event.entityId
        : null;
  const userId = typeof record.userId === "string" ? record.userId : null;
  if (!issueId || !userId) {
    deps.logWarn("push-send: missing work.needs_you fields", { companyId });
    return null;
  }

  const preferences = await deps.readPreferences(companyId, userId);
  if (!preferences.info_needed) {
    return null;
  }

  const roomId = typeof record.roomId === "string" ? record.roomId : null;
  const snippet = titleSnippet(record.title);
  const body = snippet ?? "Open Proxy to unblock this work.";

  const { messages, deviceIds, deviceCount } = await collectEligibleDeviceMessages(
    companyId,
    userId,
    deps,
    (expoPushToken) => {
      const data: WorkNeedsYouPushData = {
        type: "work_needs_you",
        companyId,
        issueId,
        userId,
        ...(roomId ? { roomId } : {}),
      };
      return withFounderAlertDelivery({
        to: expoPushToken,
        title: "Proxy needs you",
        body,
        data,
      });
    },
  );

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for work.needs_you", {
      companyId,
      issueId,
      userId,
      deviceCount,
    });
    return null;
  }
  return { userId, messages, deviceIds };
}

export async function handleRecommendationReminderPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "conference_room.recommendation.reminder") return;
    const planned = await planRecommendationPendingPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected recommendation reminder handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function handleWorkReadyPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "conference_room.work.ready") return;
    const planned = await planWorkReadyPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected work.ready handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Plan Expo messages when delegated work hits a durable blocker.
 * Doctrine: blocked IS a result, so this honors the same Results-ready
 * preference as work.ready. Explicitly NOT an approval — the push carries
 * no interaction and demands no decision; it announces that Proxy has the
 * story when the founder is ready. Copy speaks the server-derived subject,
 * never raw titles and never worker-authored text (lock-screen surface).
 */
export async function planWorkBlockedPushMessages(
  event: PluginEvent,
  deps: Pick<PushSendDeps, "readDevices" | "readPreferences" | "isDeviceRevoked" | "logWarn">,
): Promise<{ userId: string; messages: ExpoPushMessage[]; deviceIds: string[] } | null> {
  const companyId = event.companyId;
  const payload = event.payload;
  if (typeof payload !== "object" || payload === null) {
    deps.logWarn("push-send: ignoring malformed work.blocked event", { companyId });
    return null;
  }
  const record = payload as Record<string, unknown>;
  const roomId = typeof record.roomId === "string" ? record.roomId : null;
  const issueId = typeof record.issueId === "string" ? record.issueId : null;
  const userId = typeof record.userId === "string" ? record.userId : null;
  if (!roomId || !issueId || !userId) {
    deps.logWarn("push-send: missing work.blocked fields", { companyId });
    return null;
  }

  // Knowledge upkeep must not heads-up, same net as work.ready.
  const assigneeAgentName =
    typeof record.assigneeAgentName === "string" ? record.assigneeAgentName : "";
  const workTitle = typeof record.title === "string" ? record.title : "";
  if (
    /wiki\s*maintainer/i.test(assigneeAgentName) ||
    /index-refresh|nightly-wiki-lint|cursor-window-processing|refresh\s+llm\s+wiki|llm\s+wiki\s+index|wiki\s+index\s+refresh/i.test(
      workTitle,
    )
  ) {
    return null;
  }

  const preferences = await deps.readPreferences(companyId, userId);
  if (!preferences.work_ready) {
    return null;
  }

  const workSubject =
    typeof record.workSubject === "string" && record.workSubject.trim()
      ? record.workSubject.trim()
      : "delegated work";
  const who = assigneeAgentName || "A worker";
  const body = `${who} hit a blocker on ${workSubject}. I have the details when you're ready.`;

  const { messages, deviceIds, deviceCount } = await collectEligibleDeviceMessages(
    companyId,
    userId,
    deps,
    (expoPushToken) => {
      const data: WorkBlockedPushData = {
        type: "work_blocked",
        companyId,
        roomId,
        issueId,
        userId,
      };
      return withFounderAlertDelivery({
        to: expoPushToken,
        title: "Proxy has an update",
        body,
        data,
      });
    },
  );

  if (messages.length === 0) {
    deps.logWarn("push-send: no eligible devices for work.blocked", {
      companyId,
      roomId,
      issueId,
      userId,
      deviceCount,
    });
    return null;
  }
  return { userId, messages, deviceIds };
}

export async function handleWorkBlockedPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "conference_room.work.blocked") return;
    const planned = await planWorkBlockedPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected work.blocked handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function handleWorkNeedsYouPush(
  event: PluginEvent,
  deps: PushSendDeps,
): Promise<void> {
  try {
    if (event.eventType !== "conference_room.work.needs_you") return;
    const planned = await planWorkNeedsYouPushMessages(event, deps);
    if (!planned) return;
    await sendPlannedPush(planned, event.companyId, deps);
  } catch (error) {
    deps.logWarn("push-send: unexpected work.needs_you handler failure", {
      companyId: event.companyId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Wire production deps from PluginContext + the worker's device helpers. */
export function pushSendDepsFromContext(
  ctx: PluginContext,
  helpers: {
    readDevices: ReadDevices;
    readPreferences: ReadPreferences;
    isDeviceRevoked: IsDeviceRevoked;
    disableDevice: DisableDevice;
  },
): PushSendDeps {
  return {
    ...helpers,
    async resolveAssigneeUserId(issueId, companyId) {
      const issue = await ctx.issues.get(issueId, companyId);
      return issue?.assigneeUserId ?? null;
    },
    async resolvePushCopyContext(companyId, userId, issueId, interactionId) {
      const [issue, pending] = await Promise.all([
        ctx.issues.get(issueId, companyId),
        ctx.issues.listPendingInteractions(companyId, { assigneeUserId: userId }),
      ]);
      const interaction = pending.find((row) => row.id === interactionId) ?? null;
      return {
        interactionTitle: interaction?.title ?? null,
        issueIdentifier: issue?.identifier ?? interaction?.issueIdentifier ?? null,
        issueTitle: issue?.title ?? interaction?.issueTitle ?? null,
        actionType:
          interaction?.kind === "request_confirmation"
            ? interaction.payload.actionType ?? null
            : null,
      };
    },
    httpFetch: (url, init) => ctx.http.fetch(url, init),
    logWarn: (message, meta) => {
      ctx.logger.warn(message, meta);
    },
  };
}
