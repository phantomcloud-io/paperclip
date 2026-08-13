import { randomUUID } from "node:crypto";
import { Router } from "express";
import multer from "multer";
import { eq, inArray, and, desc, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  authUsers,
  companies,
  issueComments,
  decisions,
  proposals,
  rooms,
  agents,
  roomMessages,
  projectCompanyGrants,
  projects as projectsTable,
} from "@paperclipai/db";
import {
  assignDecisionSchema,
  createAgentRoomMessageSchema,
  createConferenceRoomSchema,
  createProposalSchema,
  createRoomMessageSchema,
  inviteRoomMemberSchema,
  inviteRoomAdvisorSchema,
  advisorStreamRequestSchema,
  facilitatorStreamRequestSchema,
  recordDecisionSchema,
  submitProposalApprovalSchema,
  sessionOpenSchema,
  prepareSessionOpenSchema,
  commitSessionOpenSchema,
  updateProposalSchema,
  updateRoomModeSchema,
  updateRoomSchema,
  filterBrainstormSessionTranscript,
  filterRecommendationForMode,
  brainstormSessionHasExploration,
  resolveActiveBrainstormSessionId,
  isConferenceRoomForceStopAbort,
  advisorMentionsAfterFacilitatorFirst,
  resolveAgentReplyFollowUp,
  parseRoomResponsibility,
  MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
  type RoomPresenceParticipant,
  type DeploymentMode,
} from "@paperclipai/shared";
import { z } from "zod";
import { companyStateService } from "../services/company-state.js";
import { conferenceRoomService } from "../services/conference-rooms.js";
import { issueService } from "../services/issues.js";
import { hasDirectModelCredentials, modelProviderService } from "../services/model-providers.js";
import {
  appendDelegationTurnDirective,
  appendOfferSettlementTurnDirective,
  detectAssignableWorkOffer,
  detectOfferAffirmationSettlement,
  appendUserModelTurnDirective,
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
  detectCompletedIssueSummaryAffirmation,
  detectPendingRecommendationAffirmation,
  isAffirmativeUserReply,
  isSoftAckUserReply,
  stripFacilitatorActionSignals,
  type RoomMessageForFacilitator,
} from "../services/conference-room-facilitator-stream.js";
import {
  buildAdvisorLlmMessages,
  buildAdvisorSystemPrompt,
  truncateInstructionExcerpt,
} from "../services/conference-room-advisor-stream.js";
import { tryAcquireConferenceRoomStreamSlot } from "../services/conference-room-stream-limits.js";
import { tryAcquireConferenceRoomFloor } from "../services/conference-room-floor.js";
import { registerConferenceRoomStreamAbort } from "../services/conference-room-stream-abort.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import {
  assembleWorkingUnderstanding,
  buildFacilitatorPromptInputsFromBundle,
} from "../services/working-understanding.js";
import { buildUnderstandingReceipt } from "../services/working-understanding-bundle.js";
import {
  assessUnderstandingSufficiency,
  detectDelegationIntent,
  renderUnderstandingPostureMarkdown,
} from "../services/understanding-sufficiency.js";
import { parseRoomRecommendation } from "../services/conference-room-recommendations.js";
import { applyInvestigationQuietCompetenceGate } from "../services/conference-room-investigation-gate.js";
import { detectUnbackedExecutionPromise } from "../services/conference-room-commitment-lint.js";
import {
  resolveGateTreatAsInvestigation,
  resolveTreatAsInvestigationWithFinalize,
} from "../services/conference-room-responsibility-policy.js";
import { applyOwnedWorkInvestigationEnqueue } from "../services/owned-work-investigation.js";
import {
  buildSessionOpenBrief,
  isSessionOpenGreetingMessage,
  loadSessionOpenSignals,
  resolveGreetingKind,
  sessionOpenMessageMetadata,
} from "../services/conference-room-session-open.js";
import {
  computeSessionOpenSnapshotVersion,
  getLatestPreparedForPrincipal,
  getPreparedSessionOpen,
  hashSessionOpenText,
  invalidatePreparedForRoom,
  isPrepareRateLimited,
  markPreparedConsumed,
  putPreparedSessionOpen,
} from "../services/session-open-prepared-store.js";
import {
  applyApprovalExecutionGates,
  detectPriorOwnedInvestigationAck,
  detectPriorTaskOfferWithoutPendingRec,
} from "../services/conference-room-approval-gate.js";
import { streamBoardChatLlm, type LlmChatMessage } from "../services/board-chat-llm-stream.js";
import { materializeDelegationRecommendation } from "../services/delegation-materialization.js";
import { detectGovernedCapabilityIntent } from "../services/governed-capability-intent.js";
import { runGovernedCapabilityWork } from "../services/governed-capability-work.js";
import { runGovernedCapabilityNeedAccess } from "../services/governed-capability-auth-continuation.js";
import { commitmentRecordService, observeCommitment } from "../services/commitment-records.js";
import {
  loadReturnBriefs,
  markBriefsDelivered,
  renderCommitmentBriefingMarkdown,
} from "../services/commitment-briefing.js";
import {
  detectContinuationSettlement,
  resolveExplicitWorkCommand,
  resolveWorkIdReference,
  resumeCommitmentWork,
} from "../services/commitment-resume.js";
import {
  detectOperationalClaims,
  findUnlicensedOperationalClaims,
  isDurableWorkTurn,
  mentionsDurableWorkIdentifier,
  narratesDurableWorkExecution,
  type FabricationGateReceipt,
} from "../services/operational-claims.js";
import {
  answerBriefingQuestion,
  detectBriefingQuestion,
  resolveExplicitStatusQuery,
} from "../services/commitment-briefing-answer.js";
import {
  resolveNaturalWorkReference,
  resolveWorkReferentMention,
  type WorkReferentResolution,
} from "../services/work-referent.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { deriveWorkSubject } from "../services/work-subject.js";
import {
  streamViaPhantom,
  resolvePhantomRouting,
  isPhantomChatRoute,
  llmFundingBlockedHttpBody,
  PhantomTrialExhaustedError,
  PhantomCredentialMissingError,
} from "../services/stream-via-phantom.js";
import {
  buildKnowledgeReceipt,
  knowledgeReceiptDispositionForOutcome,
} from "../services/conference-room-knowledge-context.js";
import {
  listAccessibleRoomsForActor,
  processFacilitatorActOnBehalf,
} from "../services/conference-room-facilitator-actions.js";
import { logger } from "../middleware/logger.js";
import { heartbeatService, type HeartbeatServiceOptions } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { subscribeRoomLiveEvents } from "../services/room-live-events.js";
import { joinRoomPresence, leaveRoomPresence, listRoomPresence } from "../services/room-presence.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";
import { forbidden, notFound } from "../errors.js";
import type { Response } from "express";
import type { StorageService } from "../storage/types.js";
import { assetService, companyService, logActivity } from "../services/index.js";
import {
  isAllowedContentType,
  normalizeContentType,
  normalizeIssueAttachmentMaxBytes,
} from "../attachment-types.js";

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

async function loadRoomUserLabels(
  db: Db,
  messages: RoomMessageForFacilitator[],
): Promise<Map<string, string>> {
  const userIds = [
    ...new Set(
      messages
        .filter((message) => message.authorType === "user" && message.authorUserId)
        .map((message) => message.authorUserId as string),
    ),
  ];
  if (userIds.length === 0) return new Map();

  const rows = await db
    .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
    .from(authUsers)
    .where(inArray(authUsers.id, userIds));

  const labels = new Map<string, string>();
  for (const row of rows) {
    labels.set(row.id, row.name?.trim() || row.email?.trim() || row.id.slice(0, 8));
  }
  return labels;
}

async function loadRoomAgentLabels(
  db: Db,
  agentIds: string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(agentIds.filter(Boolean))];
  if (uniqueIds.length === 0) return new Map();

  const rows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(inArray(agents.id, uniqueIds));

  const labels = new Map<string, string>();
  for (const row of rows) {
    labels.set(row.id, row.name?.trim() || row.id.slice(0, 8));
  }
  return labels;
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

type RoomRow = typeof rooms.$inferSelect;

async function resolveBoardActorForRoom(
  req: Parameters<typeof getActorInfo>[0],
  room: Pick<RoomRow, "companyId" | "projectId">,
  db: Db,
) {
  assertBoard(req);
  try {
    assertCompanyAccess(req, room.companyId);
    return resolveBoardActor(req, room.companyId);
  } catch (companyErr) {
    if (!room.projectId) throw companyErr;
    // Opt-in: enableCrossCompanyProjectRooms (default off). When disabled,
    // grant holders cannot use the room bridge (membership error stands).
    const experimental = await instanceSettingsService(db).getExperimental();
    if (experimental.enableCrossCompanyProjectRooms !== true) throw companyErr;
    const userId =
      req.actor.type === "board" && typeof req.actor.userId === "string"
        ? req.actor.userId
        : null;
    if (!userId) throw forbidden("Board user required");

    const grant = await db
      .select()
      .from(projectCompanyGrants)
      .where(
        and(
          eq(projectCompanyGrants.projectId, room.projectId),
          eq(projectCompanyGrants.userId, userId),
          eq(projectCompanyGrants.status, "active"),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!grant) throw companyErr;

    const companyIds = req.actor.type === "board" ? (req.actor.companyIds ?? []) : [];
    if (!companyIds.includes(grant.grantedToCompanyId)) {
      throw forbidden("User does not have access to this project room");
    }

    // membershipRole must stay null here, always. This actor represents a
    // cross-company project-grant holder, not a real member of room.companyId
    // -- their role in grant.grantedToCompanyId (their own company) has no
    // bearing on room.companyId and must never reach isOwnerOrAdmin(), which
    // gates room settings/invite/remove/approval writes. postMessage doesn't
    // need membershipRole: it authorizes via hasGrantProjectRoomAccess, which
    // re-derives the grant from the DB independently.
    return {
      actorType: "user" as const,
      actorId: userId,
      userId,
      agentId: null,
      membershipRole: null,
      isLocalImplicit: req.actor.type === "board" && req.actor.source === "local_implicit",
    };
  }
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
  opts: HeartbeatServiceOptions & {
    deploymentMode?: DeploymentMode;
    storageService?: StorageService;
  } = {},
) {
  const router = Router();
  const heartbeat = heartbeatService(db, { pluginWorkerManager: opts.pluginWorkerManager });
  const service = conferenceRoomService(db, { enqueueWakeup: heartbeat.wakeup });
  const assetsSvc = assetService(db);
  const companiesSvc = companyService(db);

  async function runSingleRoomFileUpload(req: import("express").Request, res: Response, fileSizeLimit: number) {
    const upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: fileSizeLimit, files: 1 },
    });
    await new Promise<void>((resolve, reject) => {
      upload.single("file")(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
          res.status(422).json({ error: `Attachment exceeds ${fileSizeLimit} bytes` });
          resolve();
          return;
        }
        if (err) reject(err);
        else resolve();
      });
    });
  }

  router.get("/companies/:companyId/conference-rooms", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const companyId = req.params.companyId as string;
    const actor = resolveBoardActor(req, companyId);
    const result = await service.listRooms(companyId, actor);
    res.json(result);
  });

  router.post("/companies/:companyId/conference-rooms", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const companyId = req.params.companyId as string;
    const actor = resolveBoardActor(req, companyId);
    const body = createConferenceRoomSchema.parse(req.body ?? {});
    const room = await service.createConferenceRoom(companyId, body, actor);
    res.status(201).json(room);
  });

  /**
   * Conversation Leadership — session / mic open.
   * Writes a store-backed CoS brief (one truth for TTS) and returns the message.
   * Modes: first_use | session_open | soft_reopen (all hideInTranscript).
   */
  router.post(
    "/companies/:companyId/conference-rooms/:roomId/session-open",
    async (req, res) => {
      if (!(await assertMultiplayerEnabled(db, res))) return;
      const companyId = req.params.companyId as string;
      const roomId = req.params.roomId as string;
      const body = sessionOpenSchema.parse(req.body ?? {});
      const room = await loadRoom(db, roomId);
      if (room.companyId !== companyId) {
        throw notFound("Conference room not found");
      }
      const actor = await resolveBoardActorForRoom(req, room, db);
      const [latest] = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.roomId, room.id))
        .orderBy(desc(roomMessages.createdAt))
        .limit(1);
      // Server-authoritative first-use: the intro is delivered exactly once per room.
      // Derive from persisted state (a prior first_use greeting) instead of trusting the
      // client flag, so app reconnects, stale/fresh installs, or a client sending false
      // can never replay the introduction. The client body flag is now only a hint.
      const [priorFirstUse] = await db
        .select({ id: roomMessages.id })
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.roomId, room.id),
            sql`${roomMessages.metadata} ->> 'greetingKind' = 'first_use'`,
          ),
        )
        .limit(1);
      const greetingKind = resolveGreetingKind({
        firstUseIntroDelivered: Boolean(priorFirstUse),
        unansweredGreeting: isSessionOpenGreetingMessage(latest),
      });
      const signals = await loadSessionOpenSignals(db, {
        companyId: room.companyId,
        roomId: room.id,
        roomMetadata: room.metadata as Record<string, unknown> | null,
        userId: actor.userId,
      });
      const brief = buildSessionOpenBrief(signals, { greetingKind });
      const message = await service.postSessionOpenBrief(
        roomId,
        {
          body: brief.body,
          extraMetadata: {
            ...sessionOpenMessageMetadata(body.channel, brief.greetingKind),
            ...(brief.referencedWork ? { referencedWork: brief.referencedWork } : {}),
          },
        },
        actor,
      );
      if (brief.deliveredBriefs?.length) {
        await markBriefsDelivered(db, brief.deliveredBriefs, message.id);
      }
      // Legacy open changes world + transcript — drop any unused prepare latch.
      invalidatePreparedForRoom(roomId);
      res.status(201).json(message);
    },
  );

  /**
   * Prepare a session-open greeting without writing the room or delivering briefs.
   * Mobile prewarms TTS from the returned textHash; commit establishes truth.
   */
  router.post(
    "/companies/:companyId/conference-rooms/:roomId/prepare-session-open",
    async (req, res) => {
      if (!(await assertMultiplayerEnabled(db, res))) return;
      const companyId = req.params.companyId as string;
      const roomId = req.params.roomId as string;
      const body = prepareSessionOpenSchema.parse(req.body ?? {});
      const room = await loadRoom(db, roomId);
      if (room.companyId !== companyId) {
        throw notFound("Conference room not found");
      }
      const actor = await resolveBoardActorForRoom(req, room, db);
      const principalId = actor.userId ?? actor.agentId ?? "anonymous";

      if (isPrepareRateLimited(room.id, principalId)) {
        const existing = getLatestPreparedForPrincipal(room.id, principalId);
        if (existing && !existing.consumedAt && existing.expiresAt > Date.now()) {
          res.json({
            briefingId: existing.briefingId,
            snapshotVersion: existing.snapshotVersion,
            text: existing.text,
            textHash: existing.textHash,
            greetingKind: existing.greetingKind,
            expiresAt: new Date(existing.expiresAt).toISOString(),
          });
          return;
        }
      }

      const [latest] = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.roomId, room.id))
        .orderBy(desc(roomMessages.createdAt))
        .limit(1);
      const [priorFirstUse] = await db
        .select({ id: roomMessages.id })
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.roomId, room.id),
            sql`${roomMessages.metadata} ->> 'greetingKind' = 'first_use'`,
          ),
        )
        .limit(1);
      const firstUseIntroDelivered = Boolean(priorFirstUse);
      const unansweredGreeting = isSessionOpenGreetingMessage(latest);
      const greetingKind = resolveGreetingKind({
        firstUseIntroDelivered,
        unansweredGreeting,
      });
      const signals = await loadSessionOpenSignals(db, {
        companyId: room.companyId,
        roomId: room.id,
        roomMetadata: room.metadata as Record<string, unknown> | null,
        userId: actor.userId,
      });
      const brief = buildSessionOpenBrief(signals, { greetingKind });
      const snapshotVersion = computeSessionOpenSnapshotVersion({
        greetingKind,
        brief,
        firstUseIntroDelivered,
        unansweredGreeting,
      });
      const record = putPreparedSessionOpen({
        companyId: room.companyId,
        roomId: room.id,
        principalId,
        brief,
        snapshotVersion,
        channel: body.channel,
      });
      res.json({
        briefingId: record.briefingId,
        snapshotVersion: record.snapshotVersion,
        text: record.text,
        textHash: record.textHash,
        greetingKind: record.greetingKind,
        expiresAt: new Date(record.expiresAt).toISOString(),
      });
    },
  );

  /**
   * Commit a prepared session-open: validate freshness, write one greeting,
   * mark return briefs delivered (same as legacy session-open).
   */
  router.post(
    "/companies/:companyId/conference-rooms/:roomId/commit-session-open",
    async (req, res) => {
      if (!(await assertMultiplayerEnabled(db, res))) return;
      const companyId = req.params.companyId as string;
      const roomId = req.params.roomId as string;
      const body = commitSessionOpenSchema.parse(req.body ?? {});
      const room = await loadRoom(db, roomId);
      if (room.companyId !== companyId) {
        throw notFound("Conference room not found");
      }
      const actor = await resolveBoardActorForRoom(req, room, db);
      const principalId = actor.userId ?? actor.agentId ?? "anonymous";
      const prepared = getPreparedSessionOpen(body.briefingId);
      if (
        !prepared ||
        prepared.roomId !== room.id ||
        prepared.companyId !== companyId ||
        prepared.principalId !== principalId
      ) {
        res.status(404).json({ error: "Prepared briefing not found", code: "PREPARE_NOT_FOUND" });
        return;
      }

      if (prepared.consumedAt && prepared.committedMessageId) {
        res.json({
          outcome: prepared.committedOutcome ?? "prepared",
          messageId: prepared.committedMessageId,
          text: prepared.committedText ?? prepared.text,
          textHash: prepared.committedTextHash ?? prepared.textHash,
          greetingKind: prepared.committedGreetingKind ?? prepared.greetingKind,
        });
        return;
      }

      if (prepared.expiresAt <= Date.now()) {
        res.status(409).json({ error: "Prepared briefing expired", code: "PREPARE_EXPIRED" });
        return;
      }

      if (prepared.snapshotVersion !== body.snapshotVersion) {
        res.status(409).json({
          error: "Prepared briefing snapshot mismatch",
          code: "PREPARE_SNAPSHOT_MISMATCH",
        });
        return;
      }

      const [latest] = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.roomId, room.id))
        .orderBy(desc(roomMessages.createdAt))
        .limit(1);
      const [priorFirstUse] = await db
        .select({ id: roomMessages.id })
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.roomId, room.id),
            sql`${roomMessages.metadata} ->> 'greetingKind' = 'first_use'`,
          ),
        )
        .limit(1);
      const firstUseIntroDelivered = Boolean(priorFirstUse);
      const unansweredGreeting = isSessionOpenGreetingMessage(latest);
      const greetingKind = resolveGreetingKind({
        firstUseIntroDelivered,
        unansweredGreeting,
      });
      const signals = await loadSessionOpenSignals(db, {
        companyId: room.companyId,
        roomId: room.id,
        roomMetadata: room.metadata as Record<string, unknown> | null,
        userId: actor.userId,
      });
      const freshBrief = buildSessionOpenBrief(signals, { greetingKind });
      const freshVersion = computeSessionOpenSnapshotVersion({
        greetingKind,
        brief: freshBrief,
        firstUseIntroDelivered,
        unansweredGreeting,
      });

      const channel = body.channel ?? prepared.channel;
      let outcome: "prepared" | "regenerated" = "prepared";
      let briefToPost = {
        body: prepared.text,
        greetingKind: prepared.greetingKind,
        referencedWork: prepared.referencedWork,
        deliveredBriefs: prepared.deliveredBriefs,
      };

      if (freshVersion !== prepared.snapshotVersion) {
        outcome = "regenerated";
        briefToPost = {
          body: freshBrief.body,
          greetingKind: freshBrief.greetingKind,
          referencedWork: freshBrief.referencedWork,
          deliveredBriefs: freshBrief.deliveredBriefs,
        };
      }

      const message = await service.postSessionOpenBrief(
        roomId,
        {
          body: briefToPost.body,
          extraMetadata: {
            ...sessionOpenMessageMetadata(channel, briefToPost.greetingKind),
            ...(briefToPost.referencedWork
              ? { referencedWork: briefToPost.referencedWork }
              : {}),
          },
        },
        actor,
      );
      if (briefToPost.deliveredBriefs?.length) {
        await markBriefsDelivered(db, briefToPost.deliveredBriefs, message.id);
      }

      const textHash = hashSessionOpenText(briefToPost.body);
      markPreparedConsumed(prepared.briefingId, {
        messageId: message.id,
        text: briefToPost.body,
        textHash,
        greetingKind: briefToPost.greetingKind,
        outcome,
      });
      // Committed open is durable world-state; clear sibling unused prepares.
      invalidatePreparedForRoom(roomId);

      res.status(201).json({
        outcome,
        messageId: message.id,
        text: briefToPost.body,
        textHash,
        greetingKind: briefToPost.greetingKind,
      });
    },
  );

  router.get("/conference-rooms/:roomId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const detail = await service.getRoom(roomId, actor);
    res.json(detail);
  });

  router.patch("/conference-rooms/:roomId/mode", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = updateRoomModeSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    res.json(await service.updateRoomMode(roomId, body, actor));
  });

  router.post("/conference-rooms/:roomId/brainstorm/force-stop", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    res.json(await service.forceStopBrainstorm(roomId, actor));
  });

  router.patch("/conference-rooms/:roomId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = updateRoomSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    res.json(await service.updateRoom(roomId, body, actor));
  });

  router.post("/conference-rooms/:roomId/members", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = inviteRoomMemberSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const member = await service.inviteMember(roomId, body, actor);
    res.status(201).json(member);
  });

  router.delete("/conference-rooms/:roomId/members/:userId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const userId = req.params.userId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const member = await service.removeMember(roomId, userId, actor);
    res.json(member);
  });

  router.post("/conference-rooms/:roomId/advisors", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = inviteRoomAdvisorSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const participant = await service.inviteAdvisor(roomId, body, actor);
    res.status(201).json(participant);
  });

  router.delete("/conference-rooms/:roomId/advisors/:agentId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const agentId = req.params.agentId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const participant = await service.removeAdvisor(roomId, agentId, actor);
    res.json(participant);
  });

  router.get("/conference-rooms/:roomId/advisors", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const advisors = await service.listSeatedAdvisors(roomId, actor);
    res.json(advisors);
  });

  router.get("/conference-rooms/:roomId/messages", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const messages = await service.listMessages(roomId, actor, Number.isFinite(limit) ? limit : 100);
    res.json(messages);
  });

  router.post("/conference-rooms/:roomId/messages", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createRoomMessageSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const message = await service.postMessage(roomId, body, actor);
    invalidatePreparedForRoom(roomId);
    res.status(201).json(message);
  });

  router.post("/conference-rooms/:roomId/attachments", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    if (!opts.storageService) {
      res.status(503).json({ error: "Attachment storage is not configured" });
      return;
    }
    const roomId = req.params.roomId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    await service.getRoom(roomId, actor);

    const company = await companiesSvc.getById(room.companyId);
    const attachmentMaxBytes = normalizeIssueAttachmentMaxBytes(company?.attachmentMaxBytes);

    try {
      await runSingleRoomFileUpload(req, res, attachmentMaxBytes);
    } catch (err) {
      if (res.headersSent) return;
      if (err instanceof multer.MulterError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
    if (res.headersSent) return;

    const file = (req as import("express").Request & {
      file?: { mimetype: string; buffer: Buffer; originalname: string };
    }).file;
    if (!file) {
      res.status(400).json({ error: "Missing file field 'file'" });
      return;
    }
    const contentType = normalizeContentType(file.mimetype);
    if (!isAllowedContentType(contentType)) {
      res.status(422).json({ error: `Unsupported file type: ${contentType || "unknown"}` });
      return;
    }
    if (file.buffer.length <= 0) {
      res.status(422).json({ error: "Attachment is empty" });
      return;
    }

    const stored = await opts.storageService.putFile({
      companyId: room.companyId,
      namespace: `rooms/${roomId}`,
      originalFilename: file.originalname || null,
      contentType,
      body: file.buffer,
    });
    const asset = await assetsSvc.create(room.companyId, {
      provider: stored.provider,
      objectKey: stored.objectKey,
      contentType: stored.contentType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: stored.originalFilename,
      createdByUserId: actor.userId,
      createdByAgentId: null,
    });

    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_message.attachment_uploaded",
      entityType: "room",
      entityId: roomId,
      details: {
        assetId: asset.id,
        originalFilename: asset.originalFilename,
        contentType: asset.contentType,
        byteSize: asset.byteSize,
      },
    });

    res.status(201).json({
      assetId: asset.id,
      originalFilename: asset.originalFilename,
      contentType: asset.contentType,
      byteSize: asset.byteSize,
      contentPath: `/api/assets/${asset.id}/content`,
    });
  });


  router.post("/conference-rooms/:roomId/facilitator/stream", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const streamBody = facilitatorStreamRequestSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const endingBrainstorm = streamBody.endBrainstorm === true;
    const retryUserMessageId = streamBody.retryUserMessageId;
    const replyToAgentMessageId = streamBody.replyToAgentMessageId;
    const summarizeCompletedIssueId = streamBody.summarizeCompletedIssueId;
    const completionSummaryMessageId = streamBody.completionSummaryMessageId;
    if (endingBrainstorm && (room.conversationMode ?? "discussion") !== "brainstorm") {
      res.status(422).json({ error: "End Brainstorm is only available while the room is in Brainstorm mode" });
      return;
    }
    if (retryUserMessageId && endingBrainstorm) {
      res.status(422).json({ error: "Cannot retry and end brainstorm in the same request" });
      return;
    }
    if (replyToAgentMessageId && (endingBrainstorm || retryUserMessageId || summarizeCompletedIssueId)) {
      res.status(422).json({ error: "Cannot combine replyToAgentMessageId with other stream modes" });
      return;
    }
    if (summarizeCompletedIssueId && (endingBrainstorm || retryUserMessageId)) {
      res.status(422).json({ error: "Cannot combine summarize with end brainstorm or retry" });
      return;
    }

    const historyBeforeEnd = endingBrainstorm
      ? await service.listMessages(roomId, actor, 40)
      : null;
    const activeBrainstormSessionId = historyBeforeEnd
      ? resolveActiveBrainstormSessionId(historyBeforeEnd)
      : null;
    if (endingBrainstorm && !activeBrainstormSessionId) {
      res.status(422).json({ error: "No active brainstorm session to end" });
      return;
    }

    let userMessage;
    if (retryUserMessageId) {
      userMessage = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.id, retryUserMessageId))
        .then((rows) => rows[0] ?? null);
      if (!userMessage || userMessage.roomId !== roomId || userMessage.authorType !== "user") {
        res.status(404).json({ error: "Retry message not found in this room" });
        return;
      }
    } else if (replyToAgentMessageId) {
      userMessage = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.id, replyToAgentMessageId))
        .then((rows) => rows[0] ?? null);
      if (
        !userMessage ||
        userMessage.roomId !== roomId ||
        userMessage.authorType !== "agent" ||
        !userMessage.authorAgentId
      ) {
        res.status(422).json({ error: "Facilitator agent handoff requires an advisor room message" });
        return;
      }
    } else if (summarizeCompletedIssueId) {
      const completedIssue = await issueService(db).getById(summarizeCompletedIssueId);
      if (!completedIssue || completedIssue.companyId !== room.companyId) {
        res.status(404).json({ error: "Completed issue not found" });
        return;
      }
      if (completedIssue.status !== "done") {
        res.status(422).json({ error: "Issue is not completed yet" });
        return;
      }
      if (completionSummaryMessageId) {
        await service.acceptCompletionSummaryPrompt(roomId, completionSummaryMessageId, actor);
      }
      const issueLabel = completedIssue.identifier ?? completedIssue.id.slice(0, 8);
      userMessage = await service.postMessage(
        roomId,
        { body: `Yes — please summarize ${issueLabel} for the room.` },
        actor,
      );
    } else if (endingBrainstorm) {
      userMessage = await service.postBrainstormSessionEvent(
        roomId,
        { event: "brainstorm_ended", sessionId: activeBrainstormSessionId! },
        actor,
      );
    } else {
      userMessage = await service.postMessage(roomId, { body: streamBody.body!.trim() }, actor);
    }
    invalidatePreparedForRoom(roomId);
    const messageBody = userMessage.body;

    if (endingBrainstorm && activeBrainstormSessionId) {
      const historyAfterEnd = await service.listMessages(roomId, actor, 40);
      if (!brainstormSessionHasExploration(historyAfterEnd, activeBrainstormSessionId)) {
        await service.updateRoomMode(
          roomId,
          { conversationMode: "discussion", modeObjective: null },
          actor,
        );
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
        res.write(
          `data: ${JSON.stringify({
            type: "done",
            userMessageId: userMessage.id,
            assistantMessageId: null,
            roomId,
          })}\n\n`,
        );
        flushSseChunk(res);
        res.end();
        return;
      }
    }

    const modelProvidersFacilitator = modelProviderService(db);
    const resolvedLlm = await modelProvidersFacilitator.resolveDefaultForConcierge(room.companyId);
    const phantomRouteFacilitator = await resolvePhantomRouting(
      db,
      room.companyId,
      resolvedLlm.provider,
    );
    if (phantomRouteFacilitator.route === "blocked") {
      res.status(422).json(llmFundingBlockedHttpBody(phantomRouteFacilitator.code));
      return;
    }
    const useFacilitatorPhantom = isPhantomChatRoute(phantomRouteFacilitator);
    const canDirectFacilitator = hasDirectModelCredentials(resolvedLlm);
    if (!canDirectFacilitator && !useFacilitatorPhantom && opts.deploymentMode !== "local_trusted") {
      res.status(422).json({
        error: "Connect a provider under You → Connect Provider to use Conference Room chat.",
        code: "MODEL_PROVIDER_REQUIRED",
      });
      return;
    }
    if (!canDirectFacilitator && !useFacilitatorPhantom) {
      res.status(422).json({
        error: "Connect a provider under You → Connect Provider to use Conference Room chat.",
        code: "MODEL_PROVIDER_REQUIRED",
      });
      return;
    }

    const streamSlot = tryAcquireConferenceRoomStreamSlot("facilitator");
    if (!streamSlot.ok) {
      res.status(429).json({
        error: streamSlot.error,
        code: streamSlot.code,
      });
      return;
    }

    const history = await service.listMessages(roomId, actor, 40);
    const roomDetail = await service.getRoom(roomId, actor);
    const ceoAgentId = roomDetail.participants.find(
      (participant) => participant.role === "facilitator" && participant.agentId,
    )?.agentId;
    if (!ceoAgentId) {
      streamSlot.release();
      res.status(422).json({ error: "Room has no facilitator seated", code: "FACILITATOR_REQUIRED" });
      return;
    }

    const roomFloor = tryAcquireConferenceRoomFloor(roomId, "facilitator", ceoAgentId);
    if (!roomFloor.ok) {
      streamSlot.release();
      res.status(429).json({
        error: roomFloor.error,
        code: roomFloor.code,
      });
      return;
    }

    const userLabels = await loadRoomUserLabels(db, history);
    const agentLabelIds = [
      ceoAgentId,
      ...history
        .filter((message) => message.authorType === "agent" && message.authorAgentId)
        .map((message) => message.authorAgentId as string),
    ];
    const agentLabels = await loadRoomAgentLabels(db, agentLabelIds);
    let historyForFacilitator: RoomMessageForFacilitator[] = history;
    if (endingBrainstorm && activeBrainstormSessionId) {
      historyForFacilitator = [
        ...filterBrainstormSessionTranscript(history, activeBrainstormSessionId),
        userMessage,
      ];
    } else if ((room.conversationMode ?? "discussion") === "brainstorm") {
      const activeSessionId = resolveActiveBrainstormSessionId(history);
      if (activeSessionId) {
        historyForFacilitator = filterBrainstormSessionTranscript(history, activeSessionId);
      }
    }
    const llmMessages = buildFacilitatorLlmMessages(
      historyForFacilitator,
      ceoAgentId,
      userLabels,
      agentLabels,
    );
    const presentHumanParticipants = listRoomPresence(roomId);
    const conversationMode = room.conversationMode ?? "discussion";
    const modeObjective = room.modeObjective ?? null;
    // Working Understanding: one assembler call replaces the inline fan-out.
    // seatedAdvisors / ceoAgentRow / actOnBehalfEnabled hoist above it — all
    // independent reads — because the assembler needs the persona row and the
    // act-on-behalf capability flag for the compile boundary.
    const seatedAdvisors = await service.listSeatedAdvisors(roomId, actor);
    const ceoAgentRow = await db
      .select({ id: agents.id, companyId: agents.companyId, name: agents.name, adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(eq(agents.id, ceoAgentId))
      .then((rows) => rows[0] ?? null);
    const actOnBehalfEnabled =
      room.projectId == null &&
      seatedAdvisors.length === 0 &&
      !endingBrainstorm &&
      !replyToAgentMessageId;
    const understandingBundle = await assembleWorkingUnderstanding(db, {
      surface: "facilitator_stream",
      companyId: room.companyId,
      roomId,
      roomTitle: room.title,
      roomProjectId: room.projectId,
      roomMetadata: room.metadata as Record<string, unknown> | null,
      knowledgeUtterance: userMessage.body,
      skillsUtterance: messageBody,
      actorUserId: actor.userId,
      ceoAgentRow,
      actOnBehalfEnabled,
      historyMetadata: history.map((message) => ({
        metadata: message.metadata as Record<string, unknown> | null,
      })),
    });
    const {
      companyStateMarkdown,
      knowledgeMarkdown,
      promptOptions: understandingPromptOptions,
    } = buildFacilitatorPromptInputsFromBundle(understandingBundle);

    let effectiveSummarizeIssueId = summarizeCompletedIssueId;
    let effectiveCompletionSummaryMessageId = completionSummaryMessageId;
    let recommendationJustAccepted = false;
    let verbalAcceptFailed = false;
    const historyForAffirmation = history.map((message) => ({
      id: message.id,
      authorType: message.authorType,
      authorUserId: message.authorUserId,
      authorAgentId: message.authorAgentId,
      body: message.body,
      metadata: message.metadata as Record<string, unknown> | null,
    }));
    if (!retryUserMessageId && !endingBrainstorm) {
      const pendingRec = detectPendingRecommendationAffirmation({
        history: historyForAffirmation,
        userMessageBody: messageBody,
        ceoAgentId,
      });
      if (pendingRec) {
        try {
          await service.acceptRoomRecommendation(roomId, pendingRec.messageId, {}, actor);
          recommendationJustAccepted = true;
        } catch (error) {
          // Surfaced, never swallowed: the founder said yes and nothing ran.
          // The prompt gets an explicit failure note so the reply says so
          // plainly instead of acknowledging work that never started.
          verbalAcceptFailed = true;
          logger.warn(
            { err: error, roomId, messageId: pendingRec.messageId },
            "conference room verbal recommendation accept failed",
          );
        }
      }
    }
    if (
      !recommendationJustAccepted &&
      !effectiveSummarizeIssueId &&
      !retryUserMessageId &&
      !endingBrainstorm
    ) {
      const detection = await detectCompletedIssueSummaryAffirmation({
        history: historyForAffirmation,
        userMessageBody: messageBody,
        ceoAgentId,
        resolveIssueByIdentifier: async (identifier) => {
          const issue = await issueService(db).getByIdentifier(identifier);
          if (!issue || issue.companyId !== room.companyId) return null;
          return {
            id: issue.id,
            status: issue.status,
            identifier: issue.identifier ?? null,
          };
        },
      });
      if (detection) {
        effectiveSummarizeIssueId = detection.issueId;
        effectiveCompletionSummaryMessageId =
          effectiveCompletionSummaryMessageId ?? detection.completionSummaryMessageId;
        if (effectiveCompletionSummaryMessageId) {
          try {
            await service.acceptCompletionSummaryPrompt(
              roomId,
              effectiveCompletionSummaryMessageId,
              actor,
            );
          } catch {
            // Prompt may already be accepted/dismissed.
          }
        }
      }
    }

    const completedIssueContext = effectiveSummarizeIssueId
      ? (await service.buildCompletedIssueContextMarkdown(room.companyId, effectiveSummarizeIssueId))
          ?? undefined
      : undefined;

    const facilitatingSeatedAdvisors =
      !replyToAgentMessageId &&
      advisorMentionsAfterFacilitatorFirst({
        body: messageBody,
        conversationMode,
        facilitator: { agentId: ceoAgentId, name: ceoAgentRow?.name ?? "CEO" },
        advisors: seatedAdvisors.map((advisor) => ({
          agentId: advisor.agentId,
          name: advisor.name,
        })),
      }).length > 0;
    const respondingToAdvisorHandoff = Boolean(replyToAgentMessageId);
    // Deterministic delegation recognition, computed once for the whole turn:
    // the directive seam reads it pre-stream and the finalize path enforces
    // delegation dominance post-stream. Founder utterances only.
    const delegationIntent = respondingToAdvisorHandoff
      ? null
      : detectDelegationIntent(messageBody);
    // Track C2: governed app/capability intent (provider-neutral). Mutual
    // exclusion — delegation wins first. Never host→browser.
    const governedCapabilityIntent =
      respondingToAdvisorHandoff || delegationIntent
        ? null
        : detectGovernedCapabilityIntent(messageBody);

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

    const releaseSlot = streamSlot.release;
    let slotReleased = false;
    const releaseStreamSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      releaseSlot();
    };
    const releaseFloor = roomFloor.release;
    let floorReleased = false;
    const releaseRoomFloor = () => {
      if (floorReleased) return;
      floorReleased = true;
      releaseFloor();
    };

    const abortController = new AbortController();
    const unregisterStreamAbort = registerConferenceRoomStreamAbort(roomId, abortController);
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

    const finalize = async (
      errorMessage?: string,
      options?: { forceStopped?: boolean },
    ) => {
      clearTimeout(llmTimeout);
      unregisterStreamAbort();
      releaseStreamSlot();
      releaseRoomFloor();
      const forceStopped = options?.forceStopped === true || isConferenceRoomForceStopAbort(abortController.signal);
      const processed = await processFacilitatorActOnBehalf({
        db,
        service,
        companyId: room.companyId,
        sourceRoomId: roomId,
        actor,
        fullResponse,
        actOnBehalfEnabled: actOnBehalfEnabled && !forceStopped,
        accessibleRooms,
        loadUserLabels: (messages) => loadRoomUserLabels(db, messages),
        synthesize: {
          provider: resolvedLlm.provider,
          model: resolvedLlm.model,
          apiKey: resolvedLlm.apiKey,
          apiBaseUrl: resolvedLlm.apiBaseUrl,
          bedrock: resolvedLlm.bedrock,
          systemPrompt: facilitatorSystemPrompt,
          messages: llmMessages,
          signal: abortController.signal,
        },
        onSynthesisChunk: writeChunk,
      });
      const parsedResponsibility = parseRoomResponsibility(processed.cleanedResponse);
      const { cleanedBody: afterResponsibility } = parsedResponsibility;
      const { cleanedBody, recommendation } = parseRoomRecommendation(afterResponsibility);
      // Observable, never silent: the model emitted a recommendation block the
      // parser could not read (bad JSON, missing title, invalid org change).
      // Without this line, the card vanishes with no trace anywhere.
      const recommendationParseFailed =
        recommendation == null && afterResponsibility.includes("%%RECOMMENDATION%%");
      if (recommendationParseFailed) {
        logger.warn(
          { roomId, triggerMessageId: userMessage.id },
          "facilitator reply carried a recommendation block that failed to parse",
        );
      }
      const investigationResolution = resolveTreatAsInvestigationWithFinalize({
        parsed: parsedResponsibility,
        humanText: messageBody,
        assistantText: cleanedBody,
        hasTaskRecommendation: recommendation != null,
      });
      const investigationGated = applyInvestigationQuietCompetenceGate({
        humanText: messageBody,
        assistantText: cleanedBody,
        recommendation,
        // Force the investigation gate from the CLASSIFICATION, not its
        // provenance. Keying on source alone forced investigation on every
        // turn carrying a valid %%RESPONSIBILITY%% block (mandatory on every
        // reply), including the treatAsInvestigation:false kinds, and the gate
        // then dropped recommendations of every kind - which made the only
        // structural path Proxy has (an organization_change card the human
        // accepts) unreachable. Equivalent on all other paths: synthesized
        // defaults and theater rescue only resolve with treatAsInvestigation
        // true, and the remaining sources reach the gate's own intent check
        // with the same input.
        // Structured classification is authority when the model emitted a valid
        // %%RESPONSIBILITY%% block; the legacy heuristic is only the bridge for
        // turns without one. `false` from a valid block suppresses the heuristic,
        // so a structural ask phrased as a question keeps its card.
        treatAsInvestigation: resolveGateTreatAsInvestigation(investigationResolution),
      });
      const userAffirmedWithoutPendingRec =
        !recommendationJustAccepted &&
        isAffirmativeUserReply(messageBody) &&
        detectPriorTaskOfferWithoutPendingRec({
          history: historyForAffirmation,
          ceoAgentId,
        });
      const userAffirmedAfterInvestigationAck =
        !recommendationJustAccepted &&
        (isAffirmativeUserReply(messageBody) || isSoftAckUserReply(messageBody)) &&
        detectPriorOwnedInvestigationAck({
          history: historyForAffirmation,
          ceoAgentId,
        });
      const approvalGated = applyApprovalExecutionGates({
        assistantText: investigationGated.assistantText,
        recommendation: investigationGated.recommendation,
        recommendationJustAccepted,
        userAffirmedWithoutPendingRec,
        userAffirmedAfterInvestigationAck,
      });
      const filteredRecommendation = filterRecommendationForMode(
        approvalGated.recommendation,
        conversationMode,
      );
      // Delegation dominance (founder invariant, replay-7): once delegation is
      // deterministically recognized, Proxy self-execution is prohibited for
      // the turn. The governed delegation object must either materialize or
      // explicitly fail with the unresolved requirement. No third state.
      // Includes Track C2/C3 capability_* outcomes alongside delegation outcomes.
      let delegationOutcome:
        | "primary"
        | "materialized"
        | "missing_decision"
        | "error"
        | `capability_${string}`
        | null = null;
      let delegationRecommendation = filteredRecommendation;
      let delegationAssistantText = approvalGated.assistantText;
      // Continuation resumption (P2a): the founder said "continue"; the only
      // legitimate outcomes are advancing the EXISTING work, surfacing its
      // one genuine blocker, or an honest error. Never a card, never a
      // duplicate, never prose theater — the model's output is discarded.
      let resumeOutcomeKind: string | null = null;
      let resumeIssueId: string | null = null;
      let explicitNotFound = false;
      // Ambiguous STT-mangled ID (founder regression 2026-08-10): MUTATE
      // NOTHING, ask exactly ONE clarification, and persist a durable reference
      // (referencedWork + clarifyResumeReopen marker, written into this reply's
      // metadata below) so the founder's "yes" binds and resumes the RIGHT task.
      // No state/action prose — only the question (fabrication guard).
      let explicitClarifyReference: {
        issueId: string;
        identifier: string | null;
        title: string;
      } | null = null;
      if (explicitClarify && !forceStopped && !errorMessage) {
        const suggested = explicitClarify.suggested;
        delegationAssistantText =
          `I want to run the right one. Did you mean ${suggested.identifier}? ` +
          `Say yes and I'll pick it back up.`;
        delegationRecommendation = null;
        explicitClarifyReference = {
          issueId: suggested.issueId,
          identifier: suggested.identifier,
          title: suggested.title,
        };
        logger.info(
          {
            roomId,
            triggerMessageId: userMessage.id,
            suggested: suggested.identifier,
            alternatives: explicitClarify.alternatives,
          },
          "explicit work command ambiguous; clarifying (no mutation)",
        );
      }
      // AMBIGUOUS natural reference (matrix 18): the founder named work in
      // English and TWO real durable items are equally good readings of it.
      // Fail closed exactly as the mangled-identifier path does — ONE question,
      // ZERO mutations, no dispatch, floor left open. No `referencedWork` is
      // persisted on purpose: a bare "yes" cannot disambiguate between two
      // candidates, and binding one of them would be the guess this whole path
      // exists to refuse. The founder names which one; that names it durably.
      let naturalReferentClarifyIssueIds: string[] | null = null;
      if (naturalWorkReference?.kind === "ambiguous" && !forceStopped && !errorMessage) {
        const [first, second] = naturalWorkReference.candidates;
        const firstSubject = deriveWorkSubject(first!.title, first!.identifier);
        const secondSubject = deriveWorkSubject(second!.title, second!.identifier);
        delegationAssistantText =
          `I want to look at the right one — do you mean ${firstSubject} or ` +
          `${secondSubject}?`;
        delegationRecommendation = null;
        naturalReferentClarifyIssueIds = naturalWorkReference.candidates.map(
          (candidate) => candidate.issueId,
        );
        logger.info(
          {
            roomId,
            triggerMessageId: userMessage.id,
            candidateIssueIds: naturalReferentClarifyIssueIds,
          },
          "natural work reference ambiguous; clarifying (no mutation)",
        );
      }
      if (explicitWorkCommand?.kind === "not_found" && !forceStopped && !errorMessage) {
        // Definitive inability, stated with the durable reason — never the
        // generic lookup machinery (founder ruling, rerun replay).
        explicitNotFound = true;
        delegationAssistantText =
          `I couldn't find a task with the ID ${explicitWorkCommand.identifier}, ` +
          `so I haven't changed anything.`;
        delegationRecommendation = null;
        logger.info(
          { roomId, triggerMessageId: userMessage.id, identifier: explicitWorkCommand.identifier },
          "explicit work command target not found",
        );
      }
      // Ambiguous clarify never resumes: it is a question, not a command.
      const resumeTarget = explicitClarify ? null : explicitWorkTarget ?? continuationTarget;
      if (resumeTarget && !forceStopped && !errorMessage) {
        const resume = await resumeCommitmentWork(db, {
          companyId: room.companyId,
          roomId,
          target: resumeTarget,
          explicitCommand: Boolean(explicitWorkTarget),
          // A confirmed clarify/reopen affirmative reopens terminal work.
          allowReopen: Boolean(resumeTarget.reopenConfirmed),
          requestedExecutorPhrase: explicitWorkTarget
            ? delegationIntent?.actorPhrase ?? null
            : null,
          continuationMessageId: userMessage.id,
          continuationBody: messageBody,
          actorUserId: actor.userId ?? null,
          updateIssue: (issueId, data) => issueService(db).update(issueId, data),
          queueWake: async (issue) =>
            queueIssueAssignmentWakeup({
              heartbeat,
              issue,
              reason: "issue_assigned",
              mutation: "commitment_resume",
              contextSource: "conference_room.continuation.resume",
              requestedByActorType: "user",
              requestedByActorId: actor.userId ?? null,
            }),
        });
        resumeOutcomeKind = resume.kind;
        resumeIssueId = "issueId" in resume ? resume.issueId : null;
        delegationAssistantText = resume.prose;
        delegationRecommendation = null;
        logger.info(
          { roomId, triggerMessageId: userMessage.id, resumeOutcome: resume.kind },
          "continuation resume outcome",
        );
      }
      // Briefing answer (P2b slice 2): receipts in, chief-of-staff prose out.
      // The model's output is discarded; if the record holds no substantive
      // report, ONE durable action is taken (clarification comment) and the
      // prose says exactly what was done — never "I'll follow up" theater.
      let briefingAnswerKind: string | null = null;
      let briefingAnswerIssueId: string | null = null;
      let briefingAnswerCommentId: string | null = null;
      if (briefingQuestionTarget && !forceStopped && !errorMessage) {
        const answer = await answerBriefingQuestion(db, {
          companyId: room.companyId,
          target: briefingQuestionTarget,
          actorUserId: actor.userId ?? null,
          postComment: async (issueId, body) => {
            const rows = await db
              .insert(issueComments)
              .values({ companyId: room.companyId, issueId, body })
              .returning();
            return { id: rows[0]!.id };
          },
        });
        briefingAnswerKind = answer.kind;
        briefingAnswerIssueId = answer.issueId;
        briefingAnswerCommentId = "commentId" in answer ? answer.commentId : null;
        delegationAssistantText = answer.prose;
        delegationRecommendation = null;
        logger.info(
          { roomId, triggerMessageId: userMessage.id, briefingAnswerOutcome: answer.kind },
          "briefing answer outcome",
        );
      }
      if (
        governedCapabilityIntent &&
        !explicitWorkCommand &&
        !forceStopped &&
        !errorMessage
      ) {
        // Track C2 dominance: durable work + real Catalog resolve; structured
        // unresolved blocks — never conversational denial / site-binding.
        const capabilityWork = await runGovernedCapabilityWork({
          db,
          companyId: room.companyId,
          roomId,
          originMessageId: userMessage.id,
          utterance: messageBody,
          createdByUserId: actor.userId ?? null,
        });
        if (capabilityWork.outcome !== "no_intent") {
          delegationOutcome = `capability_${capabilityWork.outcome}`;
          delegationAssistantText = capabilityWork.prose;
          delegationRecommendation = null;

          // Track C3: resolved Catalog → GCR → Auth Need Access (stop before Face ID).
          if (
            capabilityWork.outcome === "resolved" &&
            capabilityWork.catalog?.status === "resolved"
          ) {
            const ceoRow = await db
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(eq(agents.companyId, room.companyId), eq(agents.role, "ceo")),
              )
              .then((rows) => rows[0] ?? null);
            if (!ceoRow?.id) {
              delegationAssistantText =
                `${capabilityWork.prose} Auth Need Access was not requested: no facilitator agent.`;
              delegationOutcome = "capability_resolved_no_subject";
            } else {
              const needAccess = await runGovernedCapabilityNeedAccess({
                db,
                issueId: capabilityWork.issueId,
                companyId: room.companyId,
                subjectAgentId: ceoRow.id,
                utterance: messageBody,
                catalogResolve: capabilityWork.catalog as {
                  status: "resolved";
                  application: {
                    authorizedApplicationId: string;
                    displayName: string;
                    trustTier: string;
                    derivedOrigins: string[];
                    capabilityClasses?: string[];
                    matchedCapabilityClasses?: string[];
                    operationHint?: string;
                  };
                },
              });
              delegationAssistantText = `${capabilityWork.prose} ${needAccess.prose}`;
              delegationOutcome =
                needAccess.outcome === "need_access_pending"
                  ? "capability_need_access_pending"
                  : `capability_need_access_${needAccess.code}`;
            }
          }

          logger.info(
            {
              roomId,
              triggerMessageId: userMessage.id,
              capabilityOutcome: capabilityWork.outcome,
              issueId: capabilityWork.issueId,
              catalogCode:
                capabilityWork.outcome === "unresolved"
                  ? capabilityWork.code
                  : "resolved",
            },
            "governed capability turn outcome",
          );
        }
      } else if (delegationIntent && !explicitWorkCommand && !forceStopped && !errorMessage) {
        if (filteredRecommendation) {
          delegationOutcome = "primary";
        } else {
          // Same transport routing as the primary facilitator call. Replay 8
          // failed twice with a provider 401 because the recovery call went
          // direct while production routes model traffic through the
          // platform transport.
          const judgmentChat = async (
            judgmentSystemPrompt: string,
            judgmentMessages: LlmChatMessage[],
          ): Promise<string> => {
            if (useFacilitatorPhantom) {
              let collected = "";
              await streamViaPhantom({
                db,
                companyId: room.companyId,
                systemPrompt: judgmentSystemPrompt,
                messages: judgmentMessages,
                signal: abortController.signal,
                onChunk: (text) => {
                  collected += text;
                },
                provider: resolvedLlm.provider,
                model: resolvedLlm.model,
                platformFundingReason:
                  phantomRouteFacilitator.route === "phantom_platform"
                    ? phantomRouteFacilitator.platformFundingReason
                    : undefined,
              });
              return collected;
            }
            return streamBoardChatLlm({
              provider: resolvedLlm.provider,
              model: resolvedLlm.model,
              apiKey: resolvedLlm.apiKey,
              apiBaseUrl: resolvedLlm.apiBaseUrl,
              bedrock: resolvedLlm.bedrock,
              systemPrompt: judgmentSystemPrompt,
              messages: judgmentMessages,
              signal: abortController.signal,
              onChunk: () => {},
            });
          };
          const materialization = await materializeDelegationRecommendation(judgmentChat, {
            actorPhrase: delegationIntent.actorPhrase,
            userMessageBody: messageBody,
            roster: (understandingBundle.company.snapshot?.agents ?? []).map((agent) => ({
              name: agent.name,
              role: agent.role,
              status: agent.status,
            })),
            // Only the resolved turn-home project is offered; the request
            // must clearly belong to it or the card carries no project and
            // the existing accept path owns scope resolution.
            projectNames: understandingBundle.project.turnHome
              ? [understandingBundle.project.turnHome.projectName]
              : undefined,
          });
          delegationOutcome = materialization.outcome;
          delegationAssistantText = materialization.prose;
          if (materialization.outcome === "materialized") {
            delegationRecommendation = materialization.recommendation;
          }
        }
        logger.info(
          { roomId, triggerMessageId: userMessage.id, delegationOutcome },
          "delegation turn outcome",
        );
      }
      // No-refetch rule: adequacy, query, and result come from the bundle the
      // prompt was built from — never recomputed against a second retrieval.
      const knowledgeAdequacy = understandingBundle.knowledge.adequacy;
      const ownedWorkProjectId = understandingBundle.project.turnHome?.projectId;
      // Delegation dominance means the owned-work gate has NO jurisdiction on
      // a delegation turn: it is bypassed entirely, not merely flagged. Its
      // fail-closed branch reads rawAssistantText (the primary model's
      // deferral prose) with no delegation awareness and would clobber the
      // governed outcome with the "couldn't start a background look-up" gap
      // string on exactly the replay-7 shape (review finding B1, run-proven).
      const ownedWorkGated: Awaited<ReturnType<typeof applyOwnedWorkInvestigationEnqueue>> =
        delegationIntent ||
        governedCapabilityIntent ||
        continuationTarget ||
        briefingQuestionTarget ||
        explicitWorkCommand
          ? {
              assistantText: delegationAssistantText,
              recommendation: delegationRecommendation,
              ownedWorkJobId: null,
              knowledgeOutcome: "passthrough",
            }
          : await applyOwnedWorkInvestigationEnqueue(db, {
              companyId: room.companyId,
              roomId,
              triggerMessageId: userMessage.id,
              userId: actor.userId,
              humanText: messageBody,
              messages: historyForAffirmation.map((message) => ({
                authorType: message.authorType,
                body: message.body,
              })),
              knowledgeResult: understandingBundle.knowledge.result,
              knowledgeAdequacy,
              knowledgeQuery: understandingBundle.knowledge.query,
              assistantText: delegationAssistantText,
              rawAssistantText: cleanedBody,
              recommendation: delegationRecommendation,
              projectId: ownedWorkProjectId,
              treatAsInvestigation: investigationResolution.treatAsInvestigation,
              responsibility: investigationResolution.responsibility,
              blockValid: investigationResolution.blockValid,
              understandingVerdict: understanding?.verdict,
            });
      const cleanedResponse = ownedWorkGated.assistantText;
      const postRecommendation = ownedWorkGated.recommendation;
      // Observability only: count turns that promise execution with nothing
      // backing them. Never blocks and never rewrites the reply.
      const commitmentLint = detectUnbackedExecutionPromise({
        assistantText: cleanedResponse,
        hasRecommendation: postRecommendation != null,
        hasActionRecord: ownedWorkGated.ownedWorkJobId != null || recommendationJustAccepted,
      });
      if (commitmentLint.flagged) {
        logger.info(
          {
            companyId: room.companyId,
            roomId,
            userMessageId: userMessage.id,
            marker: commitmentLint.marker,
            promiseClass: commitmentLint.promiseClass,
            surface: "facilitator_stream",
          },
          "conference room unbacked execution promise",
        );
      }
      // Offer lint (log-only, sibling of the commitment lint): a prose offer
      // of assignable work without an attached recommendation card is exactly
      // the shape that stranded the founder's "Yes" on 2026-08-08. Measured
      // first, then designed against.
      if (postRecommendation == null && !recommendationJustAccepted) {
        const proseOffer = detectAssignableWorkOffer(cleanedResponse ?? "");
        if (proseOffer) {
          // Booleans and ids only, like the commitment lint: never content.
          logger.info(
            {
              companyId: room.companyId,
              roomId,
              userMessageId: userMessage.id,
              surface: "facilitator_stream",
            },
            "conference room prose work offer without card",
          );
        }
      }
      const knowledgeReceipt = buildKnowledgeReceipt({
        companyId: room.companyId,
        query: understandingBundle.knowledge.query,
        result: understandingBundle.knowledge.result,
        adequacy: knowledgeAdequacy,
        disposition: knowledgeReceiptDispositionForOutcome(ownedWorkGated.knowledgeOutcome),
      });
      const understandingReceipt = understanding
        ? buildUnderstandingReceipt(understandingBundle, understanding)
        : undefined;
      // ── RECEIPTS-OR-SILENCE GATE (founder-approved, 2026-08-11) ──────────
      // The last check before a reply persists: if the outgoing text asserts
      // operational facts (assignment, execution, completion, counts,
      // in-flight work, notification promises — see operational-claims.ts)
      // that NO durable evidence produced this turn licenses, the reply is
      // REPLACED deterministically. Production fixture: the committed
      // fragment "on van 241." reached the model with no deterministic
      // handler, and the model paraphrased an hour-old resume template into
      // "Shirley Nguyen is currently assigned to rerun the task VAN-241.
      // I'll update you once there are findings from her investigation." —
      // fabricated (and stale-false) assignment + execution + notification
      // claims with empty metadata: no receipt, no mutation, no wakeup.
      //
      // Deterministic-handler turns are licensed by definition — their prose
      // is authored by the state machine that just produced the receipts
      // (resume/clarify/not-found/briefing/delegation/owned-work/accept/
      // summary). The gate judges only unlicensed MODEL text. Replacement is
      // never silent: a fabricationGateReceipt + INFO log always record what
      // was blocked. Handoff turns (advisor-authored context) are observed,
      // not replaced — enforcement wording is founder-utterance-shaped.
      let finalResponse = cleanedResponse;
      let finalRecommendation = postRecommendation;
      let fabricationGateReceipt: FabricationGateReceipt | null = null;
      const approvalsPendingCount =
        understandingBundle.company.snapshot?.pendingApprovals?.length ?? null;
      const deterministicallyLicensedTurn = Boolean(
        explicitClarifyReference ||
          // The ambiguous-referent question is deterministic prose that asserts
          // nothing operational — it asks which of two real items was meant.
          // Gating it would replace an honest question with the reprompt.
          naturalReferentClarifyIssueIds ||
          explicitNotFound ||
          resumeOutcomeKind ||
          briefingAnswerKind ||
          // Delegation: materialized/missing_decision/error prose is authored
          // by the governed machinery. Outcome "primary" keeps the MODEL's
          // own prose alongside its card, so it is NOT exempt — the gate
          // judges it with delegation+card evidence (which licenses
          // offer/dispatch narration but never completion or counts).
          // Adversarial review finding 6.
          (delegationOutcome && delegationOutcome !== "primary") ||
          ownedWorkGated.ownedWorkJobId ||
          recommendationJustAccepted ||
          // Investigation-ack affirmation: the approval-execution gate has
          // already substituted the deterministic pending ack ("Still looking
          // — I'll notify you when I have it.") and the voice session closes
          // on it; gating would replace an honest ack with a reprompt while
          // the metadata said idle.
          //
          // NOTE deliberately NOT exempt: userAffirmedWithoutPendingRec. Its
          // no-recommendation branch keeps full model prose after
          // theater-stripping with nothing durable behind it — the documented
          // 2026-08-08 stranded-yes shape ("Great — I've kicked it off;
          // Shirley's on it.") must stay gated. The with-card branch is
          // licensed by recommendationAttached; honest no-card replies
          // classify clean (re-review must-fix 1).
          userAffirmedAfterInvestigationAck ||
          // Verbal-accept failure: the prompt directs the model to state the
          // failure plainly and the turn carries the durable
          // verbalAcceptFailed marker; an honest "I'll retry the filing"
          // must not be replaced with a reprompt (adversarial review
          // finding 7).
          verbalAcceptFailed ||
          effectiveSummarizeIssueId ||
          endingBrainstorm ||
          // NOTE deliberately NOT exempt: retryUserMessageId. A retry
          // replays the original utterance with every deterministic handler
          // disabled — pure model text. Exempting it replayed the production
          // fabrication ungated (adversarial review finding 4).
          errorMessage ||
          forceStopped,
      );
      if (finalResponse && !deterministicallyLicensedTurn) {
        const unlicensedClaims = findUnlicensedOperationalClaims({
          spokenText: finalResponse,
          evidence: {
            delegationOutcome,
            recommendationAttached: finalRecommendation != null,
            knowledgeAnsweredInline: ownedWorkGated.knowledgeDisposition === "answered_inline",
            approvalsPendingCount,
          },
        });
        if (unlicensedClaims.length > 0) {
          // ── ENFORCEMENT ENVELOPE (founder rule, 2026-08-11 second ruling) ──
          // "Operational enforcement should be strict when Proxy is acting on
          //  durable Paperclip work; normal conversation should not require
          //  mutation receipts."
          //
          // The first cut of this gate enforced on EVERY model turn, and the
          // classifier's (deliberate, necessary) recall then replaced ordinary
          // CEO strategy prose — "Three tasks stand out as the highest
          // leverage", "We're on it as a company priority this quarter",
          // "Good to go from my side" — with the reprompt line. Real harm, in
          // production. So the classifier keeps its recall and ENFORCEMENT
          // narrows: replace only inside the durable-work envelope; outside
          // it, observe (receipt + INFO log) and ship the reply untouched.
          //
          // The incident this gate was built for is INSIDE the envelope: "on
          // van 241." resolves a durable work ID, so it stays fully
          // fail-closed. See isDurableWorkTurn in operational-claims.ts.
          //
          // The utterance's work-ID resolution is BOTH the first envelope
          // signal and the clarify target, so it is resolved once, READ-ONLY,
          // with the explicit-work-command candidate machinery. On the clarify
          // path referencedWork + clarifyResumeReopen persist below, so the
          // founder's "yes" binds to the RIGHT task through the existing
          // continuation settlement (#287).
          //
          // Handoff turns (advisor-authored context) were already observe-only
          // — enforcement wording is founder-utterance-shaped — and stay so.
          const reference = respondingToAdvisorHandoff
            ? null
            : await resolveWorkIdReference(db, {
                companyId: room.companyId,
                body: messageBody,
              });
          const referenceTarget =
            reference?.kind === "target"
              ? reference.target
              : reference?.kind === "clarify"
                ? reference.suggested
                : null;
          const durableWorkTurn =
            !respondingToAdvisorHandoff &&
            isDurableWorkTurn({
              utteranceResolvesWorkId: referenceTarget != null,
              // REFERENT-keyed, not identifier-keyed: the founder named durable
              // work in English and it resolved against real rows. A fabricated
              // claim about "the organization view refresh" is now as
              // unlicensed as one about VAN-241.
              //
              // In practice this arm is carried by MENTION mode. An anchored
              // reference ("what happened to that organization view issue?")
              // resolves a target, gets answered from the record's receipts,
              // and is deterministically licensed — so it never reaches the
              // gate at all. What reaches the gate is the founder referencing
              // durable work while saying something that is not a question,
              // which is exactly where an unbacked claim used to ship.
              utteranceResolvesWorkReferent:
                naturalWorkReference != null ||
                (await resolveWorkReferentMention(db, {
                  companyId: room.companyId,
                  body: messageBody,
                })) != null,
              // Handlers that RAN but did not exempt the turn (the exempt ones
              // never reach here — see deterministicallyLicensedTurn above).
              // Their presence proves the turn is about durable work even when
              // the prose beside them is the model's.
              deterministicHandlerRan: Boolean(
                delegationIntent ||
                  delegationOutcome ||
                  explicitWorkCommand ||
                  continuationTarget ||
                  briefingQuestionTarget ||
                  offerSettlement ||
                  // The 2026-08-08 stranded-yes shape: the founder affirmed
                  // Proxy's own prior offer of assignable work and nothing
                  // durable exists behind it. That is a work turn.
                  userAffirmedWithoutPendingRec,
              ),
              referencesDurableWorkObject: await (async () => {
                if (resumeIssueId != null) return true;
                // Two-step, so the prefix read only happens when something
                // identifier-SHAPED is actually present: confirm the shape
                // first, then confirm it is THIS company's prefix. Otherwise
                // ordinary business tokens ("SOC-2", "COVID-19", "ISO-9001")
                // would pull a purely conversational turn into fail-closed
                // enforcement.
                if (
                  !mentionsDurableWorkIdentifier(messageBody) &&
                  !mentionsDurableWorkIdentifier(finalResponse)
                ) {
                  return false;
                }
                const issuePrefix = await db
                  .select({ issuePrefix: companies.issuePrefix })
                  .from(companies)
                  .where(eq(companies.id, room.companyId))
                  .then((rows) => rows[0]?.issuePrefix ?? null);
                return (
                  mentionsDurableWorkIdentifier(messageBody, issuePrefix) ||
                  mentionsDurableWorkIdentifier(finalResponse, issuePrefix)
                );
              })(),
              recommendationAttached: finalRecommendation != null,
            });
          if (!durableWorkTurn) {
            // OBSERVE-ONLY. Classify, record, ship the reply UNMODIFIED.
            fabricationGateReceipt = { blockedClaims: unlicensedClaims, action: "observed" };
            logger.info(
              {
                roomId,
                triggerMessageId: userMessage.id,
                blockedClaims: unlicensedClaims,
                conversationMode,
                observedReason: respondingToAdvisorHandoff
                  ? "advisor_handoff"
                  : "outside_durable_work_envelope",
                // MEASUREMENT ONLY — never an enforcement input on this merge.
                // The claim classes that assert Proxy IS acting on durable
                // work. Enforcing on them alone destroyed 22 of 25 ordinary
                // CEO sentences in review ("I'll circle back on that.", "We
                // moved it to next quarter.", "We filed the S-1."), which is
                // the founder's rule violated in the other direction. The
                // follow-up lane conjoins this with a WORK REFERENT live in
                // the room; this field is how that lane sizes the population
                // before it enforces on anything.
                narratesWorkExecution: narratesDurableWorkExecution(unlicensedClaims),
                surface: respondingToAdvisorHandoff
                  ? "facilitator_stream_handoff"
                  : "facilitator_stream",
              },
              "receipts-or-silence gate observed unlicensed operational claims (not replaced)",
            );
          } else {
            if (referenceTarget) {
              explicitClarifyReference = {
                issueId: referenceTarget.issueId,
                identifier: referenceTarget.identifier,
                title: referenceTarget.title,
              };
              finalResponse =
                `I only caught part of that. Did you want me to rerun ` +
                `${referenceTarget.identifier ?? referenceTarget.title}?`;
              fabricationGateReceipt = { blockedClaims: unlicensedClaims, action: "clarify" };
            } else {
              finalResponse = "I didn't catch enough to act on that. Could you say it again?";
              fabricationGateReceipt = { blockedClaims: unlicensedClaims, action: "reprompt" };
            }
            finalRecommendation = null;
            logger.info(
              {
                roomId,
                triggerMessageId: userMessage.id,
                blockedClaims: unlicensedClaims,
                action: fabricationGateReceipt.action,
                conversationMode,
                referencedIssueId: explicitClarifyReference?.issueId ?? null,
                surface: "facilitator_stream",
              },
              "receipts-or-silence gate replaced unlicensed operational reply",
            );
          }
        }
      }
      // Canonical approvals projection receipt: when a count claim ships on a
      // model turn, the projection that licensed it is stamped into the reply
      // metadata so the spoken number stays provable from durable state.
      const approvalsProjectionReceipt =
        !deterministicallyLicensedTurn &&
        // Only ENFORCEMENT suppresses the stamp. An observe-only receipt means
        // some OTHER class was merely recorded; the count still shipped and
        // still needs the projection that licenses it, or the persisted row
        // fails the scenario-contract's own backed-claims invariant.
        //
        // CONFIRMED INTENTIONAL, and the one place this change is NOT a strict
        // subset of prior behavior (adversarial review): advisor-handoff turns
        // were already observe-only before this lane, so a handoff reply that
        // spoke a count previously lost its projection stamp and now keeps it.
        // That is metadata only — it can never alter what the founder reads —
        // and it cannot launder a fabricated count, because the stamp records
        // the TRUE projected number and countClaimLicensed still requires the
        // spoken number to equal it. Keeping provenance on a turn we merely
        // observed is the same principle that motivated the fix.
        fabricationGateReceipt?.action !== "clarify" &&
        fabricationGateReceipt?.action !== "reprompt" &&
        approvalsPendingCount != null &&
        finalResponse &&
        detectOperationalClaims(finalResponse).includes("count")
          ? { pendingCount: approvalsPendingCount }
          : null;
      let assistantMessageId: string | null = null;
      if ((finalResponse || finalRecommendation) && !forceStopped) {
        try {
          const facilitatorExtraMetadata = {
            ...(ownedWorkGated.ownedWorkJobId
              ? {
                  voiceDisposition: "idle" as const,
                  ownedWorkJobId: ownedWorkGated.ownedWorkJobId,
                }
              : userAffirmedAfterInvestigationAck ||
                  resumeOutcomeKind === "resumed" ||
                  resumeOutcomeKind === "already_running" ||
                  explicitNotFound ||
                  (explicitWorkTarget && resumeOutcomeKind === "error") ||
                  briefingAnswerKind === "answered" ||
                  briefingAnswerKind === "asked_worker"
                ? // Async handoff ends the synchronous conversation (founder
                  // rule, live-resume finding 2): once the work is durably
                  // resumed and Proxy said it will return with the result,
                  // the session closes instead of cycling listen/think.
                  // decision_needed and error keep the floor open: a question
                  // is pending.
                  { voiceDisposition: "idle" as const }
                : {}),
            ...(knowledgeReceipt ? { knowledgeReceipt } : {}),
            ...(delegationOutcome
              ? {
                  delegationReceipt: {
                    actorPhrase: delegationIntent!.actorPhrase,
                    outcome: delegationOutcome,
                  },
                }
              : {}),
            ...(resumeOutcomeKind
              ? {
                  resumeReceipt: {
                    issueId: resumeIssueId,
                    outcome: resumeOutcomeKind,
                    ...(explicitWorkTarget ? { command: "explicit_id" as const } : {}),
                  },
                }
              : explicitNotFound
                ? {
                    resumeReceipt: {
                      issueId: null,
                      outcome: "not_found" as const,
                      command: "explicit_id" as const,
                    },
                  }
                : {}),
            // Clarify: persist the durable reference + reopen marker so the
            // founder's "yes" binds to the RIGHT task and may reopen it. The
            // floor stays OPEN (no voiceDisposition: "idle") — a question is
            // pending — and nothing was mutated.
            ...(explicitClarifyReference
              ? {
                  referencedWork: explicitClarifyReference,
                  clarifyResumeReopen: true as const,
                  resumeReceipt: {
                    issueId: explicitClarifyReference.issueId,
                    outcome: "clarify" as const,
                    command: "explicit_id" as const,
                  },
                }
              : {}),
            // Work-referent provenance: WHICH durable rows the founder's
            // English reference resolved to, and how it was read. Never a
            // licence on its own — it records that the referent path acted, so
            // a turn can be audited back to the rows it selected.
            ...(naturalWorkReference
              ? {
                  workReferentReceipt:
                    naturalWorkReference.kind === "resolved"
                      ? {
                          outcome: "resolved" as const,
                          issueId: naturalWorkReference.candidate.issueId,
                          matchedVia: naturalWorkReference.candidate.matchedVia,
                        }
                      : {
                          outcome: "ambiguous" as const,
                          candidateIssueIds: naturalWorkReference.candidates.map(
                            (candidate) => candidate.issueId,
                          ),
                        },
                }
              : {}),
            ...(briefingAnswerKind
              ? {
                  briefingAnswerReceipt: {
                    issueId: briefingAnswerIssueId,
                    outcome: briefingAnswerKind,
                    ...(briefingAnswerCommentId ? { commentId: briefingAnswerCommentId } : {}),
                  },
                  // The answer keeps naming the work: a follow-up "continue
                  // that work" or another question resolves against THIS.
                  ...(briefingQuestionTarget
                    ? {
                        referencedWork: {
                          issueId: briefingQuestionTarget.issueId,
                          identifier: briefingQuestionTarget.identifier,
                          title: briefingQuestionTarget.title,
                        },
                      }
                    : {}),
                }
              : {}),
            ...(understandingReceipt ? { understandingReceipt } : {}),
            // Forensics receipt: was the receipts block in this turn's prompt?
            // (Slice-1 gap: block presence was only inferable, not provable.)
            ...(commitmentBriefingMarkdown ? { briefingPromptInjected: true as const } : {}),
            ...(verbalAcceptFailed ? { verbalAcceptFailed: true } : {}),
            ...(recommendationParseFailed ? { recommendationParseFailed: true } : {}),
            ...(ownedWorkGated.knowledgeDisposition === "answered_inline"
              ? {
                  knowledgeDisposition: "answered_inline" as const,
                  chunkIds: ownedWorkGated.inlineChunkIds,
                  topScore: ownedWorkGated.topScore,
                  knowledgeQueryHash: ownedWorkGated.knowledgeQueryHash,
                }
              : {}),
            // Receipts-or-silence gate observability: which claim classes were
            // blocked (or observed, on the handoff surface) and what the gate
            // did about it. Never a license — it records that the gate acted.
            ...(fabricationGateReceipt ? { fabricationGateReceipt } : {}),
            // Canonical approvals projection that licensed a spoken count.
            ...(approvalsProjectionReceipt
              ? { approvalsProjection: approvalsProjectionReceipt }
              : {}),
          };
          const assistantMessage = await service.postFacilitatorReply(
            roomId,
            {
              body: finalResponse || finalRecommendation?.title || "",
              inReplyToRoomMessageId: userMessage.id,
              recommendation: finalRecommendation,
              extraMetadata:
                Object.keys(facilitatorExtraMetadata).length > 0
                  ? facilitatorExtraMetadata
                  : undefined,
            },
            actor,
          );
          assistantMessageId = assistantMessage.id;
          // CommitmentRecord P1 (observe-only): promises become durable
          // records at the seams where they become visible. Fire-and-forget;
          // never disturbs the reply path.
          {
            const commitments = commitmentRecordService(db);
            if (delegationIntent && finalRecommendation && assistantMessageId) {
              await observeCommitment(
                commitments.create({
                  companyId: room.companyId,
                  kind: "delegation",
                  idempotencyKey: `delegation:${userMessage.id}`,
                  originRoomId: roomId,
                  originMessageId: userMessage.id,
                  requestExcerpt: messageBody,
                  requestedAt: new Date(userMessage.createdAt),
                  executorRole: finalRecommendation.assigneeRole ?? null,
                  recommendationMessageId: assistantMessageId,
                }),
              );
            } else if (offerSettlement && finalRecommendation && assistantMessageId) {
              await observeCommitment(
                commitments.create({
                  companyId: room.companyId,
                  kind: "offer",
                  idempotencyKey: `offer:${userMessage.id}`,
                  originRoomId: roomId,
                  originMessageId: userMessage.id,
                  requestExcerpt: offerSettlement.offerSentence,
                  requestedAt: new Date(userMessage.createdAt),
                  executorRole: finalRecommendation.assigneeRole ?? null,
                  recommendationMessageId: assistantMessageId,
                }),
              );
            }
            if (ownedWorkGated.ownedWorkJobId && !delegationIntent) {
              const jobId = ownedWorkGated.ownedWorkJobId;
              await observeCommitment(
                commitments
                  .create({
                    companyId: room.companyId,
                    kind: "self_investigation",
                    idempotencyKey: `self_investigation:${jobId}`,
                    originRoomId: roomId,
                    originMessageId: userMessage.id,
                    requestExcerpt: messageBody,
                    requestedAt: new Date(userMessage.createdAt),
                    executorAgentId: ceoAgentId,
                  })
                  .then((record) =>
                    commitments.transitionCompletion(record.id, "work_created", {
                      refType: "owned_work_job",
                      refId: jobId,
                      tier: "verified_result",
                      label: "background investigation enqueued",
                    }),
                  ),
              );
            }
          }
          // Founder already said yes to a prose-only offer; if this turn finally
          // emitted a recommendation, Accept immediately — don't ask again.
          if (userAffirmedWithoutPendingRec && finalRecommendation && assistantMessageId) {
            try {
              await service.acceptRoomRecommendation(roomId, assistantMessageId, {}, actor);
            } catch (error) {
              logger.warn(
                { err: error, roomId, messageId: assistantMessageId },
                "conference room auto-accept after prose-offer affirmation failed",
              );
              // The reply already streamed; the founder's yes went nowhere.
              // Say so in the room rather than leaving a silent dead card.
              // Reply to the ASSISTANT message, not the trigger: the CEO
              // already replied to the trigger, and the same-trigger dedup in
              // persistAgentRoomMessage would swallow the note silently —
              // the exact failure mode this note exists to eliminate
              // (independent review, 2026-08-08).
              try {
                await service.postFacilitatorReply(
                  roomId,
                  {
                    body: "That filing didn't go through on my side — the card above is still waiting for your Accept.",
                    inReplyToRoomMessageId: assistantMessageId,
                    extraMetadata: { verbalAcceptFailed: true },
                  },
                  actor,
                );
              } catch (noteError) {
                logger.warn(
                  { err: noteError, roomId },
                  "conference room auto-accept failure note could not be posted",
                );
              }
            }
          }
        } catch {
          /* best effort */
        }
      }
      if (endingBrainstorm && !errorMessage && !forceStopped) {
        try {
          await service.updateRoomMode(
            roomId,
            { conversationMode: "discussion", modeObjective: null },
            actor,
          );
        } catch {
          /* best effort */
        }
      }
      const streamFollowUp =
        assistantMessageId && finalResponse && !endingBrainstorm && !errorMessage && !forceStopped
          ? resolveAgentReplyFollowUp(
              {
                body: finalResponse,
                authorAgentId: ceoAgentId,
                assistantMessageId,
                facilitator: { agentId: ceoAgentId, name: ceoAgentRow?.name ?? "CEO" },
                advisors: seatedAdvisors.map((advisor) => ({
                  agentId: advisor.agentId,
                  name: advisor.name,
                })),
              },
              MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
            )
          : null;
      if (res.writable) {
        if (forceStopped) {
          res.write(`data: ${JSON.stringify({ type: "aborted", reason: "force_stop" })}\n\n`);
        } else if (errorMessage) {
          res.write(`data: ${JSON.stringify({ type: "error", message: errorMessage })}\n\n`);
        } else {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              userMessageId: userMessage.id,
              assistantMessageId,
              followUp: streamFollowUp,
              roomId,
            })}\n\n`,
          );
        }
        res.end();
      }
    };

    const accessibleRooms = actOnBehalfEnabled
      ? await listAccessibleRoomsForActor(service, room.companyId, actor)
      : [];

    // Working Understanding verdict for this turn. Computed after the accept
    // affirmation settles (post-accept turns never steer) and rendered as the
    // posture block; the same verdict later routes the owned-work enqueue and
    // persists as the understanding receipt. Verdicts apply to FOUNDER
    // utterances only: when this turn replies to an advisor message
    // (replyToAgentMessageId), messageBody is agent-authored, so no verdict
    // is computed — the same rule the advisor-handoff surface follows.
    const understanding = respondingToAdvisorHandoff
      ? undefined
      : assessUnderstandingSufficiency(understandingBundle, {
          utterance: messageBody,
          conversationMode,
          endingBrainstorm,
          recommendationJustAccepted,
        });

    const commitmentBriefingMarkdown = renderCommitmentBriefingMarkdown(
      await loadReturnBriefs(db, {
        companyId: room.companyId,
        deliveryStates: ["delivery_pending", "delivered"],
        limit: 3,
      }),
    );
    const facilitatorSystemPrompt = buildFacilitatorSystemPrompt(
      room.title,
      companyStateMarkdown,
      knowledgeMarkdown,
      {
        commitmentBriefingMarkdown,
        conversationMode,
        modeObjective,
        endingBrainstorm,
        presentHumanParticipants,
        facilitatingSeatedAdvisors,
        respondingToAdvisorHandoff,
        completedIssueContext,
        recommendationJustAccepted,
        verbalAcceptFailed,
        actOnBehalfEnabled,
        accessibleRooms,
        ...understandingPromptOptions,
        understandingPostureMarkdown: understanding
          ? renderUnderstandingPostureMarkdown(understanding)
          : undefined,
      },
    );
    // User Model salience: append the approved User Model behavioral guidance as
    // ONE ephemeral, non-user (system) instruction at the final inference
    // boundary. This rides only on the in-memory payload for the primary reply,
    // appended AFTER the conversation history and AFTER the current user message
    // was persisted (service.postMessage above, then reloaded into `history`).
    // llmMessages (the history-derived array) is left untouched, so it is never
    // re-persisted and the act-on-behalf synthesis payload stays clean. Recomputed
    // each turn from the authorized user-model seam
    // (understandingPromptOptions.userModelMarkdown, via
    // loadUserModelMarkdownForFacilitatorTurn) and fires only when an approved
    // insight was selected. PR #242's in-system-prompt block is intentionally kept
    // alongside this: on non-OpenAI providers this trailing system directive folds
    // into the top-level system field after systemPrompt (stream-via-phantom.ts,
    // splitConversationAndSystem), i.e. not literally post-history, so #242 is a
    // second in-system copy there rather than dead weight. Harmless on OpenAI,
    // where this directive stays inline post-history. Removing #242 is deferred
    // pending a #243-only vs both isolation arm.
    // Delegation salience rides the same post-history seam, LAST in the
    // payload: the most immediate turn requirement sits closest to the
    // inference boundary. Founder utterances only (handoff turns are
    // agent-authored and compute no delegation).
    // Continuation settlement (P2a) OUTRANKS offer settlement: a founder "Yes"
    // after clarify/reopen (or after a metadata-less re-ask that still binds a
    // prior clarify) must resume existing work — never mint a card or fall
    // through to the investigation gap string (production 2026-08-12).
    const continuationTarget =
      respondingToAdvisorHandoff ||
      retryUserMessageId ||
      endingBrainstorm ||
      recommendationJustAccepted ||
      verbalAcceptFailed ||
      effectiveSummarizeIssueId ||
      delegationIntent
        ? null
        : detectContinuationSettlement({
            history: historyForAffirmation,
            userMessageBody: messageBody,
            ceoAgentId,
          });
    // Offer-affirmation settlement: a founder "Yes" binds to Proxy's own
    // immediately preceding PROSE offer of assignable work. Never on handoff
    // turns (agent-authored text), never when another affirmation consumer
    // already owns the turn (verbal card accept, its failure-honesty path,
    // completed-issue summary, or continuation resume), and never on
    // retry/brainstorm event bodies.
    const offerSettlement =
      respondingToAdvisorHandoff ||
      retryUserMessageId ||
      endingBrainstorm ||
      recommendationJustAccepted ||
      verbalAcceptFailed ||
      effectiveSummarizeIssueId ||
      continuationTarget
        ? null
        : detectOfferAffirmationSettlement({
            history: historyForAffirmation,
            userMessageBody: messageBody,
            ceoAgentId,
          });
    // Explicit existing-work command (founder acceptance failure 2026-08-10):
    // the founder named a durable ID themselves ("rerun VAN-241" / STT
    // "rerun the TAS van 241"). Resolves BY ID against the store and OUTRANKS
    // delegation, continuation, and every card/lookup path — explicit-ID
    // work must never mint a duplicate or a recommendation.
    const explicitWorkCommand =
      respondingToAdvisorHandoff ||
      retryUserMessageId ||
      endingBrainstorm ||
      recommendationJustAccepted ||
      verbalAcceptFailed ||
      effectiveSummarizeIssueId ||
      offerSettlement ||
      continuationTarget
        ? null
        : await resolveExplicitWorkCommand(db, {
            companyId: room.companyId,
            body: messageBody,
          });
    const explicitWorkTarget =
      explicitWorkCommand?.kind === "target" ? explicitWorkCommand.target : null;
    const explicitClarify =
      explicitWorkCommand?.kind === "clarify" ? explicitWorkCommand : null;
    // What-happened settlement (P2b slice 2): a founder question about the
    // briefed work is answered FROM THE RECORD's receipts, deterministically.
    // Same immediacy contract and exclusion set as continuation; continuation
    // outranks it (a "continue" is an instruction, not a question).
    const briefingPathClaimedElsewhere = Boolean(
      respondingToAdvisorHandoff ||
        retryUserMessageId ||
        endingBrainstorm ||
        recommendationJustAccepted ||
        verbalAcceptFailed ||
        effectiveSummarizeIssueId ||
        offerSettlement ||
        delegationIntent ||
        explicitWorkCommand ||
        continuationTarget,
    );
    const identifierBriefingTarget = briefingPathClaimedElsewhere
      ? null
      : // First the greeting-referenced case (P2b); then an explicit durable
        // ID named in the question itself ("What's the status of VAN-241?"),
        // answered from durable records rather than a background lookup
        // (founder dogfood 2026-08-10). Both route through answerBriefingQuestion.
        (detectBriefingQuestion({
          history: historyForAffirmation,
          userMessageBody: messageBody,
          ceoAgentId,
        }) ??
          (await resolveExplicitStatusQuery(db, {
            companyId: room.companyId,
            body: messageBody,
          })));
    // NATURAL work reference (matrix 18): the founder named durable work in
    // ENGLISH — "that organization view issue", "the thing Shirley was working
    // on". Resolved against the SALIENT WORK SET read from durable rows, and
    // only after every identifier-bearing path has declined the turn. The
    // resolution is probabilistic; what it resolves TO is a durable row, and
    // the answer that follows comes from that row's receipts. Never the other
    // way round.
    const naturalWorkReference: WorkReferentResolution | null =
      briefingPathClaimedElsewhere || identifierBriefingTarget
        ? null
        : await resolveNaturalWorkReference(db, {
            companyId: room.companyId,
            body: messageBody,
          });
    const briefingQuestionTarget =
      identifierBriefingTarget ??
      (naturalWorkReference?.kind === "resolved" ? naturalWorkReference.target : null);
    const messagesWithUserModel = appendUserModelTurnDirective(
      llmMessages,
      understandingPromptOptions.userModelMarkdown,
    );
    const messagesWithDelegation = appendDelegationTurnDirective(
      messagesWithUserModel,
      delegationIntent?.actorPhrase,
    );
    const facilitatorMessages = appendOfferSettlementTurnDirective(
      messagesWithDelegation,
      offerSettlement?.offerSentence,
    );
    // Observability: role sequence of the final facilitator payload. Roles plus
    // booleans only, never message content, so no persona or insight text can
    // leak into logs. Each append returns a NEW array only when a directive was
    // appended, so identity inequality is an exact presence signal. Info level
    // on purpose: hosted proofs read these booleans from production logs.
    logger.info(
      {
        facilitatorPayloadRoles: facilitatorMessages.map((message) => message.role),
        userModelDirectivePresent: messagesWithUserModel !== llmMessages,
        delegationDirectivePresent: messagesWithDelegation !== messagesWithUserModel,
        offerSettlementDirectivePresent: facilitatorMessages !== messagesWithDelegation,
        offerSettlementMessageId: offerSettlement?.offerMessageId ?? null,
      },
      "facilitator final payload ordering",
    );
    try {
      if (useFacilitatorPhantom) {
        await streamViaPhantom({
          db,
          companyId: room.companyId,
          systemPrompt: facilitatorSystemPrompt,
          messages: facilitatorMessages,
          signal: abortController.signal,
          onChunk: writeChunk,
          provider: resolvedLlm.provider,
          model: resolvedLlm.model,
          platformFundingReason:
            phantomRouteFacilitator.route === "phantom_platform"
              ? phantomRouteFacilitator.platformFundingReason
              : undefined,
        });
      } else {
        await streamBoardChatLlm({
          provider: resolvedLlm.provider,
          model: resolvedLlm.model,
          apiKey: resolvedLlm.apiKey,
          apiBaseUrl: resolvedLlm.apiBaseUrl,
          bedrock: resolvedLlm.bedrock,
          systemPrompt: facilitatorSystemPrompt,
          messages: facilitatorMessages,
          signal: abortController.signal,
          onChunk: writeChunk,
        });
      }
      await finalize();
    } catch (err) {
      if (err instanceof PhantomTrialExhaustedError) {
        await finalize("Trial balance exhausted.");
        return;
      }
      if (err instanceof PhantomCredentialMissingError) {
        await finalize("Platform credential not configured.");
        return;
      }
      if (isConferenceRoomForceStopAbort(abortController.signal)) {
        await finalize(undefined, { forceStopped: true });
        return;
      }
      const message = err instanceof Error ? err.message : "Facilitator stream failed";
      await finalize(message);
    }
  });

  router.post("/conference-rooms/:roomId/advisors/:agentId/stream", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const agentId = req.params.agentId as string;
    const body = advisorStreamRequestSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);

    await service.assertActiveAdvisorParticipant(roomId, agentId, actor);

    const advisorConfigRow = await db
      .select({ adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
    const advisorModel =
      advisorConfigRow?.adapterConfig &&
      typeof (advisorConfigRow.adapterConfig as Record<string, unknown>).model === "string"
        ? String((advisorConfigRow.adapterConfig as Record<string, unknown>).model)
        : null;

    const modelProvidersAdvisor = modelProviderService(db);
    const resolvedLlm = await modelProvidersAdvisor.resolveDefaultForConcierge(room.companyId, {
      agentModel: advisorModel,
    });
    const phantomRouteAdvisor = await resolvePhantomRouting(
      db,
      room.companyId,
      resolvedLlm.provider,
    );
    if (phantomRouteAdvisor.route === "blocked") {
      res.status(422).json(llmFundingBlockedHttpBody(phantomRouteAdvisor.code));
      return;
    }
    const useAdvisorPhantom = isPhantomChatRoute(phantomRouteAdvisor);
    const canDirectAdvisor = hasDirectModelCredentials(resolvedLlm);
    if (!canDirectAdvisor && !useAdvisorPhantom) {
      res.status(422).json({
        error: "Connect a provider under You → Connect Provider to use Conference Room chat.",
        code: "MODEL_PROVIDER_REQUIRED",
      });
      return;
    }

    const streamSlot = tryAcquireConferenceRoomStreamSlot("advisor", roomId);
    if (!streamSlot.ok) {
      res.status(429).json({
        error: streamSlot.error,
        code: streamSlot.code,
      });
      return;
    }

    const triggerMessage = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.id, body.inReplyToRoomMessageId))
      .then((rows) => rows[0] ?? null);
    if (!triggerMessage || triggerMessage.roomId !== roomId) {
      streamSlot.release();
      res.status(422).json({ error: "Advisor stream trigger message not found in this room" });
      return;
    }
    if (triggerMessage.authorType !== "user" && triggerMessage.authorType !== "agent") {
      streamSlot.release();
      res.status(422).json({ error: "Advisor stream requires a human or agent room message trigger" });
      return;
    }

    const advisor = await db
      .select()
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
    if (!advisor || advisor.companyId !== room.companyId) {
      streamSlot.release();
      res.status(422).json({ error: "Advisor agent not found in this company" });
      return;
    }

    const roomFloor = tryAcquireConferenceRoomFloor(roomId, "advisor", agentId);
    if (!roomFloor.ok) {
      streamSlot.release();
      res.status(429).json({
        error: roomFloor.error,
        code: roomFloor.code,
      });
      return;
    }

    const seatedAdvisors = await service.listSeatedAdvisors(roomId, actor);
    const ceoAgentId = (await service.getRoom(roomId, actor)).participants.find(
      (participant) => participant.role === "facilitator" && participant.agentId,
    )?.agentId;
    const ceoAgentRow = ceoAgentId
      ? await db
          .select({ name: agents.name })
          .from(agents)
          .where(eq(agents.id, ceoAgentId))
          .then((rows) => rows[0] ?? null)
      : null;

    const history = await service.listMessages(roomId, actor, 40);
    const userLabels = await loadRoomUserLabels(db, history);
    const agentLabelIds = [
      agentId,
      ...history
        .filter((message) => message.authorType === "agent" && message.authorAgentId)
        .map((message) => message.authorAgentId as string),
    ];
    const agentLabels = await loadRoomAgentLabels(db, agentLabelIds);
    const llmMessages = buildAdvisorLlmMessages(
      history,
      agentId,
      advisor.name,
      userLabels,
      agentLabels,
    );
    const companyStateMarkdown = await companyStateService(db).snapshotMarkdown(room.companyId);

    let instructionExcerpt: string | null = null;
    try {
      const instructions = agentInstructionsService();
      const bundle = await instructions.getBundle(advisor);
      const entry = await instructions.readFile(advisor, bundle.entryFile);
      instructionExcerpt = truncateInstructionExcerpt(entry.content);
    } catch {
      instructionExcerpt = null;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(
      `data: ${JSON.stringify({
        type: "start",
        agentId,
        inReplyToRoomMessageId: body.inReplyToRoomMessageId,
        roomId,
      })}\n\n`,
    );
    flushSseChunk(res);

    let slotReleased = false;
    const releaseStreamSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      streamSlot.release();
    };
    const releaseFloor = roomFloor.release;
    let floorReleased = false;
    const releaseRoomFloor = () => {
      if (floorReleased) return;
      floorReleased = true;
      releaseFloor();
    };

    const abortController = new AbortController();
    const unregisterStreamAbort = registerConferenceRoomStreamAbort(roomId, abortController);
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

    const finalize = async (
      errorMessage?: string,
      options?: { forceStopped?: boolean },
    ) => {
      clearTimeout(llmTimeout);
      unregisterStreamAbort();
      releaseStreamSlot();
      releaseRoomFloor();
      const forceStopped = options?.forceStopped === true || isConferenceRoomForceStopAbort(abortController.signal);
      const cleanedResponse = stripFacilitatorActionSignals(fullResponse).trim();
      // Receipts-or-silence observability (advisor surface): advisor replies
      // are advisory seats with no deterministic handlers and no receipt
      // machinery, so nothing here can license an operational claim yet. The
      // same classifier the facilitator gate enforces OBSERVES this surface
      // (audit 2026-08-11: it previously shipped model text with zero gates,
      // not even the lint) so fabrication here is measurable before any
      // enforcement is designed for it.
      if (cleanedResponse && !forceStopped) {
        const observedClaims = findUnlicensedOperationalClaims({
          spokenText: cleanedResponse,
          evidence: {},
        });
        if (observedClaims.length > 0) {
          logger.info(
            { roomId, agentId, blockedClaims: observedClaims, surface: "advisor_stream" },
            "receipts-or-silence gate observed unlicensed operational claims (advisor surface, not replaced)",
          );
        }
      }
      let assistantMessageId: string | null = null;
      if (cleanedResponse && !forceStopped) {
        try {
          const assistantMessage = await service.postAdvisorReply(
            roomId,
            agentId,
            {
              body: cleanedResponse,
              inReplyToRoomMessageId: body.inReplyToRoomMessageId,
            },
            actor,
          );
          assistantMessageId = assistantMessage.id;
        } catch {
          /* best effort */
        }
      }
      const streamFollowUp =
        assistantMessageId && cleanedResponse && !errorMessage && !forceStopped && ceoAgentId
          ? resolveAgentReplyFollowUp(
              {
                body: cleanedResponse,
                authorAgentId: agentId,
                assistantMessageId,
                facilitator: { agentId: ceoAgentId, name: ceoAgentRow?.name ?? "CEO" },
                advisors: seatedAdvisors.map((advisorRow) => ({
                  agentId: advisorRow.agentId,
                  name: advisorRow.name,
                })),
              },
              MAX_CONCURRENT_ADVISOR_STREAMS_PER_ROOM,
            )
          : null;
      if (res.writable) {
        if (forceStopped) {
          res.write(`data: ${JSON.stringify({ type: "aborted", reason: "force_stop" })}\n\n`);
        } else if (errorMessage) {
          res.write(`data: ${JSON.stringify({ type: "error", message: errorMessage })}\n\n`);
        } else {
          res.write(
            `data: ${JSON.stringify({
              type: "done",
              agentId,
              inReplyToRoomMessageId: body.inReplyToRoomMessageId,
              assistantMessageId,
              followUp: streamFollowUp,
              roomId,
            })}\n\n`,
          );
          flushSseChunk(res);
        }
        res.end();
      }
    };

    const advisorSystemPrompt = buildAdvisorSystemPrompt({
      roomTitle: room.title,
      advisorName: advisor.name,
      advisorTitle: advisor.title,
      advisorRole: advisor.role,
      instructionExcerpt,
      companyStateMarkdown,
    });
    try {
      if (useAdvisorPhantom) {
        await streamViaPhantom({
          db,
          companyId: room.companyId,
          systemPrompt: advisorSystemPrompt,
          messages: llmMessages,
          signal: abortController.signal,
          onChunk: writeChunk,
          provider: resolvedLlm.provider,
          model: resolvedLlm.model,
          platformFundingReason:
            phantomRouteAdvisor.route === "phantom_platform"
              ? phantomRouteAdvisor.platformFundingReason
              : undefined,
        });
      } else {
        await streamBoardChatLlm({
          provider: resolvedLlm.provider,
          model: resolvedLlm.model,
          apiKey: resolvedLlm.apiKey,
          apiBaseUrl: resolvedLlm.apiBaseUrl,
          bedrock: resolvedLlm.bedrock,
          systemPrompt: advisorSystemPrompt,
          messages: llmMessages,
          signal: abortController.signal,
          onChunk: writeChunk,
        });
      }
      await finalize();
    } catch (err) {
      if (err instanceof PhantomTrialExhaustedError) {
        await finalize("Trial balance exhausted.");
        return;
      }
      if (err instanceof PhantomCredentialMissingError) {
        await finalize("Platform credential not configured.");
        return;
      }
      if (isConferenceRoomForceStopAbort(abortController.signal)) {
        await finalize(undefined, { forceStopped: true });
        return;
      }
      const message = err instanceof Error ? err.message : "Advisor stream failed";
      await finalize(message);
    }
  });

  router.post("/conference-rooms/:roomId/messages/:messageId/recommendation/accept", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const messageId = req.params.messageId as string;
    const body = acceptRoomRecommendationSchema.parse(req.body ?? {});
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const result = await service.acceptRoomRecommendation(roomId, messageId, body, actor);
    res.json(result);
  });

  router.post("/conference-rooms/:roomId/messages/:messageId/recommendation/dismiss", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const messageId = req.params.messageId as string;
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
    const result = await service.dismissRoomRecommendation(roomId, messageId, actor);
    res.json(result);
  });

  router.post(
    "/conference-rooms/:roomId/messages/:messageId/completion-summary/dismiss",
    async (req, res) => {
      if (!(await assertMultiplayerEnabled(db, res))) return;
      const roomId = req.params.roomId as string;
      const messageId = req.params.messageId as string;
      const room = await loadRoom(db, roomId);
      const actor = await resolveBoardActorForRoom(req, room, db);
      const result = await service.dismissCompletionSummaryPrompt(roomId, messageId, actor);
      res.json(result);
    },
  );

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
    const actor = await resolveBoardActorForRoom(req, room, db);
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
    const actor = await resolveBoardActorForRoom(req, room, db);
    const result = await service.listRoomProposals(roomId, actor);
    res.json(result);
  });

  router.post("/conference-rooms/:roomId/proposals", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const roomId = req.params.roomId as string;
    const body = createProposalSchema.parse(req.body);
    const room = await loadRoom(db, roomId);
    const actor = await resolveBoardActorForRoom(req, room, db);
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

  router.delete("/proposals/:proposalId", async (req, res) => {
    if (!(await assertMultiplayerEnabled(db, res))) return;
    const proposalId = req.params.proposalId as string;
    const proposal = await loadProposal(db, proposalId);
    const actor = resolveBoardActor(req, proposal.companyId);
    const result = await service.deleteProposal(proposalId, actor);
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
