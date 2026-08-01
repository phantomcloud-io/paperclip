import type { ConferenceRoomSpeakerTriggerKind } from "./conference-room-speaker-gate.js";

export type FacilitatorAccessibleRoom = {
  id: string;
  title: string;
  projectId: string | null;
};

export type FacilitatorRoomMessageSummary = {
  id: string;
  authorType: string;
  authorLabel: string;
  body: string;
  createdAt: string;
};

export type FacilitatorListAccessibleRoomsAction = {
  action: "list_accessible_rooms";
};

export type FacilitatorReadRoomMessagesAction = {
  action: "read_room_messages";
  roomId?: string;
  roomTitle?: string;
  limit?: number;
};

export type FacilitatorPostRoomMessageAction = {
  action: "post_room_message";
  roomId?: string;
  roomTitle?: string;
  body: string;
};

export type FacilitatorAction =
  | FacilitatorListAccessibleRoomsAction
  | FacilitatorReadRoomMessagesAction
  | FacilitatorPostRoomMessageAction;

export type FacilitatorActionExecutionResult =
  | { action: "list_accessible_rooms"; rooms: FacilitatorAccessibleRoom[] }
  | { action: "read_room_messages"; roomId: string; roomTitle: string; messages: FacilitatorRoomMessageSummary[] }
  | { action: "post_room_message"; roomId: string; roomTitle: string; messageId: string; body: string }
  | { action: FacilitatorAction["action"]; error: string };

/** Metadata for user-authorized Proxy posts into another room. */
export type ProxyActOnBehalfMessageMetadata = {
  onBehalfOfUserId: string;
  humanAuthorized: true;
  speakerTriggerKind: "human_message";
  proxyActOnBehalf: true;
  sourceRoomId: string;
};

const FACILITATOR_ACTIONS_BLOCK_RE = /%%ACTIONS%%([\s\S]*?)%%\/ACTIONS%%/i;

export function parseFacilitatorActions(response: string): {
  cleanedBody: string;
  actions: FacilitatorAction[];
} {
  const match = FACILITATOR_ACTIONS_BLOCK_RE.exec(response);
  if (!match) {
    return { cleanedBody: response.trim(), actions: [] };
  }

  const cleanedBody = response.replace(FACILITATOR_ACTIONS_BLOCK_RE, "").trim();
  const raw = match[1]?.trim() ?? "";
  if (!raw) {
    return { cleanedBody, actions: [] };
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return { cleanedBody, actions: [] };
    }
    const actions: FacilitatorAction[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const action = typeof row.action === "string" ? row.action : "";
      if (action === "list_accessible_rooms") {
        actions.push({ action });
        continue;
      }
      if (action === "read_room_messages") {
        actions.push({
          action,
          roomId: typeof row.roomId === "string" ? row.roomId.trim() : undefined,
          roomTitle: typeof row.roomTitle === "string" ? row.roomTitle.trim() : undefined,
          limit: typeof row.limit === "number" ? row.limit : undefined,
        });
        continue;
      }
      if (action === "post_room_message") {
        const body = typeof row.body === "string" ? row.body.trim() : "";
        if (!body) continue;
        actions.push({
          action,
          roomId: typeof row.roomId === "string" ? row.roomId.trim() : undefined,
          roomTitle: typeof row.roomTitle === "string" ? row.roomTitle.trim() : undefined,
          body,
        });
      }
    }
    return { cleanedBody, actions };
  } catch {
    return { cleanedBody, actions: [] };
  }
}

export function formatAccessibleRoomsForPrompt(rooms: ReadonlyArray<FacilitatorAccessibleRoom>): string {
  if (rooms.length === 0) {
    return "Accessible rooms for this user: none besides this private thread.";
  }
  const lines = rooms.map(
    (room) =>
      `- id: ${room.id} | title: ${room.title}${room.projectId ? ` | projectId: ${room.projectId}` : ""}`,
  );
  return ["Accessible rooms for this user (same authz as Chat rail):", ...lines].join("\n");
}

export function formatFacilitatorActionResultsForPrompt(
  results: ReadonlyArray<FacilitatorActionExecutionResult>,
): string {
  const sections: string[] = [];
  for (const result of results) {
    if ("error" in result) {
      sections.push(`Action ${result.action} failed: ${result.error}`);
      continue;
    }
    if (result.action === "list_accessible_rooms") {
      sections.push(formatAccessibleRoomsForPrompt(result.rooms));
      continue;
    }
    if (result.action === "read_room_messages") {
      const messageLines =
        result.messages.length === 0
          ? ["(no recent messages)"]
          : result.messages.map(
              (message) =>
                `- [${message.createdAt}] ${message.authorLabel}: ${message.body.replace(/\s+/g, " ").trim()}`,
            );
      sections.push(
        [`Recent messages in "${result.roomTitle}" (${result.roomId}):`, ...messageLines].join("\n"),
      );
      continue;
    }
    if (result.action === "post_room_message") {
      sections.push(
        `Posted to "${result.roomTitle}" (${result.roomId}) as the user authorized: "${result.body}"`,
      );
    }
  }
  return sections.join("\n\n");
}

export function buildProxyActOnBehalfMessageMetadata(input: {
  onBehalfOfUserId: string;
  sourceRoomId: string;
}): ProxyActOnBehalfMessageMetadata {
  return {
    onBehalfOfUserId: input.onBehalfOfUserId,
    humanAuthorized: true,
    speakerTriggerKind: "human_message",
    proxyActOnBehalf: true,
    sourceRoomId: input.sourceRoomId,
  };
}

export function readProxyActOnBehalfMessageMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ProxyActOnBehalfMessageMetadata | null {
  if (!metadata || metadata.proxyActOnBehalf !== true) return null;
  const onBehalfOfUserId =
    typeof metadata.onBehalfOfUserId === "string" ? metadata.onBehalfOfUserId.trim() : "";
  const sourceRoomId = typeof metadata.sourceRoomId === "string" ? metadata.sourceRoomId.trim() : "";
  if (!onBehalfOfUserId || !sourceRoomId) return null;
  return {
    onBehalfOfUserId,
    sourceRoomId,
    humanAuthorized: true,
    speakerTriggerKind: "human_message",
    proxyActOnBehalf: true,
  };
}

/** Speaker-gate hook: Proxy-on-behalf posts count as human-authorized. */
export function resolveRoomMessageSpeakerTriggerKind(
  metadata: Record<string, unknown> | null | undefined,
): ConferenceRoomSpeakerTriggerKind | null {
  const onBehalf = readProxyActOnBehalfMessageMetadata(metadata);
  if (onBehalf) return onBehalf.speakerTriggerKind;
  if (metadata?.humanAuthorized === true) {
    const kind = metadata.speakerTriggerKind;
    if (kind === "human_message" || kind === "agent_chain" || kind === "system") {
      return kind;
    }
    return "human_message";
  }
  return null;
}

export function buildActOnBehalfPromptSection(): string {
  return [
    "Act on behalf (private Proxy thread only):",
    "- The human may ask about other rooms or ask you to update another room while staying here.",
    "- Use server-side actions — append ONE %%ACTIONS%% JSON array block (stripped before display):",
    "  %%ACTIONS%%",
    '  [{"action":"read_room_messages","roomTitle":"Launch","limit":20}]',
    "  %%/ACTIONS%%",
    "- Actions (only rooms the human can access — never cross-tenant):",
    '  - list_accessible_rooms — refresh the room catalog',
    '  - read_room_messages — roomId or roomTitle, optional limit (default 20, max 40)',
    '  - post_room_message — roomId or roomTitle, body (user-authorized update; post as them)',
    "- After read/list actions, summarize findings in this private thread — do not dump raw transcripts.",
    "- After post_room_message, confirm briefly what you sent and where.",
    "- Never claim you posted or read unless the action block is present for writes; reads may use the catalog above.",
    "- Do not tell the human to open another room to do what you can do here.",
  ].join("\n");
}
