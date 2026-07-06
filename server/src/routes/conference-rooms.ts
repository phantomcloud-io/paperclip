import { randomUUID } from "node:crypto";
import { Router } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers, decisions, proposals, rooms } from "@paperclipai/db";
import {
  assignDecisionSchema,
  createAgentRoomMessageSchema,
  createProposalSchema,
  createRoomMessageSchema,
  inviteRoomMemberSchema,
  recordDecisionSchema,
  submitProposalApprovalSchema,
  updateProposalSchema,
  type RoomPresenceParticipant,
  type DeploymentMode,
} from "@paperclipai/shared";
import { z } from "zod";
import { companyStateService } from "../services/company-state.js";
import { conferenceRoomService } from "../services/conference-rooms.js";
import { modelProviderService } from "../services/model-providers.js";
import {
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
  stripFacilitatorActionSignals,
} from "../services/conference-room-facilitator-stream.js";
import { parseRoomRecommendation } from "../services/conference-room-recommendations.js";
import { streamBoardChatLlm } from "../services/board-chat-llm-stream.js";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { subscribeRoomLiveEvents } from "../services/room-live-events.js";
import { joinRoomPresence, leaveRoomPresence } from "../services/room-presence.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";
import { notFound } from "../errors.js";
import type { Response } from "express";

const acceptRoomRecommendationSchema = z.object({
  title: z.string().trim().min(1).optional(),
  description: z.string().trim().optional(),
  assigneeAgentId: z.string().uuid().optional(),
});

type CompressionResponse = Response & {
  flush?: () => void;
};

function flushSseChunk(res: Response) {
  (res as CompressionResponse).flush?.();
}

type MembershipLike = {
  companyId: string;
  membershipRole?: string | null;
  status?: string;
};

function resolveActor(req: Parameters<typeof getActorInfo>[0], companyId: string) {
  assertBoardOrAgent(req);
  assertCompanyAccess(req, companyId);
  const info = getActorInfo(req);
  const memberships = (req.actor.type === "board" ? req.actor.memberships : null) as
    | MembershipLike[]
    | null
    | undefined;
  const membership = memberships?.find((item) => item.companyId === companyId) ?? null;
  const isLocalImplicit = req.actor.type === "board" && req.actor.source === "local_implicit";

  return {
    actorType: info.actorType === "agent" ? ("agent" as const) : ("user" as const),
    actorId: info.actorId,
    userId: info.actorType === "user" ? info.actorId : null,
    agentId: info.actorType === "agent" ? info.agentId : null,
    membershipRole: membership?.membershipRole ?? null,
    isLocalImplicit,
  };
}

function resolveBoardActor(req: Parameters<typeof getActorInfo>[0], companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  const info = getActorInfo(req);
  const memberships = (req.actor.type === "board" ? req.actor.memberships : null) as
    | MembershipLike[]
    | null
    | undefined;
  const membership = memberships?.find((item) => item.companyId === companyId) ?? null;
  const isLocalImplicit = req.actor.type === "board" && req.actor.source === "local_implicit";

  return {
    actorType: "user" as const,
    actorId: info.actorId,
    userId: info.actorId,
    agentId: null,
    membershipRole: membership?.membershipRole ?? null,
    isLocalImplicit,
  };
}

async function assertMultiplayerEnabled(db: Db, res: Response): Promise<boolean> {
  const experimental = await instanceSettingsService(db).getExperimental();
  if (experimental.enableConferenceRoomMultiplayer !== true) {
    res.status(403).json({
      error: "Conference Room multiplayer is not enabled",
      code: "FEATURE_DISABLED",
    });
    return false;
  }
  return true;
}

async function loadRoom(db: Db, roomId: string) {
  const room = await db
    .select()
    .from(rooms)
    .where(eq(rooms.id, roomId))
    .then((rows) => rows[0] ?? null);
  if (!room) throw notFound("Room not found");
  return room;
}

async function loadProposal(db: Db, proposalId: string) {
  const proposal = await db
    .select()
    .from(proposals)
    .where(eq(proposals.id, proposalId))
    .then((rows) => rows[0] ?? null);
  if (!proposal) throw notFound("Proposal not found");
  return proposal;
}

async function loadDecision(db: Db, decisionId: string) {
  const decision = await db
    .select()
    .from(decisions)
    .where(eq(decisions.id, decisionId))
    .then((rows) => rows[0] ?? null);
  if (!decision) throw notFound("Decision not found");
  return decision;
}

export function conferenceRoomRoutes(
  db: Db,
  opts: HeartbeatServiceOptions & { deploymentMode?: DeploymentMode } = {},
) {
  const router = Router();
  const heartbeat = heartbeatService(db, { pluginWorkerManager: opts.pluginWorkerManager });
  const service = conferenceRoomService(db, { enqueueWakeup: heartbeat.wakeup });

  router.get("/companies/:companyId/conference-rooms", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const companyId = req.params.companyId as string;
    const actor = resolveBoardActor(req, companyId);
    const result = await service.listRooms(companyId, actor);
    res.json(result);
  });

  router.get("/conference-rooms/:roomId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const detail = await service.getRoom(roomId, actor);
    res.json(detail);
  });

  router.post("/conference-rooms/:roomId/members", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = inviteRoomMemberSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const member = await service.inviteMember(roomId, body, actor);
    res.status(201).json(member);
  });

  router.delete("/conference-rooms/:roomId/members/:userId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const userId = req.params.userId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const member = await service.removeMember(roomId, userId, actor);
    res.json(member);
  });

  router.get("/conference-rooms/:roomId/messages", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const messages = await service.listMessages(roomId, actor, Number.isFinite(limit) ? limit : 100);
    res.json(messages);
  });

  router.post("/conference-rooms/:roomId/messages", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createRoomMessageSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const message = await service.postMessage(roomId, body, actor);
    res.status(201).json(message);
  });

  const MAX_CONCURRENT_FACILITATOR_STREAMS = 3;
  let liveFacilitatorStreams = 0;

  router.post("/conference-rooms/:roomId/facilitator/stream", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createRoomMessageSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);

    const resolvedLlm = await modelProviderService(db).resolveDefaultForConcierge(room.companyId);
    if (!resolvedLlm && opts.deploymentMode !== "local_trusted") {
      res.status(422).json({
        error:
          "Connect a Model Provider in Company Settings to use Conference Room chat on hosted Paperclip.",
        code: "MODEL_PROVIDER_REQUIRED",
      });
      return;
    }
    if (!resolvedLlm) {
      res.status(422).json({
        error: "Connect a Model Provider in Company Settings to use Conference Room chat.",
        code: "MODEL_PROVIDER_REQUIRED",
      });
      return;
    }

    if (liveFacilitatorStreams >= MAX_CONCURRENT_FACILITATOR_STREAMS) {
      res.status(429).json({
        error: "Too many concurrent facilitator streams — retry shortly",
        code: "FACILITATOR_STREAM_BUSY",
      });
      return;
    }

    const userMessage = await service.postMessage(roomId, body, actor);
    const history = await service.listMessages(roomId, actor, 40);
    const ceoAgentId = (await service.getRoom(roomId, actor)).participants.find(
      (participant) => participant.role === "facilitator" && participant.agentId,
    )?.agentId;
    if (!ceoAgentId) {
      res.status(422).json({ error: "Conference Room has no CEO facilitator participant" });
      return;
    }

    const llmMessages = buildFacilitatorLlmMessages(history, ceoAgentId);
    const companyStateMarkdown = await companyStateService(db).snapshotMarkdown(room.companyId);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(
      `data: ${JSON.stringify({ type: "start", userMessageId: userMessage.id, roomId })}\n\n`,
    );
    flushSseChunk(res);

    liveFacilitatorStreams += 1;
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      liveFacilitatorStreams -= 1;
    };

    const abortController = new AbortController();
    const llmTimeout = setTimeout(() => abortController.abort(), 120_000);
    res.on("close", () => abortController.abort());

    let fullResponse = "";
    const writeChunk = (text: string) => {
      fullResponse += text;
      if (res.writable) {
        res.write(`data: ${JSON.stringify({ type: "chunk", text })}\n\n`);
        flushSseChunk(res);
      }
    };

    const finalize = async (errorMessage?: string) => {
      clearTimeout(llmTimeout);
      releaseSlot();
      const strippedActions = stripFacilitatorActionSignals(fullResponse);
      const { cleanedBody, recommendation } = parseRoomRecommendation(strippedActions);
      const cleanedResponse = cleanedBody;
      let assistantMessageId: string | null = null;
      if (cleanedResponse || recommendation) {
        try {
          const assistantMessage = await service.postFacilitatorReply(
            roomId,
            {
              body: cleanedResponse || recommendation?.title || "",
              inReplyToRoomMessageId: userMessage.id,
              recommendation,
            },
            actor,
          );
          assistantMessageId = assistantMessage.id;
        } catch {
          /* best effort */
        }
      }
      if (res.writable) {
        if (errorMessage) {
          res.write(`data: ${JSON.stringify({ type: "error", message: errorMessage })}\n\n`);
        } else {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              userMessageId: userMessage.id,
              assistantMessageId,
              roomId,
            })}\n\n`,
          );
        }
        res.end();
      }
    };

    try {
      await streamBoardChatLlm({
        provider: resolvedLlm.provider,
        model: resolvedLlm.model,
        apiKey: resolvedLlm.apiKey,
        apiBaseUrl: resolvedLlm.apiBaseUrl,
        bedrock: resolvedLlm.bedrock,
        systemPrompt: buildFacilitatorSystemPrompt(room.title, companyStateMarkdown),
        messages: llmMessages,
        signal: abortController.signal,
        onChunk: writeChunk,
      });
      await finalize();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Facilitator stream failed";
      await finalize(message);
    }
  });

  router.post("/conference-rooms/:roomId/messages/:messageId/recommendation/accept", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const messageId = req.params.messageId as string;
    const body = acceptRoomRecommendationSchema.parse(req.body ?? {});
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const result = await service.acceptRoomRecommendation(roomId, messageId, body, actor);
    res.json(result);
  });

  router.post("/conference-rooms/:roomId/messages/:messageId/recommendation/dismiss", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const messageId = req.params.messageId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const result = await service.dismissRoomRecommendation(roomId, messageId, actor);
    res.json(result);
  });

  router.post("/conference-rooms/:roomId/agent-messages", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createAgentRoomMessageSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = resolveActor(req, room.companyId);
    const message = await service.postAgentMessage(roomId, body, actor);
    res.status(201).json(message);
  });

  router.get("/conference-rooms/:roomId/live", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    await service.getRoom(roomId, actor);

    const connectionId = randomUUID();
    let presenceParticipants: RoomPresenceParticipant[] = [];
    // R1.1: human presence only (agents are R2).
    if (actor.actorType === "user" && actor.userId) {
      const profile =
        actor.userId === "board"
          ? { name: "Board" as string | null, image: null as string | null }
          : await db
              .select({ name: authUsers.name, image: authUsers.image })
              .from(authUsers)
              .where(eq(authUsers.id, actor.userId))
              .then((rows) => rows[0] ?? { name: null, image: null });
      presenceParticipants = joinRoomPresence({
        roomId,
        companyId: room.companyId,
        userId: actor.userId,
        connectionId,
        name: profile.name,
        image: profile.image,
      }).participants;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(
      `event: ready\ndata: ${JSON.stringify({ roomId, presence: presenceParticipants })}\n\n`,
    );
    flushSseChunk(res);

    const unsubscribe = subscribeRoomLiveEvents(roomId, (event) => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      flushSseChunk(res);
    });

    const heartbeat = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 15_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      leaveRoomPresence(connectionId);
    });
  });

  router.get("/conference-rooms/:roomId/proposals", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const result = await service.listRoomProposals(roomId, actor);
    res.json(result);
  });

  router.post("/conference-rooms/:roomId/proposals", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createProposalSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = resolveBoardActor(req, room.companyId);
    const proposal = await service.createProposal(roomId, body, actor);
    res.status(201).json(proposal);
  });

  router.patch("/proposals/:proposalId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const proposalId = req.params.proposalId as string;
    const body = updateProposalSchema.parse(req.body);
    const proposal = await loadProposal(db, proposalId);
    const actor = resolveBoardActor(req, proposal.companyId);
    const updated = await service.updateProposal(proposalId, body, actor);
    res.json(updated);
  });

  router.post("/proposals/:proposalId/approvals", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const proposalId = req.params.proposalId as string;
    const body = submitProposalApprovalSchema.parse(req.body);
    const proposal = await loadProposal(db, proposalId);
    const actor = resolveBoardActor(req, proposal.companyId);
    const result = await service.submitApproval(proposalId, body, actor);
    res.status(201).json(result);
  });

  router.post("/proposals/:proposalId/reject", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const proposalId = req.params.proposalId as string;
    const note = typeof req.body?.note === "string" ? req.body.note : null;
    const proposal = await loadProposal(db, proposalId);
    const actor = resolveBoardActor(req, proposal.companyId);
    const result = await service.rejectProposal(proposalId, actor, note);
    res.json(result);
  });

  router.post("/proposals/:proposalId/decide", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const proposalId = req.params.proposalId as string;
    const body = recordDecisionSchema.parse(req.body ?? {});
    const proposal = await loadProposal(db, proposalId);
    const actor = resolveBoardActor(req, proposal.companyId);
    const decision = await service.recordDecision(proposalId, body, actor);
    res.status(201).json(decision);
  });

  router.get("/decisions/:decisionId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const decisionId = req.params.decisionId as string;
    const decision = await loadDecision(db, decisionId);
    const actor = resolveBoardActor(req, decision.companyId);
    const detail = await service.getDecision(decisionId, actor);
    res.json(detail);
  });

  router.post("/decisions/:decisionId/assign", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const decisionId = req.params.decisionId as string;
    const body = assignDecisionSchema.parse(req.body ?? {});
    const decision = await loadDecision(db, decisionId);
    const actor = resolveBoardActor(req, decision.companyId);
    const result = await service.assignToCeo(decisionId, body, actor);
    res.status(201).json(result);
  });

  return router;
}
