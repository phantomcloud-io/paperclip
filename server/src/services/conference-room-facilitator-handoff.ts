// Dead code: runFacilitatorHandoffStream has no production caller since 00907bd2a (live handoffs flow through the main facilitator route with replyToAgentMessageId); kept consistent with the live path, verified by independent review.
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
  buildKnowledgeReceipt,
  knowledgeReceiptDispositionForOutcome,
} from "./conference-room-knowledge-context.js";
import { parseRoomRecommendation } from "./conference-room-recommendations.js";
import {
  applyInvestigationQuietCompetenceGate,
  resolveLatestHumanMessage,
} from "./conference-room-investigation-gate.js";
import { detectUnbackedExecutionPromise } from "./conference-room-commitment-lint.js";
import {
  findUnlicensedOperationalClaims,
  type FabricationGateReceipt,
} from "./operational-claims.js";
import {
  resolveGateTreatAsInvestigation,
  resolveTreatAsInvestigationWithFinalize,
} from "./conference-room-responsibility-policy.js";
import { applyApprovalExecutionGates, detectPriorOwnedInvestigationAck } from "./conference-room-approval-gate.js";
import { isAffirmativeUserReply, isSoftAckUserReply } from "./conference-room-facilitator-stream.js";
import { applyOwnedWorkInvestigationEnqueue } from "./owned-work-investigation.js";
import { tryAcquireConferenceRoomStreamSlot } from "./conference-room-stream-limits.js";
import { registerConferenceRoomStreamAbort } from "./conference-room-stream-abort.js";
import {
  assembleWorkingUnderstanding,
  buildFacilitatorPromptInputsFromBundle,
} from "./working-understanding.js";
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
  const ceoAgentRow = await input.db
    .select({ id: agents.id, companyId: agents.companyId, name: agents.name, adapterConfig: agents.adapterConfig })
    .from(agents)
    .where(eq(agents.id, input.ceoAgentId))
    .then((rows) => rows[0] ?? null);
  // Working Understanding: the same assembler as the stream route, so the
  // two facilitator call sites can never drift again. Skills are skipped on
  // this surface (handoff turns never resolved @-mentions), and
  // actOnBehalfEnabled is false — a handoff turn replies in this room only
  // (this function never runs processFacilitatorActOnBehalf, and the route
  // disables act-on-behalf whenever replyToAgentMessageId is set); the
  // compile resolver maps that to the same non-compiling boundary the
  // literal false expressed before. Subject identity is the acting board
  // user who triggered the handoff (input.actor.userId).
  const understandingBundle = await assembleWorkingUnderstanding(input.db, {
    surface: "advisor_handoff",
    companyId: room.companyId,
    roomId: input.roomId,
    roomTitle: room.title,
    roomProjectId: room.projectId,
    roomMetadata: room.metadata as Record<string, unknown> | null,
    knowledgeUtterance: triggerMessage.body,
    actorUserId: input.actor.userId,
    ceoAgentRow,
    actOnBehalfEnabled: false,
    historyMetadata: history.map((message) => ({
      metadata: message.metadata as Record<string, unknown> | null,
    })),
  });
  const {
    companyStateMarkdown,
    knowledgeMarkdown,
    promptOptions: understandingPromptOptions,
  } = buildFacilitatorPromptInputsFromBundle(understandingBundle);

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
          ...understandingPromptOptions,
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
  if (recommendation == null && afterResponsibility.includes("%%RECOMMENDATION%%")) {
    // Observable, never silent — same rule as the stream route: an emitted
    // block the parser could not read must leave a trace.
    logger.warn(
      { roomId: input.roomId, triggerMessageId: input.replyToAgentMessageId },
      "facilitator handoff reply carried a recommendation block that failed to parse",
    );
  }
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
    // Same fix as routes/conference-rooms.ts: classification, not provenance.
    // A valid responsibility block must not suppress recommendation cards on
    // turns the policy already classified as not-an-investigation.
    // Structured classification is authority when the model emitted a valid
    // %%RESPONSIBILITY%% block; the legacy heuristic is only the bridge for
    // turns without one. `false` from a valid block suppresses the heuristic,
    // so a structural ask phrased as a question keeps its card.
    treatAsInvestigation: resolveGateTreatAsInvestigation(investigationResolution),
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
  // No-refetch rule: adequacy, query, and result come from the bundle the
  // prompt was built from.
  const knowledgeAdequacy = understandingBundle.knowledge.adequacy;
  const ownedWorkProjectId = understandingBundle.project.turnHome?.projectId;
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
        knowledgeResult: understandingBundle.knowledge.result,
        knowledgeAdequacy,
        knowledgeQuery: understandingBundle.knowledge.query,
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
  // Observability only: same contract as the stream route, advisor-handoff surface.
  // No accept signal here by design: this surface never carries one, so the two
  // surfaces' counters are not directly comparable.
  const commitmentLint = detectUnbackedExecutionPromise({
    assistantText: cleanedResponse,
    hasRecommendation: postRecommendation != null,
    hasActionRecord: ownedWorkGated.ownedWorkJobId != null,
  });
  if (commitmentLint.flagged) {
    logger.info(
      {
        companyId: room.companyId,
        roomId: input.roomId,
        marker: commitmentLint.marker,
        promiseClass: commitmentLint.promiseClass,
        surface: "facilitator_handoff",
      },
      "conference room unbacked execution promise",
    );
  }
  const knowledgeReceipt = buildKnowledgeReceipt({
    companyId: room.companyId,
    query: understandingBundle.knowledge.query,
    result: understandingBundle.knowledge.result,
    adequacy: knowledgeAdequacy,
    disposition: knowledgeReceiptDispositionForOutcome(ownedWorkGated.knowledgeOutcome),
  });
  // Receipts-or-silence observability (handoff surface, consistent with the
  // live route's replyToAgentMessageId branch): handoff turns relay an
  // advisor's words, so unlicensed operational claims are OBSERVED — receipt
  // plus INFO log — never replaced with founder-utterance-shaped wording.
  let fabricationGateReceipt: FabricationGateReceipt | null = null;
  if (cleanedResponse && !forceStopped) {
    const observedClaims = findUnlicensedOperationalClaims({
      spokenText: cleanedResponse,
      evidence: {
        recommendationAttached: postRecommendation != null,
        ownedWorkJobId: ownedWorkGated.ownedWorkJobId,
        knowledgeAnsweredInline: ownedWorkGated.knowledgeDisposition === "answered_inline",
      },
    });
    if (observedClaims.length > 0) {
      fabricationGateReceipt = { blockedClaims: observedClaims, action: "observed" };
      logger.info(
        {
          roomId: input.roomId,
          blockedClaims: observedClaims,
          surface: "facilitator_handoff",
        },
        "receipts-or-silence gate observed unlicensed operational claims (handoff surface, not replaced)",
      );
    }
  }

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
        ...(fabricationGateReceipt ? { fabricationGateReceipt } : {}),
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
