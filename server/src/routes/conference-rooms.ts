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
} from "@paperclipai/shared";
import { conferenceRoomService } from "../services/conference-rooms.js";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { subscribeRoomLiveEvents } from "../services/room-live-events.js";
import { joinRoomPresence, leaveRoomPresence } from "../services/room-presence.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";
import { notFound } from "../errors.js";
import type { Response } from "express";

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
  opts: HeartbeatServiceOptions = {},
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
