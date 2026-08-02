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
 * Must match proxy-mobile `PROXY_SECURE_CHANNEL_ID`. Android 8+ heads-up
 * requires a HIGH-importance channel; without this, Expo lands on Default
 * (shade / Notification Center only).
 */
export const PROXY_SECURE_CHANNEL_ID = "proxy_secure_access";

export interface DevicePushTarget {
  deviceId: string;
  expoPushToken: string;
  enabled: boolean;
}

export interface NotificationPreferences {
  info_needed: boolean;
  proposed_work: boolean;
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

export interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  /** Expo / APNs category — action buttons. Only set for security_sensitive. */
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
  data: InteractionPendingPushData | RoomMentionPushData;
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
    // Agent-only assignment — mobile board-user approvals don't apply.
    return null;
  }

  const preferences = await deps.readPreferences(companyId, userId);
  if (!preferences[category]) {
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
  if (!interactionTitle || !issueIdentifier) {
    try {
      const resolved = await deps.resolvePushCopyContext(companyId, userId, issueId, interactionId);
      interactionTitle = interactionTitle ?? resolved.interactionTitle;
      issueIdentifier = issueIdentifier ?? resolved.issueIdentifier;
      issueTitle = issueTitle ?? resolved.issueTitle;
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
    const message: ExpoPushMessage = {
      to: device.expoPushToken,
      title: copy.title,
      body: copy.body,
      sound: "default",
      priority: category === "security_sensitive" ? "high" : "default",
      data,
    };
    // Shade actions (Approve / View) + TIME-SENSITIVE / Android heads-up — access only.
    if (category === "security_sensitive") {
      message.categoryId = PROXY_SECURE_ACCESS_CATEGORY_ID;
      data.categoryId = PROXY_SECURE_ACCESS_CATEGORY_ID;
      message.interruptionLevel = "time-sensitive";
      message.channelId = PROXY_SECURE_CHANNEL_ID;
      message.mutableContent = true;
    }
    messages.push(message);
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
    messages.push({
      to: device.expoPushToken,
      title: `Mentioned in ${roomTitle}`,
      body: snippet,
      sound: "default",
      priority: "high",
      data: {
        type: "room_mention",
        companyId,
        roomId,
        messageId,
      },
    });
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
      };
    },
    httpFetch: (url, init) => ctx.http.fetch(url, init),
    logWarn: (message, meta) => {
      ctx.logger.warn(message, meta);
    },
  };
}
