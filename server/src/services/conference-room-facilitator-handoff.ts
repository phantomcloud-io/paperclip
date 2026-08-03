import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, roomMessages } from "@paperclipai/db";
import {
  filterBrainstormSessionTranscript,
  filterRecommendationForMode,
  resolveActiveBrainstormSessionId,
  resolveAgentReplyFollowUp,
  MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
  isConferenceRoomForceStopAbort,
  type ConferenceRoomStreamFollowUp,
  type SeatedRoomAdvisor,
  parseRoomResponsibility,
} from "@paperclipai/shared";
import type { conferenceRoomService } from "./conference-rooms.js";
import {
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
  stripFacilitatorActionSignals,
  type RoomMessageForFacilitator,
} from "./conference-room-facilitator-stream.js";
import { streamBoardChatLlm, type StreamBoardChatLlmInput } from "./board-chat-llm-stream.js";
import {
  assessKnowledgeAdequacy,
  buildFacilitatorKnowledgeQuery,
  buildKnowledgeReceipt,
  formatFacilitatorKnowledgeMarkdown,
  hashKnowledgeQuery,
  knowledgeReceiptDispositionForOutcome,
  retrieveFacilitatorKnowledge,
} from "./conference-room-knowledge-context.js";
import { companyStateService } from "./company-state.js";
import { parseRoomRecommendation } from "./conference-room-recommendations.js";
import {
  applyInvestigationQuietCompetenceGate,
  resolveLatestHumanMessage,
} from "./conference-room-investigation-gate.js";
import { resolveTreatAsInvestigationWithFinalize } from "./conference-room-responsibility-policy.js";
import { applyApprovalExecutionGates, detectPriorOwnedInvestigationAck } from "./conference-room-approval-gate.js";
import { isAffirmativeUserReply, isSoftAckUserReply } from "./conference-room-facilitator-stream.js";
import { applyOwnedWorkInvestigationEnqueue } from "./owned-work-investigation.js";
import {
  collectWorkReceiptsFromMessages,
  formatWorkReceiptsForPrompt,
} from "./conference-room-work-receipts.js";
import { tryAcquireConferenceRoomStreamSlot } from "./conference-room-stream-limits.js";
import { registerConferenceRoomStreamAbort } from "./conference-room-stream-abort.js";
import { agentInstructionsService } from "./agent-instructions.js";
import { truncateInstructionExcerpt } from "./conference-room-advisor-stream.js";
import { loadFacilitatorProjectPromptBlocks } from "./project-memory.js";
import { preferProjectMatchedKnowledge } from "./investigation-retrieval.js";
import { logger } from "../middleware/logger.js";

type ConferenceRoomService = ReturnType<typeof conferenceRoomService>;

type BoardActor = {
  actorType: "user";
  actorId: string;
  userId: string;
  agentId: null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
};

export type FacilitatorHandoffResult = {
  assistantMessageId: string | null;
  followUp: ConferenceRoomStreamFollowUp | null;
  accumulated: string;
  errorMessage?: string;
  forceStopped?: boolean;
};

export async function runFacilitatorHandoffStream(input: {
  db: Db;
  service: ConferenceRoomService;
  roomId: string;
  replyToAgentMessageId: string;
  actor: BoardActor;
  seatedAdvisors: SeatedRoomAdvisor[];
  ceoAgentId: string;
  ceoName: string;
  resolvedLlm: Pick<
    StreamBoardChatLlmInput,
    "provider" | "model" | "apiKey" | "apiBaseUrl" | "bedrock"
  >;
  loadUserLabels: (messages: RoomMessageForFacilitator[]) => Promise<Map<string, string>>;
  loadAgentLabels: (agentIds: string[]) => Promise<Map<string, string>>;
  onStart: () => void;
  onChunk: (text: string) => void;
  parentSignal: AbortSignal;
}): Promise<FacilitatorHandoffResult> {
  const triggerMessage = await input.db
    .select()
    .from(roomMessages)
    .where(eq(roomMessages.id, input.replyToAgentMessageId))
    .then((rows) => rows[0] ?? null);

  if (
    !triggerMessage ||
    triggerMessage.roomId !== input.roomId ||
    triggerMessage.authorType !== "agent" ||
    !triggerMessage.authorAgentId
  ) {
    return {
      assistantMessageId: null,
      followUp: null,
      accumulated: "",
      errorMessage: "Facilitator handoff trigger message not found",
    };
  }

  const streamSlot = tryAcquireConferenceRoomStreamSlot("facilitator");
  if (!streamSlot.ok) {
    return {
      assistantMessageId: null,
      followUp: null,
      accumulated: "",
      errorMessage: streamSlot.error,
    };
  }

  const room = await input.service.getRoom(input.roomId, input.actor);
  const history = await input.service.listMessages(input.roomId, input.actor, 40);
  const userLabels = await input.loadUserLabels(history);
  const agentLabelIds = [
    input.ceoAgentId,
    ...history
      .filter((message) => message.authorType === "agent" && message.authorAgentId)
      .map((message) => message.authorAgentId as string),
  ];
  const agentLabels = await input.loadAgentLabels(agentLabelIds);

  const conversationMode = room.conversationMode ?? "discussion";
  const modeObjective = room.modeObjective ?? null;
  let historyForFacilitator: RoomMessageForFacilitator[] = history;
  if (conversationMode === "brainstorm") {
    const activeSessionId = resolveActiveBrainstormSessionId(history);
    if (activeSessionId) {
      historyForFacilitator = filterBrainstormSessionTranscript(history, activeSessionId);
    }
  }

  const llmMessages = buildFacilitatorLlmMessages(
    historyForFacilitator,
    input.ceoAgentId,
    userLabels,
    agentLabels,
  );
  const knowledgeQuery = buildFacilitatorKnowledgeQuery(triggerMessage.body, room.title);
  const [companyStateMarkdown, knowledgeResultRaw, projectPromptBlocks] = await Promise.all([
    companyStateService(input.db).snapshotMarkdown(room.companyId),
    retrieveFacilitatorKnowledge(input.db, room.companyId, knowledgeQuery),
    loadFacilitatorProjectPromptBlocks(input.db, {
      companyId: room.companyId,
      roomMetadata: room.metadata as Record<string, unknown> | null,
      roomProjectId: room.projectId,
    }),
  ]);
  const knowledgeResult = preferProjectMatchedKnowledge(
    knowledgeResultRaw,
    projectPromptBlocks.turnHome?.projectName,
  );
  if (knowledgeQuery.trim()) {
    const knowledgeAdequacy = assessKnowledgeAdequacy(knowledgeResult);
    logger.info(
      {
        companyId: room.companyId,
        roomId: input.roomId,
        queryHash: hashKnowledgeQuery(knowledgeQuery),
        chunkIds: knowledgeResult?.citations.map((item) => item.chunkId) ?? [],
        indexVersion: knowledgeResult?.indexVersion ?? null,
        chunkCount: knowledgeResult?.chunks.length ?? 0,
        adequate: knowledgeAdequacy.adequate,
        topScore: knowledgeAdequacy.topScore,
        turnHomeProjectId: projectPromptBlocks.turnHome?.projectId ?? null,
        turnHomeSource: projectPromptBlocks.turnHome?.source ?? null,
      },
      "conference room CEO knowledge retrieval",
    );
  }
  const knowledgeMarkdown = formatFacilitatorKnowledgeMarkdown(
    knowledgeResult,
    knowledgeQuery,
  );

  const ceoAgentRow = await input.db
    .select({ id: agents.id, companyId: agents.companyId, name: agents.name, adapterConfig: agents.adapterConfig })
    .from(agents)
    .where(eq(agents.id, input.ceoAgentId))
    .then((rows) => rows[0] ?? null);
  let instructionExcerpt: string | null = null;
  if (ceoAgentRow) {
    try {
      const instructions = agentInstructionsService();
      // Live chat intentionally consumes the conversational persona
      // (SOUL.md), not the entry file (AGENTS.md, background-task
      // operating instructions). If persona composition expands later
      // (Company Supplement, Playbooks), this is the composition point.
      const entry = await instructions.readFile(ceoAgentRow, "SOUL.md");
      instructionExcerpt = truncateInstructionExcerpt(entry.content);
    } catch (error) {
      // Chat must not break if the persona file is missing, but this must
      // not fail silently either: the acceptance bar for this change is
      // "the facilitator's SOUL.md reached the prompt," not just "chat
      // still works."
      logger.warn(
        { agentId: ceoAgentRow.id, companyId: ceoAgentRow.companyId, error },
        "Unable to load facilitator SOUL.md; continuing without agent persona",
      );
      instructionExcerpt = null;
    }
  }

  const abortController = new AbortController();
  const unregisterStreamAbort = registerConferenceRoomStreamAbort(input.roomId, abortController);
  const abortOnParent = () => abortController.abort();
  if (input.parentSignal.aborted) {
    abortController.abort();
  } else {
    input.parentSignal.addEventListener("abort", abortOnParent, { once: true });
  }
  const llmTimeout = setTimeout(() => abortController.abort(), 120_000);

  let fullResponse = "";
  input.onStart();

  try {
    await streamBoardChatLlm({
      provider: input.resolvedLlm.provider,
      model: input.resolvedLlm.model,
      apiKey: input.resolvedLlm.apiKey,
      apiBaseUrl: input.resolvedLlm.apiBaseUrl ?? undefined,
      bedrock: input.resolvedLlm.bedrock,
      systemPrompt: buildFacilitatorSystemPrompt(
        room.title,
        companyStateMarkdown,
        knowledgeMarkdown,
        {
          conversationMode,
          modeObjective,
          respondingToAdvisorHandoff: true,
          instructionExcerpt,
          recentWorkReceiptsMarkdown:
            formatWorkReceiptsForPrompt(
              collectWorkReceiptsFromMessages(
                history.map((message) => ({
                  metadata: message.metadata as Record<string, unknown> | null,
                })),
              ),
            ) || undefined,
          workingContextMarkdown: projectPromptBlocks.workingContextMarkdown,
          projectMemoryMarkdown: projectPromptBlocks.projectMemoryMarkdown,
        },
      ),
      messages: llmMessages,
      signal: abortController.signal,
      onChunk: (text) => {
        fullResponse += text;
        input.onChunk(text);
      },
    });
  } catch (err) {
    const forceStopped = isConferenceRoomForceStopAbort(abortController.signal);
    return {
      assistantMessageId: null,
      followUp: null,
      accumulated: fullResponse,
      errorMessage: forceStopped
        ? undefined
        : err instanceof Error
          ? err.message
          : "Facilitator handoff failed",
      forceStopped,
    };
  } finally {
    clearTimeout(llmTimeout);
    unregisterStreamAbort();
    input.parentSignal.removeEventListener("abort", abortOnParent);
    streamSlot.release();
  }

  const forceStopped = isConferenceRoomForceStopAbort(abortController.signal);
  const strippedActions = stripFacilitatorActionSignals(fullResponse);
  const parsedResponsibility = parseRoomResponsibility(strippedActions);
  const { cleanedBody: afterResponsibility } = parsedResponsibility;
  const { cleanedBody, recommendation } = parseRoomRecommendation(afterResponsibility);
  const latestHumanMessage = resolveLatestHumanMessage(history);
  const investigationResolution = resolveTreatAsInvestigationWithFinalize({
    parsed: parsedResponsibility,
    humanText: latestHumanMessage?.body ?? "",
    assistantText: cleanedBody,
    hasTaskRecommendation: recommendation != null,
  });
  const investigationGated = applyInvestigationQuietCompetenceGate({
    humanText: latestHumanMessage?.body ?? "",
    assistantText: cleanedBody,
    recommendation,
    forceInvestigation:
      investigationResolution.source === "responsibility" ||
      investigationResolution.source === "synthesized_default" ||
      investigationResolution.source === "theater_rescue",
  });
  const historyForAffirmation = history.map((message) => ({
    id: message.id,
    authorType: message.authorType,
    authorAgentId: message.authorAgentId,
    body: message.body,
    metadata: message.metadata as Record<string, unknown> | null,
  }));
  const userAffirmedAfterInvestigationAck =
    latestHumanMessage != null &&
    (isAffirmativeUserReply(latestHumanMessage.body) ||
      isSoftAckUserReply(latestHumanMessage.body)) &&
    detectPriorOwnedInvestigationAck({
      history: historyForAffirmation,
      ceoAgentId: input.ceoAgentId,
    });
  const approvalGated = applyApprovalExecutionGates({
    assistantText: investigationGated.assistantText,
    recommendation: investigationGated.recommendation,
    userAffirmedAfterInvestigationAck,
  });
  const filteredRecommendation = filterRecommendationForMode(
    approvalGated.recommendation,
    conversationMode,
  );
  const knowledgeAdequacy = assessKnowledgeAdequacy(knowledgeResult);
  const ownedWorkProjectId = projectPromptBlocks.turnHome?.projectId;
  const ownedWorkGated = latestHumanMessage
    ? await applyOwnedWorkInvestigationEnqueue(input.db, {
        companyId: room.companyId,
        roomId: input.roomId,
        triggerMessageId: latestHumanMessage.id,
        userId: input.actor.userId,
        humanText: latestHumanMessage.body,
        messages: history.map((message) => ({
          authorType: message.authorType,
          body: message.body,
        })),
        knowledgeResult,
        knowledgeAdequacy,
        knowledgeQuery,
        assistantText: approvalGated.assistantText,
        rawAssistantText: cleanedBody,
        recommendation: filteredRecommendation,
        projectId: ownedWorkProjectId,
        treatAsInvestigation: investigationResolution.treatAsInvestigation,
        responsibility: investigationResolution.responsibility,
        blockValid: investigationResolution.blockValid,
      })
    : {
        assistantText: approvalGated.assistantText,
        recommendation: filteredRecommendation,
        ownedWorkJobId: null,
        knowledgeOutcome: "passthrough" as const,
      };
  const cleanedResponse = ownedWorkGated.assistantText;
  const postRecommendation = ownedWorkGated.recommendation;
  const knowledgeReceipt = buildKnowledgeReceipt({
    companyId: room.companyId,
    query: knowledgeQuery,
    result: knowledgeResult,
    adequacy: knowledgeAdequacy,
    disposition: knowledgeReceiptDispositionForOutcome(ownedWorkGated.knowledgeOutcome),
  });

  let assistantMessageId: string | null = null;
  if ((cleanedResponse || postRecommendation) && !forceStopped) {
    try {
      const facilitatorExtraMetadata = {
        ...(ownedWorkGated.ownedWorkJobId
          ? {
              voiceDisposition: "idle" as const,
              ownedWorkJobId: ownedWorkGated.ownedWorkJobId,
            }
          : userAffirmedAfterInvestigationAck
            ? { voiceDisposition: "idle" as const }
            : {}),
        ...(knowledgeReceipt ? { knowledgeReceipt } : {}),
        ...(ownedWorkGated.knowledgeDisposition === "answered_inline"
          ? {
              knowledgeDisposition: "answered_inline" as const,
              chunkIds: ownedWorkGated.inlineChunkIds,
              topScore: ownedWorkGated.topScore,
              knowledgeQueryHash: ownedWorkGated.knowledgeQueryHash,
            }
          : {}),
      };
      const assistantMessage = await input.service.postFacilitatorReply(
        input.roomId,
        {
          body: cleanedResponse || postRecommendation?.title || "",
          inReplyToRoomMessageId: input.replyToAgentMessageId,
          recommendation: postRecommendation,
          extraMetadata:
            Object.keys(facilitatorExtraMetadata).length > 0
              ? facilitatorExtraMetadata
              : undefined,
        },
        input.actor,
      );
      assistantMessageId = assistantMessage.id;
    } catch {
      /* best effort */
    }
  }

  const followUp =
    assistantMessageId && cleanedResponse && !forceStopped
      ? resolveAgentReplyFollowUp(
          {
            body: cleanedResponse,
            authorAgentId: input.ceoAgentId,
            assistantMessageId,
            facilitator: { agentId: input.ceoAgentId, name: input.ceoName },
            advisors: input.seatedAdvisors,
          },
          MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
        )
      : null;

  return {
    assistantMessageId,
    followUp,
    accumulated: cleanedResponse,
    forceStopped,
  };
}
