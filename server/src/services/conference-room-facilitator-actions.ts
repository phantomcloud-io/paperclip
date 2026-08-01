import type { Db } from "@paperclipai/db";
import {
  buildProxyActOnBehalfMessageMetadata,
  formatFacilitatorActionResultsForPrompt,
  parseFacilitatorActions,
  type FacilitatorAccessibleRoom,
  type FacilitatorAction,
  type FacilitatorActionExecutionResult,
  type FacilitatorRoomMessageSummary,
} from "@paperclipai/shared";
import type { conferenceRoomService } from "./conference-rooms.js";
import {
  resolveRoomTranscriptSpeakerLabel,
  type RoomMessageForFacilitator,
} from "./conference-room-facilitator-stream.js";
import { streamBoardChatLlm, type StreamBoardChatLlmInput } from "./board-chat-llm-stream.js";
import { stripFacilitatorActionSignals } from "@paperclipai/shared";

type ConferenceRoomService = ReturnType<typeof conferenceRoomService>;

type BoardActor = {
  actorType: "user";
  actorId: string;
  userId: string;
  agentId: null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
};

function normalizeRoomTitle(title: string): string {
  return title.trim().toLowerCase();
}

function resolveTargetRoom(
  action: Pick<FacilitatorAction & { roomId?: string; roomTitle?: string }, "roomId" | "roomTitle">,
  accessibleRooms: ReadonlyArray<FacilitatorAccessibleRoom>,
  sourceRoomId: string,
): FacilitatorAccessibleRoom | null {
  if (action.roomId) {
    const byId = accessibleRooms.find((room) => room.id === action.roomId);
    if (byId && byId.id !== sourceRoomId) return byId;
    return byId ?? null;
  }
  if (action.roomTitle) {
    const wanted = normalizeRoomTitle(action.roomTitle);
    const matches = accessibleRooms.filter(
      (room) => normalizeRoomTitle(room.title) === wanted && room.id !== sourceRoomId,
    );
    if (matches.length === 1) return matches[0]!;
    const partial = accessibleRooms.filter(
      (room) =>
        room.id !== sourceRoomId &&
        normalizeRoomTitle(room.title).includes(wanted),
    );
    if (partial.length === 1) return partial[0]!;
  }
  return null;
}

export async function listAccessibleRoomsForActor(
  service: ConferenceRoomService,
  companyId: string,
  actor: BoardActor,
): Promise<FacilitatorAccessibleRoom[]> {
  const rooms = await service.listRooms(companyId, actor);
  return rooms.map((room) => ({
    id: room.id,
    title: room.title,
    projectId: room.projectId ?? null,
  }));
}

type RoomMessageRow = RoomMessageForFacilitator & {
  id: string;
  createdAt?: Date | string;
};

async function summarizeMessages(
  db: Db,
  messages: RoomMessageRow[],
  loadUserLabels: (messages: RoomMessageForFacilitator[]) => Promise<Map<string, string>>,
): Promise<FacilitatorRoomMessageSummary[]> {
  const userLabels = await loadUserLabels(messages);
  return messages.map((message) => ({
    id: message.id,
    authorType: message.authorType,
    authorLabel: resolveRoomTranscriptSpeakerLabel(message, userLabels),
    body: message.body,
    createdAt:
      typeof message.createdAt === "string"
        ? message.createdAt
        : (message.createdAt?.toISOString() ?? ""),
  }));
}

export async function executeFacilitatorActions(input: {
  db: Db;
  service: ConferenceRoomService;
  companyId: string;
  sourceRoomId: string;
  actor: BoardActor;
  actions: ReadonlyArray<FacilitatorAction>;
  accessibleRooms: ReadonlyArray<FacilitatorAccessibleRoom>;
  loadUserLabels: (messages: RoomMessageForFacilitator[]) => Promise<Map<string, string>>;
}): Promise<FacilitatorActionExecutionResult[]> {
  const results: FacilitatorActionExecutionResult[] = [];

  for (const action of input.actions) {
    if (action.action === "list_accessible_rooms") {
      try {
        const rooms = await listAccessibleRoomsForActor(
          input.service,
          input.companyId,
          input.actor,
        );
        results.push({ action: "list_accessible_rooms", rooms });
      } catch (err) {
        results.push({
          action: "list_accessible_rooms",
          error: err instanceof Error ? err.message : "list_accessible_rooms failed",
        });
      }
      continue;
    }

    const target = resolveTargetRoom(action, input.accessibleRooms, input.sourceRoomId);
    if (!target) {
      results.push({
        action: action.action,
        error: "Target room not found or not accessible",
      });
      continue;
    }

    if (action.action === "read_room_messages") {
      try {
        const limit = Math.min(Math.max(action.limit ?? 20, 1), 40);
        const messages = await input.service.listMessages(target.id, input.actor, limit);
        const summaries = await summarizeMessages(input.db, messages, input.loadUserLabels);
        results.push({
          action: "read_room_messages",
          roomId: target.id,
          roomTitle: target.title,
          messages: summaries,
        });
      } catch (err) {
        results.push({
          action: "read_room_messages",
          error: err instanceof Error ? err.message : "read_room_messages failed",
        });
      }
      continue;
    }

    if (action.action === "post_room_message") {
      if (!input.actor.userId) {
        results.push({ action: "post_room_message", error: "Board user required" });
        continue;
      }
      try {
        const message = await input.service.postMessageOnBehalf(
          target.id,
          { body: action.body },
          input.actor,
          {
            onBehalfOfUserId: input.actor.userId,
            sourceRoomId: input.sourceRoomId,
          },
        );
        results.push({
          action: "post_room_message",
          roomId: target.id,
          roomTitle: target.title,
          messageId: message.id,
          body: action.body,
        });
      } catch (err) {
        results.push({
          action: "post_room_message",
          error: err instanceof Error ? err.message : "post_room_message failed",
        });
      }
    }
  }

  return results;
}

function actionNeedsSynthesis(results: ReadonlyArray<FacilitatorActionExecutionResult>): boolean {
  return results.some(
    (result) =>
      !("error" in result) &&
      (result.action === "read_room_messages" || result.action === "list_accessible_rooms"),
  );
}

export async function processFacilitatorActOnBehalf(input: {
  db: Db;
  service: ConferenceRoomService;
  companyId: string;
  sourceRoomId: string;
  actor: BoardActor;
  fullResponse: string;
  actOnBehalfEnabled: boolean;
  accessibleRooms: ReadonlyArray<FacilitatorAccessibleRoom>;
  loadUserLabels: (messages: RoomMessageForFacilitator[]) => Promise<Map<string, string>>;
  synthesize?: Pick<
    StreamBoardChatLlmInput,
    "provider" | "model" | "apiKey" | "apiBaseUrl" | "bedrock" | "systemPrompt" | "messages" | "signal"
  >;
  onSynthesisChunk?: (text: string) => void;
}): Promise<{
  cleanedResponse: string;
  actionResults: FacilitatorActionExecutionResult[];
}> {
  const stripped = stripFacilitatorActionSignals(input.fullResponse);
  const { cleanedBody, actions } = parseFacilitatorActions(stripped);

  if (!input.actOnBehalfEnabled || actions.length === 0) {
    return { cleanedResponse: cleanedBody, actionResults: [] };
  }

  const actionResults = await executeFacilitatorActions({
    db: input.db,
    service: input.service,
    companyId: input.companyId,
    sourceRoomId: input.sourceRoomId,
    actor: input.actor,
    actions,
    accessibleRooms: input.accessibleRooms,
    loadUserLabels: input.loadUserLabels,
  });

  if (!actionNeedsSynthesis(actionResults) || !input.synthesize) {
    return { cleanedResponse: cleanedBody, actionResults };
  }

  const toolContext = formatFacilitatorActionResultsForPrompt(actionResults);
  let synthesized = "";
  await streamBoardChatLlm({
    provider: input.synthesize.provider,
    model: input.synthesize.model,
    apiKey: input.synthesize.apiKey,
    apiBaseUrl: input.synthesize.apiBaseUrl,
    bedrock: input.synthesize.bedrock,
    systemPrompt: input.synthesize.systemPrompt,
    messages: [
      ...input.synthesize.messages,
      ...(cleanedBody
        ? [{ role: "assistant" as const, content: cleanedBody }]
        : []),
      {
        role: "user" as const,
        content: [
          "Tool results for the human's request (authoritative — use these, do not invent):",
          toolContext,
          "",
          "Reply in the private thread with a concise summary or answer. Do not include %%ACTIONS%% blocks.",
        ].join("\n"),
      },
    ],
    signal: input.synthesize.signal,
    onChunk: (text) => {
      synthesized += text;
      input.onSynthesisChunk?.(text);
    },
  });

  return {
    cleanedResponse: synthesized.trim() || cleanedBody,
    actionResults,
  };
}

export { buildProxyActOnBehalfMessageMetadata };
