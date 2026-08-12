import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, ilike, inArray, isNull, or } from "drizzle-orm";
import { logger } from "../middleware/logger.js";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companyMemberships,
  decisionAssignments,
  decisions,
  decisionTimelineEvents,
  proposalApprovals,
  proposals,
  projectCompanyGrants,
  roomMembers,
  roomMessages,
  roomParticipants,
  rooms,
  assets,
  issues as issuesTable,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { resolveRepoScope } from "./repo-scope.js";
import type {
  AssignDecision,
  CreateAgentRoomMessage,
  CreateProposal,
  CreateRoomMessage,
  InviteRoomAdvisor,
  InviteRoomMember,
  RecordDecision,
  SubmitProposalApproval,
  UpdateProposal,
  UpdateRoom,
  UpdateRoomMode,
} from "@paperclipai/shared";
import {
  BRAINSTORM_SESSION_DURATION_MS,
  BRAINSTORM_SESSION_EXTEND_MS,
  CONFERENCE_ROOM_MESSAGE_WAKE_REASON,
  MAX_ROOM_ADVISOR_PARTICIPANTS,
  MAX_PRIVATE_CONFERENCE_ROOMS,
  brainstormSessionEndedBody,
  brainstormSessionForceStoppedBody,
  brainstormSessionStartedBody,
  conversationModeChangedBody,
  isV1ConversationMode,
  resolveActiveBrainstormSessionId,
  resolveBrainstormExpiresAtMs,
  resolveConferenceRoomMemberRole,
  resolveConsultantRoomExpiresAt,
  readRoomBrainstormEvent,
  shouldAutoJoinDefaultConferenceRoomForMembershipRole,
  buildProxyActOnBehalfMessageMetadata,
  extractUserMentionIds,
  type RoomMessageAttachmentRecord,
  type RoomBrainstormEvent,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { commitmentRecordService, observeCommitment } from "./commitment-records.js";
import { agentInstructionsService } from "./agent-instructions.js";
import {
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "./default-agent-instructions.js";
import {
  applyInstructionProvenanceStamps,
  buildCanonicalMaterializeStamps,
} from "./instruction-provenance.js";
import {
  reconcileAgentInstructionBundle,
  resolveInstructionReconcileMode,
} from "./instruction-bundle-reconcile.js";
import { issueService } from "./issues.js";
import {
  readRoomRecommendation,
  readRoomCompletionSummaryPrompt,
  isStaffTeamRecommendation,
  isOrganizationChangeRecommendation,
  type RoomCompletionSummaryPrompt,
  type RoomRecommendationPayload,
  type RoomRecommendationRecord,
} from "./conference-room-recommendations.js";
import {
  formatWorkReceiptRoomBody,
  type WorkReceipt,
} from "./conference-room-work-receipts.js";
import { queueIssueAssignmentWakeup } from "./issue-assignment-wakeup.js";
import { instanceSettingsService } from "./instance-settings.js";
import { projectService } from "./projects.js";
import { publishRoomLiveEvent } from "./room-live-events.js";
import { abortConferenceRoomStreams } from "./conference-room-stream-abort.js";
import { roomRecommendationReminderService } from "./room-recommendation-reminders.js";
import {
  formatTeamStaffingReceiptBody,
  staffTeamFromRecommendation,
} from "./team-staffing-from-recommendation.js";
import {
  executeOrganizationChangeFromRecommendation,
  formatOrganizationChangeReceiptBody,
} from "./organization-change-from-recommendation.js";
import {
  appendProjectMajorDecision,
  buildKnowledgeDecisionSummary,
} from "./project-memory.js";
import {
  readWorkingContext,
  resolveProjectIdFromWorkingContext,
  writeWorkingContext,
} from "./conference-room-working-context.js";

type ConferenceRoomWakeup = (
  agentId: string,
  opts: {
    source?: "timer" | "assignment" | "on_demand" | "automation";
    triggerDetail?: "manual" | "ping" | "callback" | "system";
    reason?: string | null;
    payload?: Record<string, unknown> | null;
    idempotencyKey?: string | null;
    requestedByActorType?: "user" | "agent" | "system";
    requestedByActorId?: string | null;
    contextSnapshot?: Record<string, unknown>;
  },
) => Promise<unknown>;

type ConferenceRoomServiceDeps = {
  /**
   * Wake path for issue assignment and CEO room turns. Omitted → the service
   * lazily wires the real heartbeat wakeup itself, so an accept through ANY
   * construction wakes the assigned agent (an accept that files work and
   * silently never dispatches is a false promise). Pass `null` to explicitly
   * disable waking (tests that assert enqueue behavior in isolation).
   */
  enqueueWakeup?: ConferenceRoomWakeup | null;
  /** Injectable for tests; defaults to the real instance-settings-backed check. */
  isCrossCompanyProjectRoomsEnabled?: () => Promise<boolean>;
};

/** Product-facing default room title (never "Conference Room" / CEO branding). */
const DEFAULT_ROOM_TITLE = "Proxy";
/** Product name for the default facilitator agent (role remains `ceo` internally). */
const DEFAULT_FACILITATOR_AGENT_NAME = "Proxy";
/**
 * Day-0 Proxy facilitator adapter. Matches teams-catalog's safe default so heartbeats
 * can run (process + empty config throws "Process adapter missing command").
 */
const DEFAULT_FACILITATOR_ADAPTER_TYPE = "claude_local";
const OWNER_ADMIN_ROLES = new Set(["owner", "admin"]);
const SYSTEM_ROOM_ACTOR: ActorContext = {
  actorType: "system",
  actorId: "system",
  userId: null,
  membershipRole: null,
  isLocalImplicit: false,
};
const STANDING_ISSUE_FACILITATION = [
  "Standing issue for Proxy room facilitation.",
  "",
  "When woken with reason `conference_room_message`, reply in the room thread (not only on this issue):",
  "",
  "POST /api/conference-rooms/{roomId}/agent-messages",
  "",
  "Body JSON: `{ \"body\": \"<markdown reply>\", \"inReplyToRoomMessageId\": \"<trigger message id from wake payload>\" }`",
  "",
  "Post exactly one reply per trigger message. Do not wake-loop on your own agent messages.",
].join("\n");

function roomAttachmentObjectKeyPrefix(roomId: string): string {
  return `rooms/${roomId}/`;
}

function formatAttachmentOnlyMessageBody(attachments: RoomMessageAttachmentRecord[]): string {
  if (attachments.length === 1) {
    return `📎 ${attachments[0]?.originalFilename ?? "Attachment"}`;
  }
  return `📎 ${attachments.length} attachments`;
}

/** Plain-text preview for push / activity — strips mention chip markup. */
function roomMessageSnippet(body: string, maxLen = 160): string {
  const plain = body
    .replace(/\[@([^\]]+)\]\([^)]+\)/g, "@$1")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen - 1)}…`;
}

/** Emit one plugin activity per @mentioned user (excludes the author). */
async function emitRoomUserMentions(
  db: Db,
  input: {
    room: { id: string; companyId: string; title: string };
    message: { id: string; body: string; authorUserId?: string | null };
    actor: ActorContext;
  },
): Promise<void> {
  const mentioned = extractUserMentionIds(input.message.body);
  if (mentioned.length === 0) return;
  const authorUserId = input.message.authorUserId ?? null;
  const snippet = roomMessageSnippet(input.message.body);
  for (const mentionedUserId of mentioned) {
    if (authorUserId && mentionedUserId === authorUserId) continue;
    await logActivity(db, {
      companyId: input.room.companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      action: "room.mention.created",
      entityType: "room_message",
      entityId: input.message.id,
      details: {
        roomId: input.room.id,
        messageId: input.message.id,
        mentionedUserId,
        roomTitle: input.room.title,
        snippet,
      },
    });
  }
}

async function resolveRoomMessageAttachmentRecords(
  db: Db,
  room: { id: string; companyId: string },
  assetIds: string[],
): Promise<RoomMessageAttachmentRecord[]> {
  if (assetIds.length === 0) return [];
  const uniqueIds = [...new Set(assetIds)];
  const rows = await db
    .select()
    .from(assets)
    .where(and(eq(assets.companyId, room.companyId), inArray(assets.id, uniqueIds)));
  if (rows.length !== uniqueIds.length) {
    throw unprocessable("One or more attachments were not found for this room");
  }
  const prefix = roomAttachmentObjectKeyPrefix(room.id);
  for (const asset of rows) {
    if (!asset.objectKey.startsWith(prefix)) {
      throw unprocessable("Attachment does not belong to this room");
    }
  }
  return rows.map((asset) => ({
    assetId: asset.id,
    originalFilename: asset.originalFilename,
    contentType: asset.contentType,
    byteSize: asset.byteSize,
    contentPath: `/api/assets/${asset.id}/content`,
  }));
}

type ActorContext = {
  actorType: "user" | "agent" | "system";
  actorId: string;
  userId: string | null;
  agentId?: string | null;
  membershipRole: string | null;
  isLocalImplicit: boolean;
};

function isOwnerOrAdmin(actor: ActorContext): boolean {
  if (actor.isLocalImplicit) return true;
  return actor.membershipRole != null && OWNER_ADMIN_ROLES.has(actor.membershipRole);
}

/** True when a process adapter cannot execute (no command) — day-0 Proxy bug. */
export function isUnrunnableProcessFacilitatorAdapter(
  adapterType: string,
  adapterConfig: unknown,
): boolean {
  if (adapterType !== "process") return false;
  const cfg =
    typeof adapterConfig === "object" && adapterConfig !== null && !Array.isArray(adapterConfig)
      ? (adapterConfig as Record<string, unknown>)
      : {};
  const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
  return command.length === 0;
}

export function conferenceRoomService(db: Db, deps: ConferenceRoomServiceDeps = {}) {
  const issues = issueService(db);
  const projectsSvc = projectService(db);

  /**
   * Resolve the wake path: explicit dep wins; `null` disables; absent wires
   * the real heartbeat wakeup lazily (dynamic import — heartbeat statically
   * imports conference-room features, so a static import here would cycle).
   */
  async function resolveEnqueueWakeup(): Promise<ConferenceRoomWakeup | null> {
    if (deps.enqueueWakeup !== undefined) return deps.enqueueWakeup;
    const { heartbeatService } = await import("./heartbeat.js");
    return heartbeatService(db).wakeup;
  }

  async function resolveRecommendationParentIssueId(
    companyId: string,
    parentIssueIdentifier?: string | null,
  ): Promise<string | null> {
    const identifier = parentIssueIdentifier?.trim();
    if (!identifier) return null;
    const parent = await db
      .select({ id: issuesTable.id })
      .from(issuesTable)
      .where(
        and(eq(issuesTable.companyId, companyId), eq(issuesTable.identifier, identifier)),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!parent) {
      // Observable, never silent: the card named a parent the accept could
      // not find — the subtask link is dropped, and that must be traceable.
      logger.warn(
        { companyId, parentIssueIdentifier: identifier },
        "recommendation accept: parent issue not found; filing without a parent",
      );
    }
    return parent?.id ?? null;
  }

  async function resolveRecommendationProjectId(
    companyId: string,
    recommendation: RoomRecommendationPayload,
  ): Promise<string | null> {
    const projectName = recommendation.projectName?.trim();
    if (!projectName) return null;

    const existing = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), ilike(projects.name, projectName)))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) return existing.id;

    const created = await projectsSvc.create(companyId, {
      name: projectName,
      description: recommendation.description ?? null,
      status: "active",
    });

    const repoUrl = recommendation.repoUrl?.trim();
    if (repoUrl) {
      await projectsSvc.createWorkspace(created.id, {
        name: "primary",
        sourceType: "git_repo",
        repoUrl,
        repoRef: "main",
        isPrimary: true,
      });
    }

    return created.id;
  }

  async function requireActiveCompanyMember(companyId: string, userId: string) {
    const membership = await db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!membership) {
      throw unprocessable("User must be an active company member");
    }
    return membership;
  }

  async function getRoomOrThrow(roomId: string) {
    const room = await db
      .select()
      .from(rooms)
      .where(eq(rooms.id, roomId))
      .then((rows) => rows[0] ?? null);
    if (!room) throw notFound("Room not found");
    return room;
  }

  async function getActiveRoomMember(roomId: string, userId: string) {
    const now = new Date();
    return db
      .select()
      .from(roomMembers)
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          eq(roomMembers.userId, userId),
          isNull(roomMembers.leftAt),
          or(isNull(roomMembers.expiresAt), gt(roomMembers.expiresAt, now)),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function resolveActorCompanyMembershipRole(
    companyId: string,
    actor: ActorContext,
  ): Promise<string | null> {
    if (actor.membershipRole) return actor.membershipRole;
    if (!actor.userId) return null;
    const membership = await db
      .select({ membershipRole: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return membership?.membershipRole ?? null;
  }

  async function tryAutoJoinDefaultRoomMember(
    room: typeof rooms.$inferSelect,
    actor: ActorContext,
  ): Promise<boolean> {
    if (!actor.userId) return false;
    const membershipRole = await resolveActorCompanyMembershipRole(room.companyId, actor);
    if (!shouldAutoJoinDefaultConferenceRoomForMembershipRole(membershipRole)) {
      return false;
    }
    await ensureMember(
      room,
      actor.userId,
      resolveConferenceRoomMemberRole(membershipRole),
      actor,
      { expiresAt: resolveConsultantRoomExpiresAt(membershipRole) },
    );
    return true;
  }

  async function getActiveProjectGrantForUser(projectId: string, userId: string) {
    return db
      .select()
      .from(projectCompanyGrants)
      .where(
        and(
          eq(projectCompanyGrants.projectId, projectId),
          eq(projectCompanyGrants.userId, userId),
          eq(projectCompanyGrants.status, "active"),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // SHARED_PROJECTS / Proxy: cross-company project rooms are opt-in via
  // instance experimental enableCrossCompanyProjectRooms (default off).
  // Flip for dogfood — never seats collaborators into private Proxy rooms.
  const crossCompanyProjectRoomsEnabled =
    deps.isCrossCompanyProjectRoomsEnabled
    ?? (async () => {
      const experimental = await instanceSettingsService(db).getExperimental();
      return experimental.enableCrossCompanyProjectRooms === true;
    });

  async function hasGrantProjectRoomAccess(
    room: typeof rooms.$inferSelect,
    actor: ActorContext,
  ): Promise<boolean> {
    if (!room.projectId || !actor.userId) return false;
    if (!(await crossCompanyProjectRoomsEnabled())) return false;
    const grant = await getActiveProjectGrantForUser(room.projectId, actor.userId);
    return grant != null;
  }

  async function listActiveGrantProjectIds(companyId: string, userId: string | null): Promise<string[]> {
    if (!userId) return [];
    if (!(await crossCompanyProjectRoomsEnabled())) return [];

    const asGrantee = await db
      .select({ projectId: projectCompanyGrants.projectId })
      .from(projectCompanyGrants)
      .where(
        and(
          eq(projectCompanyGrants.grantedToCompanyId, companyId),
          eq(projectCompanyGrants.userId, userId),
          eq(projectCompanyGrants.status, "active"),
        ),
      );

    const ownedProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.companyId, companyId));
    const ownedIds = ownedProjects.map((project) => project.id);

    let asOwner: Array<{ projectId: string }> = [];
    if (ownedIds.length > 0) {
      asOwner = await db
        .select({ projectId: projectCompanyGrants.projectId })
        .from(projectCompanyGrants)
        .where(
          and(
            inArray(projectCompanyGrants.projectId, ownedIds),
            eq(projectCompanyGrants.status, "active"),
          ),
        );
    }

    return [...new Set([...asGrantee, ...asOwner].map((row) => row.projectId))];
  }

  async function ensureProjectRoom(projectId: string, actor: ActorContext) {
    if (!(await crossCompanyProjectRoomsEnabled())) return null;
    const project = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!project) throw notFound("Project not found");

    const existing = await db
      .select()
      .from(rooms)
      .where(and(eq(rooms.projectId, projectId), eq(rooms.status, "active")))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) {
      await ensureCeoParticipant(existing, actor);
      return existing;
    }

    const title = project.name.trim() || "Shared project";
    const [room] = await db
      .insert(rooms)
      .values({
        companyId: project.companyId,
        projectId,
        title,
        kind: "project_shared",
        status: "active",
        createdByUserId: actor.userId,
      })
      .returning();

    await ensureCeoParticipant(room, actor);

    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room.created",
      entityType: "room",
      entityId: room.id,
      details: { title: room.title, projectId, projectShared: true },
    });

    return room;
  }

  async function assertRoomAccess(roomId: string, actor: ActorContext) {
    const room = await getRoomOrThrow(roomId);
    if (actor.isLocalImplicit) return room;
    if (!actor.userId) throw forbidden("Board user required");
    const member = await getActiveRoomMember(roomId, actor.userId);
    if (!member) {
      if (isOwnerOrAdmin(actor) || (await tryAutoJoinDefaultRoomMember(room, actor))) {
        return room;
      }
      if (await hasGrantProjectRoomAccess(room, actor)) {
        return room;
      }
      throw forbidden("Room membership required");
    }
    return room;
  }

  async function listActiveMembers(roomId: string) {
    const now = new Date();
    return db
      .select()
      .from(roomMembers)
      .where(
        and(
          eq(roomMembers.roomId, roomId),
          isNull(roomMembers.leftAt),
          or(isNull(roomMembers.expiresAt), gt(roomMembers.expiresAt, now)),
        ),
      )
      .orderBy(asc(roomMembers.joinedAt));
  }

  async function listActiveParticipants(roomId: string) {
    return db
      .select()
      .from(roomParticipants)
      .where(and(eq(roomParticipants.roomId, roomId), isNull(roomParticipants.leftAt)))
      .orderBy(asc(roomParticipants.joinedAt));
  }

  async function listActiveAdvisorParticipants(roomId: string) {
    const rows = await listActiveParticipants(roomId);
    return rows.filter((row) => row.role === "advisor" && row.agentId);
  }

  async function getActiveAgentParticipant(roomId: string, agentId: string) {
    return db
      .select()
      .from(roomParticipants)
      .where(
        and(
          eq(roomParticipants.roomId, roomId),
          eq(roomParticipants.agentId, agentId),
          eq(roomParticipants.participantType, "agent"),
          isNull(roomParticipants.leftAt),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function ensureAdvisorParticipant(
    room: typeof rooms.$inferSelect,
    agentId: string,
    actor: ActorContext,
  ) {
    const agent = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, room.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent || agent.status === "terminated") {
      throw unprocessable("Advisor agent is not active in this company");
    }
    if (agent.role === "ceo") {
      throw unprocessable("Proxy is already the room facilitator — invite a domain advisor instead");
    }

    const existing = await getActiveAgentParticipant(room.id, agentId);
    if (existing) {
      if (existing.role !== "advisor") {
        throw conflict("Agent is already seated with a different room role");
      }
      return existing;
    }

    const activeAdvisors = await listActiveAdvisorParticipants(room.id);
    if (activeAdvisors.length >= MAX_ROOM_ADVISOR_PARTICIPANTS) {
      throw unprocessable(
        `At most ${MAX_ROOM_ADVISOR_PARTICIPANTS} advisors can be seated in this room`,
      );
    }

    const prior = await db
      .select()
      .from(roomParticipants)
      .where(and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.agentId, agentId)))
      .then((rows) => rows[0] ?? null);

    if (prior) {
      const [reactivated] = await db
        .update(roomParticipants)
        .set({ leftAt: null, joinedAt: new Date(), role: "advisor" })
        .where(eq(roomParticipants.id, prior.id))
        .returning();
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_advisor.invited",
        entityType: "room",
        entityId: room.id,
        details: { agentId, reactivated: true },
      });
      return reactivated;
    }

    const [participant] = await db
      .insert(roomParticipants)
      .values({
        roomId: room.id,
        companyId: room.companyId,
        participantType: "agent",
        agentId,
        role: "advisor",
      })
      .returning();

    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_advisor.invited",
      entityType: "room",
      entityId: room.id,
      details: { agentId },
    });
    return participant;
  }

  async function getActiveAdvisorParticipantOrThrow(roomId: string, agentId: string) {
    const participant = await getActiveAgentParticipant(roomId, agentId);
    if (!participant || participant.role !== "advisor") {
      throw forbidden("Agent is not an active advisor in this room");
    }
    return participant;
  }

  async function findAgentReplyToMessage(
    roomId: string,
    companyId: string,
    triggerMessageId: string,
    agentId?: string | null,
  ) {
    const rows = await db
      .select()
      .from(roomMessages)
      .where(
        and(
          eq(roomMessages.roomId, roomId),
          eq(roomMessages.companyId, companyId),
          eq(roomMessages.authorType, "agent"),
          ...(agentId ? [eq(roomMessages.authorAgentId, agentId)] : []),
        ),
      )
      .orderBy(desc(roomMessages.createdAt));

    return (
      rows.find((row) => {
        const metadata = row.metadata as Record<string, unknown> | null | undefined;
        return metadata?.inReplyToRoomMessageId === triggerMessageId;
      }) ?? null
    );
  }

  async function ensureDefaultRoomTitle(room: typeof rooms.$inferSelect) {
    if (room.title.trim() !== "Conference Room") return room;
    const [updated] = await db
      .update(rooms)
      .set({ title: DEFAULT_ROOM_TITLE, updatedAt: new Date() })
      .where(eq(rooms.id, room.id))
      .returning();
    return updated ?? room;
  }

  /**
   * Ensure the company has a facilitator agent (role `ceo`, product name Proxy).
   * Proxy bootstrap historically created rooms without hiring a CEO — voice/chat
   * then 422'd with "no CEO facilitator". Auto-create so rooms stay usable.
   *
   * Also repairs day-0 agents that were seeded as `process` with no command
   * (unrunnable; heartbeats fail with "Process adapter missing command").
   */
  /**
   * Day-0 ensure historically created Proxy with empty adapterConfig and no
   * instruction files, so live chat then ran with no SOUL excerpt. Materialize
   * the proxy bundle when SOUL.md is missing.
   *
   * The seed is file-granular (`preserveExistingFiles`), and that is load
   * bearing rather than tidiness: the trigger is SOUL.md alone being
   * unreadable, but a plain `replaceExisting: false` materialize still writes
   * EVERY file in the bundle, so a customized AGENTS.md, HEARTBEAT.md or
   * TOOLS.md was overwritten with canonical bytes by something as ordinary as
   * listing rooms. Only the genuinely missing files are written now, and only
   * those are stamped, so the provenance record never claims a write that did
   * not happen.
   */
  async function ensureFacilitatorInstructionBundle(agent: typeof agents.$inferSelect) {
    const instructions = agentInstructionsService();
    let soulPresent = false;
    try {
      await instructions.readFile(agent, "SOUL.md");
      soulPresent = true;
    } catch {
      // Missing or unreadable: seed day-0 proxy persona below.
    }

    if (soulPresent) {
      // A readable SOUL.md used to end this check outright, which is exactly
      // why a persona froze at creation: presence was treated as currency. Ask
      // the reconcile whether the file is actually the version this build
      // ships. Off by default, in which case this is a no-op and the historical
      // early return is unchanged. Never allowed to fail a room touch, and
      // never allowed to fall through to the seed path below, which would
      // re-materialize a bundle that already exists.
      const mode = resolveInstructionReconcileMode();
      if (mode !== "off") {
        try {
          await reconcileAgentInstructionBundle(db, agent, mode);
        } catch (error) {
          console.warn(
            "[conference-rooms] instruction bundle reconcile failed for facilitator",
            agent.id,
            error,
          );
        }
      }
      return agent;
    }

    try {
      const assetRole = resolveDefaultAgentInstructionsBundleRole(agent.role);
      const files = await loadDefaultAgentInstructionsBundle(assetRole);
      const materialized = await instructions.materializeManagedBundle(agent, files, {
        entryFile: "AGENTS.md",
        replaceExisting: false,
        preserveExistingFiles: true,
        clearLegacyPromptTemplate: true,
      });
      const seededFiles = Object.fromEntries(
        materialized.writtenFiles
          .filter((filePath) => files[filePath] !== undefined)
          .map((filePath) => [filePath, files[filePath]!] as const),
      );
      const [updated] = await db
        .update(agents)
        .set({
          adapterConfig: materialized.adapterConfig,
          // Record which canonical version day-0 seeding wrote, so "is this
          // agent behind?" is answerable later without hashing every host.
          instructionsProvenance: applyInstructionProvenanceStamps(
            agent.instructionsProvenance,
            buildCanonicalMaterializeStamps(assetRole, seededFiles, "seed"),
          ),
          updatedAt: new Date(),
        })
        .where(eq(agents.id, agent.id))
        .returning();
      await logActivity(db, {
        companyId: agent.companyId,
        actorType: "system",
        actorId: "system",
        action: "agent.updated",
        entityType: "agent",
        entityId: agent.id,
        details: {
          name: agent.name,
          role: agent.role,
          source: "conference_room.ensure_facilitator_instructions",
          reason: "missing_soul_md",
        },
      });
      return updated ?? { ...agent, adapterConfig: materialized.adapterConfig };
    } catch (error) {
      // Chat still works via always-on operating-contracts prompt; don't fail ensure.
      console.warn(
        "[conference-rooms] failed to materialize Proxy instruction bundle",
        agent.id,
        error,
      );
      return agent;
    }
  }

  async function ensureFacilitatorAgent(companyId: string) {
    const existing = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")))
      .orderBy(asc(agents.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) {
      const repaired = await repairUnrunnableFacilitatorAdapter(existing);
      return ensureFacilitatorInstructionBundle(repaired);
    }

    const [created] = await db
      .insert(agents)
      .values({
        companyId,
        name: DEFAULT_FACILITATOR_AGENT_NAME,
        role: "ceo",
        title: "Facilitator",
        status: "idle",
        adapterType: DEFAULT_FACILITATOR_ADAPTER_TYPE,
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        budgetMonthlyCents: 0,
        spentMonthlyCents: 0,
      })
      .returning();

    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "system",
      action: "agent.created",
      entityType: "agent",
      entityId: created.id,
      details: {
        name: created.name,
        role: created.role,
        adapterType: created.adapterType,
        source: "conference_room.ensure_facilitator",
      },
    });
    return ensureFacilitatorInstructionBundle(created);
  }

  async function repairUnrunnableFacilitatorAdapter(agent: typeof agents.$inferSelect) {
    if (!isUnrunnableProcessFacilitatorAdapter(agent.adapterType, agent.adapterConfig)) {
      return agent;
    }

    const nextStatus = agent.status === "error" ? "idle" : agent.status;
    const [updated] = await db
      .update(agents)
      .set({
        adapterType: DEFAULT_FACILITATOR_ADAPTER_TYPE,
        adapterConfig: {},
        status: nextStatus,
        errorReason: nextStatus === "error" ? agent.errorReason : null,
        updatedAt: new Date(),
      })
      .where(eq(agents.id, agent.id))
      .returning();

    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "system",
      actorId: "system",
      action: "agent.updated",
      entityType: "agent",
      entityId: agent.id,
      details: {
        name: agent.name,
        role: agent.role,
        source: "conference_room.repair_facilitator_adapter",
        previousAdapterType: agent.adapterType,
        adapterType: DEFAULT_FACILITATOR_ADAPTER_TYPE,
        previousStatus: agent.status,
        status: nextStatus,
        reason: "process_adapter_missing_command",
      },
    });
    return updated ?? agent;
  }

  async function ensureCeoParticipant(
    room: typeof rooms.$inferSelect,
    actor: ActorContext,
  ) {
    room = await ensureDefaultRoomTitle(room);
    const ceo = await ensureFacilitatorAgent(room.companyId);
    const existing = await getActiveAgentParticipant(room.id, ceo.id);
    if (existing) return existing;

    const prior = await db
      .select()
      .from(roomParticipants)
      .where(and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.agentId, ceo.id)))
      .then((rows) => rows[0] ?? null);

    if (prior) {
      const [reactivated] = await db
        .update(roomParticipants)
        .set({ leftAt: null, joinedAt: new Date(), role: "facilitator" })
        .where(eq(roomParticipants.id, prior.id))
        .returning();
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_participant.seeded",
        entityType: "room",
        entityId: room.id,
        details: { agentId: ceo.id, reactivated: true },
      });
      return reactivated;
    }

    const [participant] = await db
      .insert(roomParticipants)
      .values({
        roomId: room.id,
        companyId: room.companyId,
        participantType: "agent",
        agentId: ceo.id,
        role: "facilitator",
      })
      .returning();

    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_participant.seeded",
      entityType: "room",
      entityId: room.id,
      details: { agentId: ceo.id },
    });
    return participant;
  }

  async function ensureStandingIssue(
    room: typeof rooms.$inferSelect,
    ceo: typeof agents.$inferSelect,
  ) {
    if (room.standingIssueId) {
      const existing = await db
        .select({ id: issuesTable.id })
        .from(issuesTable)
        .where(
          and(eq(issuesTable.id, room.standingIssueId), eq(issuesTable.companyId, room.companyId)),
        )
        .then((rows) => rows[0] ?? null);
      if (existing) return room.standingIssueId;
    }

    const issue = await issues.create(room.companyId, {
      title: `${room.title} facilitator`,
      description: [STANDING_ISSUE_FACILITATION, "", `Room ID: ${room.id}`].join("\n"),
      status: "in_progress",
      priority: "high",
      assigneeAgentId: ceo.id,
      originKind: "conference_room_standing",
      originId: room.id,
    });

    const [updatedRoom] = await db
      .update(rooms)
      .set({ standingIssueId: issue.id, updatedAt: new Date() })
      .where(eq(rooms.id, room.id))
      .returning();

    return updatedRoom.standingIssueId ?? issue.id;
  }

  async function wakeCeoForHumanMessage(input: {
    room: typeof rooms.$inferSelect;
    message: typeof roomMessages.$inferSelect;
    actor: ActorContext;
  }) {
    const enqueueWakeup = await resolveEnqueueWakeup();
    if (!enqueueWakeup) return;
    if (input.message.authorType !== "user") return;

    const existingReply = await findAgentReplyToMessage(
      input.room.id,
      input.room.companyId,
      input.message.id,
    );
    if (existingReply) return;

    const ceo = await findCeoAgent(input.room.companyId);
    await ensureCeoParticipant(input.room, input.actor);
    const standingIssueId = await ensureStandingIssue(input.room, ceo);

    await enqueueWakeup(ceo.id, {
        source: "on_demand",
        triggerDetail: "system",
        reason: CONFERENCE_ROOM_MESSAGE_WAKE_REASON,
        idempotencyKey: `conference_room_message:${input.message.id}`,
        payload: {
          issueId: standingIssueId,
          roomId: input.room.id,
          roomMessageId: input.message.id,
        },
        requestedByActorType: input.actor.actorType,
        requestedByActorId: input.actor.actorId,
        contextSnapshot: {
          issueId: standingIssueId,
          taskId: standingIssueId,
          wakeReason: CONFERENCE_ROOM_MESSAGE_WAKE_REASON,
          roomId: input.room.id,
          roomMessageId: input.message.id,
        },
      })
      .catch(() => undefined);
  }

  async function ensureMember(
    room: typeof rooms.$inferSelect,
    userId: string,
    role: "host" | "member" | "guest",
    actor: ActorContext,
    options?: { expiresAt?: Date | null },
  ) {
    const existing = await getActiveRoomMember(room.id, userId);
    if (existing) {
      if (options?.expiresAt !== undefined) {
        const existingExpiresMs = existing.expiresAt
          ? new Date(existing.expiresAt).getTime()
          : null;
        const nextExpiresMs = options.expiresAt ? options.expiresAt.getTime() : null;
        if (existingExpiresMs !== nextExpiresMs) {
          const [updated] = await db
            .update(roomMembers)
            .set({ expiresAt: options.expiresAt ?? null })
            .where(eq(roomMembers.id, existing.id))
            .returning();
          return updated ?? existing;
        }
      }
      return existing;
    }

    const left = await db
      .select()
      .from(roomMembers)
      .where(and(eq(roomMembers.roomId, room.id), eq(roomMembers.userId, userId)))
      .then((rows) => rows[0] ?? null);

    if (left) {
      const [reactivated] = await db
        .update(roomMembers)
        .set({
          leftAt: null,
          role,
          joinedAt: new Date(),
          expiresAt: options?.expiresAt ?? null,
        })
        .where(eq(roomMembers.id, left.id))
        .returning();
      publishRoomLiveEvent({
        roomId: room.id,
        companyId: room.companyId,
        type: "member.joined",
        payload: { member: reactivated },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_member.invited",
        entityType: "room",
        entityId: room.id,
        details: { userId, role, reactivated: true },
      });
      return reactivated;
    }

    const [member] = await db
      .insert(roomMembers)
      .values({
        roomId: room.id,
        companyId: room.companyId,
        userId,
        role,
        expiresAt: options?.expiresAt ?? null,
      })
      .returning();
    publishRoomLiveEvent({
      roomId: room.id,
      companyId: room.companyId,
      type: "member.joined",
      payload: { member },
    });
    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_member.invited",
      entityType: "room",
      entityId: room.id,
      details: { userId, role },
    });
    return member;
  }

  async function appendTimeline(input: {
    companyId: string;
    proposalId: string;
    decisionId?: string | null;
    eventType: string;
    actor: ActorContext;
    payload?: Record<string, unknown>;
  }) {
    const [event] = await db
      .insert(decisionTimelineEvents)
      .values({
        companyId: input.companyId,
        proposalId: input.proposalId,
        decisionId: input.decisionId ?? null,
        eventType: input.eventType,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        payload: input.payload ?? null,
      })
      .returning();

    if (input.decisionId) {
      const decision = await db
        .select()
        .from(decisions)
        .where(eq(decisions.id, input.decisionId))
        .then((rows) => rows[0] ?? null);
      if (decision?.roomId) {
        publishRoomLiveEvent({
          roomId: decision.roomId,
          companyId: input.companyId,
          type: "timeline.appended",
          payload: { event },
        });
      }
    }

    return event;
  }

  async function getProposalOrThrow(proposalId: string) {
    const proposal = await db
      .select()
      .from(proposals)
      .where(eq(proposals.id, proposalId))
      .then((rows) => rows[0] ?? null);
    if (!proposal) throw notFound("Proposal not found");
    return proposal;
  }

  async function getDecisionOrThrow(decisionId: string) {
    const decision = await db
      .select()
      .from(decisions)
      .where(eq(decisions.id, decisionId))
      .then((rows) => rows[0] ?? null);
    if (!decision) throw notFound("Decision not found");
    return decision;
  }

  async function findCeoAgent(companyId: string) {
    // Deterministic pick: the oldest role="ceo" agent always wins.
    // Auto-create Proxy when missing (same heal path as ensureCeoParticipant).
    return ensureFacilitatorAgent(companyId);
  }

  async function resolveRecommendationAssignee(
    companyId: string,
    recommendation: RoomRecommendationPayload,
    overrideAssigneeAgentId?: string | null,
  ) {
    if (overrideAssigneeAgentId) {
      const agent = await db
        .select({ id: agents.id, companyId: agents.companyId, status: agents.status })
        .from(agents)
        .where(eq(agents.id, overrideAssigneeAgentId))
        .then((rows) => rows[0] ?? null);
      if (agent && agent.companyId === companyId && agent.status !== "terminated") {
        return agent.id;
      }
      throw unprocessable("Assignee agent is not active in this company");
    }

    if (recommendation.assigneeAgentId) {
      const agent = await db
        .select({ id: agents.id, companyId: agents.companyId, status: agents.status })
        .from(agents)
        .where(eq(agents.id, recommendation.assigneeAgentId))
        .then((rows) => rows[0] ?? null);
      if (agent && agent.companyId === companyId && agent.status !== "terminated") {
        return agent.id;
      }
    }

    if (recommendation.assigneeAgentName) {
      const byName = await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.companyId, companyId),
            ilike(agents.name, recommendation.assigneeAgentName),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (byName) return byName.id;
    }

    if (recommendation.assigneeRole) {
      const byRole = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.role, recommendation.assigneeRole)))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (byRole) return byRole.id;
    }

    const engineer = await db
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.role, "engineer")))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (engineer) {
      if (recommendation.assigneeAgentName || recommendation.assigneeRole) {
        // The card NAMED someone and we did not find them — the work is being
        // silently rerouted to a different agent. Observable, never silent.
        logger.warn(
          {
            companyId,
            requestedName: recommendation.assigneeAgentName ?? null,
            requestedRole: recommendation.assigneeRole ?? null,
            fallbackAgentId: engineer.id,
            fallbackAgentName: engineer.name,
          },
          "recommendation accept: named assignee not found; falling back to an engineer",
        );
      }
      return engineer.id;
    }

    throw unprocessable(
      "Recommendation has no resolvable assignee — specify assigneeAgentId or assigneeAgentName",
    );
  }

  async function persistAgentRoomMessage(
    room: typeof rooms.$inferSelect,
    agentId: string,
    data: {
      body: string;
      inReplyToRoomMessageId?: string | null;
      extraMetadata?: Record<string, unknown> | null;
      /** When true, always insert — owned-work completion must follow the sync ack. */
      skipExistingReplyLookup?: boolean;
    },
    actor: ActorContext,
  ) {
    if (data.inReplyToRoomMessageId && !data.skipExistingReplyLookup) {
      const existing = await findAgentReplyToMessage(
        room.id,
        room.companyId,
        data.inReplyToRoomMessageId,
        agentId,
      );
      if (existing) return existing;
    }

    const metadata: Record<string, unknown> = {
      ...(data.inReplyToRoomMessageId != null
        ? { inReplyToRoomMessageId: data.inReplyToRoomMessageId }
        : {}),
      ...(data.extraMetadata ?? {}),
    };

    const [message] = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: room.companyId,
        authorType: "agent",
        authorAgentId: agentId,
        body: data.body,
        metadata: Object.keys(metadata).length > 0 ? metadata : null,
      })
      .returning();

    publishRoomLiveEvent({
      roomId: room.id,
      companyId: room.companyId,
      type: "message.created",
      payload: { message },
    });
    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_message.created",
      entityType: "room_message",
      entityId: message.id,
      details: { roomId: room.id, authorType: "agent" },
    });
    await emitRoomUserMentions(db, {
      room,
      message: { id: message.id, body: message.body, authorUserId: null },
      actor,
    });
    return message;
  }

  async function buildCompletedIssueContextMarkdown(
    companyId: string,
    issueId: string,
  ): Promise<string | null> {
    const issue = await issues.getById(issueId);
    if (!issue || issue.companyId !== companyId || issue.status !== "done") return null;

    const comments = await issues.listComments(issueId, { order: "desc", limit: 12 });
    const commentLines = comments
      .slice()
      .reverse()
      .map((comment) => `- ${comment.body.replace(/\s+/g, " ").trim().slice(0, 600)}`)
      .filter((line) => line.length > 2);

    return [
      `Identifier: ${issue.identifier ?? issue.id}`,
      `Title: ${issue.title}`,
      `Status: ${issue.status}`,
      issue.description?.trim()
        ? `\nDescription:\n${issue.description.trim().slice(0, 6000)}`
        : "",
      commentLines.length > 0 ? `\nRecent completion comments:\n${commentLines.join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function updateCompletionSummaryPromptOnMessage(
    roomId: string,
    messageId: string,
    status: RoomCompletionSummaryPrompt["status"],
    actor: ActorContext,
  ) {
    await assertRoomAccess(roomId, actor);
    const message = await db
      .select()
      .from(roomMessages)
      .where(and(eq(roomMessages.id, messageId), eq(roomMessages.roomId, roomId)))
      .then((rows) => rows[0] ?? null);
    if (!message) throw notFound("Room message not found");

    const prompt = readRoomCompletionSummaryPrompt(message.metadata as Record<string, unknown> | null);
    if (!prompt) throw unprocessable("Message has no completion summary prompt");
    if (prompt.status !== "pending") {
      throw conflict("Completion summary prompt already decided", { status: prompt.status });
    }

    const updatedPrompt: RoomCompletionSummaryPrompt = { ...prompt, status };
    const [updatedMessage] = await db
      .update(roomMessages)
      .set({
        metadata: {
          ...(message.metadata as Record<string, unknown> | null),
          completionSummaryPrompt: updatedPrompt,
        },
      })
      .where(eq(roomMessages.id, message.id))
      .returning();

    publishRoomLiveEvent({
      roomId,
      companyId: message.companyId,
      type: "message.created",
      payload: { message: updatedMessage },
    });

    return updatedMessage;
  }

  async function notifyRecommendationIssueCompleted(input: {
    id: string;
    companyId: string;
    identifier: string | null;
    title: string;
    originKind: string | null;
    originId: string | null;
    assigneeAgentId: string | null;
  }) {
    if (input.originKind !== "conference_room_recommendation" || !input.originId) return null;

    const sourceMessage = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.id, input.originId))
      .then((rows) => rows[0] ?? null);
    if (!sourceMessage) return null;

    const recentMessages = await db
      .select()
      .from(roomMessages)
      .where(eq(roomMessages.roomId, sourceMessage.roomId))
      .orderBy(desc(roomMessages.createdAt))
      .limit(80);
    for (const message of recentMessages) {
      const meta = message.metadata as Record<string, unknown> | null;
      if (meta?.workReadyIssueId === input.id) return null;
      const existing = readRoomCompletionSummaryPrompt(meta);
      if (existing?.issueId === input.id) return null;
    }

    const room = await getRoomOrThrow(sourceMessage.roomId);
    const ceo = await findCeoAgent(room.companyId);
    await ensureCeoParticipant(room, SYSTEM_ROOM_ACTOR);

    let assigneeName = "The team";
    if (input.assigneeAgentId) {
      const agent = await db
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, input.assigneeAgentId))
        .then((rows) => rows[0] ?? null);
      if (agent?.name?.trim()) assigneeName = agent.name.trim();
    }

    const context =
      (await buildCompletedIssueContextMarkdown(input.companyId, input.id))?.trim() ?? "";
    const identifier = input.identifier ?? input.id.slice(0, 8);
    const findings =
      context.length > 0
        ? context.slice(0, 3500)
        : `_No detailed findings were attached to ${identifier}. I marked it complete — ask me if you want a deeper follow-up._`;
    const body = [
      `${assigneeName} finished **${identifier}** (*${input.title}*). Here's what I have:`,
      "",
      findings,
    ].join("\n");

    const resultMessage = await persistAgentRoomMessage(
      room,
      ceo.id,
      {
        body,
        extraMetadata: {
          workReadyIssueId: input.id,
          workReadyIssueIdentifier: input.identifier ?? undefined,
          sourceRecommendationMessageId: input.originId,
          assigneeAgentName: assigneeName,
        },
      },
      SYSTEM_ROOM_ACTOR,
    );

    const sourceRec = readRoomRecommendation(
      sourceMessage.metadata as Record<string, unknown> | null,
    );
    const replyToId = (sourceMessage.metadata as Record<string, unknown> | null)
      ?.inReplyToRoomMessageId;
    let userId = "";
    if (typeof replyToId === "string" && replyToId.trim()) {
      userId =
        (await db
          .select({ authorUserId: roomMessages.authorUserId })
          .from(roomMessages)
          .where(eq(roomMessages.id, replyToId))
          .then((rows) => rows[0]?.authorUserId?.trim() ?? "")) || "";
    }
    if (!userId) {
      userId = room.createdByUserId?.trim() ?? "";
    }
    if (!userId) {
      userId =
        (await db
          .select({ authorUserId: roomMessages.authorUserId })
          .from(roomMessages)
          .where(and(eq(roomMessages.roomId, room.id), eq(roomMessages.authorType, "user")))
          .orderBy(desc(roomMessages.createdAt))
          .limit(1)
          .then((rows) => rows[0]?.authorUserId?.trim() ?? "")) || "";
    }

    if (userId && resultMessage?.id) {
      const wikiUpkeep =
        /wiki\s*maintainer/i.test(assigneeName) ||
        /index-refresh|nightly-wiki-lint|cursor-window-processing|refresh\s+llm\s+wiki|llm\s+wiki\s+index|wiki\s+index\s+refresh/i.test(
          input.title,
        );
      if (!wikiUpkeep) {
        await logActivity(db, {
          companyId: room.companyId,
          actorType: "system",
          actorId: "proxy-work-ready",
          action: "conference_room.work.ready",
          entityType: "room_message",
          entityId: resultMessage.id,
          details: {
            roomId: room.id,
            messageId: resultMessage.id,
            issueId: input.id,
            userId,
            title: input.title,
            issueIdentifier: input.identifier,
            assigneeAgentName: assigneeName,
            recommendationTitle: sourceRec?.title ?? null,
          },
        });
      }
    }

    return resultMessage;
  }

  async function postBrainstormSessionEvent(
    roomId: string,
    input: {
      event: RoomBrainstormEvent;
      sessionId: string;
      objective?: string | null;
    },
    actor: ActorContext,
  ) {
    if (!actor.userId && !actor.isLocalImplicit) {
      throw forbidden("Board user required");
    }
    const room = await assertRoomAccess(roomId, actor);
    const body =
      input.event === "brainstorm_started"
        ? brainstormSessionStartedBody(input.objective)
        : input.event === "brainstorm_force_stopped"
          ? brainstormSessionForceStoppedBody()
          : brainstormSessionEndedBody();
    const metadata: Record<string, unknown> = {
      roomEvent: input.event,
      sessionId: input.sessionId,
    };
    if (input.event === "brainstorm_started") {
      metadata.objective = input.objective ?? null;
    }
    const [message] = await db
      .insert(roomMessages)
      .values({
        roomId,
        companyId: room.companyId,
        authorType: "user",
        authorUserId: actor.userId ?? "board",
        body,
        metadata,
      })
      .returning();

    publishRoomLiveEvent({
      roomId,
      companyId: room.companyId,
      type: "message.created",
      payload: { message },
    });
    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_message.created",
      entityType: "room_message",
      entityId: message.id,
      details: { roomId, roomEvent: input.event, sessionId: input.sessionId },
    });
    return message;
  }

  async function postConversationModeEvent(
    roomId: string,
    conversationMode: string,
    actor: ActorContext,
  ) {
    if (!actor.userId && !actor.isLocalImplicit) {
      throw forbidden("Board user required");
    }
    const room = await assertRoomAccess(roomId, actor);
    const body = conversationModeChangedBody(conversationMode);
    const [message] = await db
      .insert(roomMessages)
      .values({
        roomId,
        companyId: room.companyId,
        authorType: "user",
        authorUserId: actor.userId ?? "board",
        body,
        metadata: {
          roomEvent: "conversation_mode_changed",
          conversationMode,
        },
      })
      .returning();

    publishRoomLiveEvent({
      roomId,
      companyId: room.companyId,
      type: "message.created",
      payload: { message },
    });
    await logActivity(db, {
      companyId: room.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room_message.created",
      entityType: "room_message",
      entityId: message.id,
      details: { roomId, roomEvent: "conversation_mode_changed", conversationMode },
    });
    return message;
  }

  return {
    listRooms: async (companyId: string, actor: ActorContext) => {
      let existing = await db
        .select()
        .from(rooms)
        .where(
          and(
            eq(rooms.companyId, companyId),
            eq(rooms.status, "active"),
            isNull(rooms.projectId),
          ),
        )
        .orderBy(asc(rooms.createdAt));

      if (existing.length === 0) {
        const room = await thisCreateDefaultRoom(companyId, actor);
        existing = [room];
      } else {
        await ensureCeoParticipant(existing[0]!, actor);
        if (actor.userId) {
          await tryAutoJoinDefaultRoomMember(existing[0]!, actor);
        }
        const refreshed = await db
          .select()
          .from(rooms)
          .where(eq(rooms.id, existing[0]!.id))
          .then((rows) => rows[0] ?? null);
        if (refreshed) existing[0] = refreshed;
      }

      const grantProjectIds = await listActiveGrantProjectIds(companyId, actor.userId);
      const projectRooms: typeof existing = [];
      for (const projectId of grantProjectIds) {
        const projectRoom = await ensureProjectRoom(projectId, actor);
        if (projectRoom) projectRooms.push(projectRoom);
      }

      const byId = new Map<string, (typeof existing)[number]>();
      for (const room of [...existing, ...projectRooms]) {
        byId.set(room.id, room);
      }
      return [...byId.values()].sort((a, b) => {
        const aDefault = a.projectId == null ? 0 : 1;
        const bDefault = b.projectId == null ? 0 : 1;
        if (aDefault !== bDefault) return aDefault - bDefault;
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });
    },

    getRoom: async (roomId: string, actor: ActorContext) => {
      let room = await assertRoomAccess(roomId, actor);
      await ensureCeoParticipant(room, actor);
      room = await getRoomOrThrow(roomId);
      const members = await listActiveMembers(roomId);
      const participants = await listActiveParticipants(roomId);
      return { ...room, members, participants };
    },

    updateRoomMode: async (roomId: string, data: UpdateRoomMode, actor: ActorContext) => {
      if (!actor.userId && !actor.isLocalImplicit) {
        throw forbidden("Board user required");
      }
      const room = await assertRoomAccess(roomId, actor);
      const nextMode = data.conversationMode ?? room.conversationMode ?? "discussion";
      if (data.conversationMode && !isV1ConversationMode(data.conversationMode)) {
        throw unprocessable("Conversation mode is not available yet");
      }
      const patch: Partial<typeof rooms.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (data.conversationMode !== undefined) {
        patch.conversationMode = data.conversationMode;
        if (data.conversationMode !== room.conversationMode) {
          const startedAt = new Date();
          patch.modeStartedAt = startedAt;
          if (data.conversationMode === "brainstorm") {
            patch.modeExpiresAt = new Date(startedAt.getTime() + BRAINSTORM_SESSION_DURATION_MS);
          } else if (data.conversationMode === "discussion") {
            patch.modeObjective = null;
            patch.modeExpiresAt = null;
          }
        }
      }
      if (data.modeObjective !== undefined) {
        patch.modeObjective = data.modeObjective;
      }
      if (data.extendBrainstormSession) {
        if ((room.conversationMode ?? "discussion") !== "brainstorm") {
          throw unprocessable("Can only extend an active brainstorm session");
        }
        const currentExpiresMs = resolveBrainstormExpiresAtMs(
          room.modeExpiresAt,
          room.modeStartedAt,
        );
        const baseMs = currentExpiresMs ?? Date.now();
        patch.modeExpiresAt = new Date(baseMs + BRAINSTORM_SESSION_EXTEND_MS);
      }

      const [updated] = await db
        .update(rooms)
        .set(patch)
        .where(eq(rooms.id, roomId))
        .returning();

      publishRoomLiveEvent({
        roomId,
        companyId: room.companyId,
        type: "room.mode_changed",
        payload: {
          conversationMode: updated.conversationMode,
          modeObjective: updated.modeObjective,
          modeStartedAt: updated.modeStartedAt,
          modeExpiresAt: updated.modeExpiresAt,
        },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.mode_updated",
        entityType: "room",
        entityId: roomId,
        details: {
          conversationMode: updated.conversationMode,
          modeObjective: updated.modeObjective,
        },
      });

      if (
        data.conversationMode === "brainstorm" &&
        data.conversationMode !== (room.conversationMode ?? "discussion")
      ) {
        await postBrainstormSessionEvent(
          roomId,
          {
            event: "brainstorm_started",
            sessionId: randomUUID(),
            objective: updated.modeObjective ?? null,
          },
          actor,
        );
      }

      const previousMode = room.conversationMode ?? "discussion";
      if (
        data.conversationMode === "discussion" &&
        data.conversationMode !== previousMode &&
        previousMode === "brainstorm"
      ) {
        const recentMessages = await db
          .select()
          .from(roomMessages)
          .where(eq(roomMessages.roomId, roomId))
          .orderBy(desc(roomMessages.createdAt))
          .limit(5);
        const justEndedBrainstorm = recentMessages.some(
          (message) =>
            readRoomBrainstormEvent(message.metadata as Record<string, unknown> | null)
              ?.roomEvent === "brainstorm_ended",
        );
        if (!justEndedBrainstorm) {
          await postConversationModeEvent(roomId, "discussion", actor);
        }
      }

      return updated;
    },

    forceStopBrainstorm: async (roomId: string, actor: ActorContext) => {
      if (!actor.userId && !actor.isLocalImplicit) {
        throw forbidden("Board user required");
      }
      const room = await assertRoomAccess(roomId, actor);
      if ((room.conversationMode ?? "discussion") !== "brainstorm") {
        throw unprocessable("Force Stop is only available during an active brainstorm session");
      }

      const recentMessages = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.roomId, roomId))
        .orderBy(desc(roomMessages.createdAt))
        .limit(40);
      const sessionId = resolveActiveBrainstormSessionId(recentMessages);
      if (!sessionId) {
        throw unprocessable("No active brainstorm session to force stop");
      }

      abortConferenceRoomStreams(roomId);

      await postBrainstormSessionEvent(
        roomId,
        { event: "brainstorm_force_stopped", sessionId },
        actor,
      );

      const modeStartedAt = new Date();
      const [updated] = await db
        .update(rooms)
        .set({
          conversationMode: "discussion",
          modeObjective: null,
          modeExpiresAt: null,
          modeStartedAt,
          updatedAt: new Date(),
        })
        .where(eq(rooms.id, roomId))
        .returning();

      publishRoomLiveEvent({
        roomId,
        companyId: room.companyId,
        type: "room.mode_changed",
        payload: {
          conversationMode: updated.conversationMode,
          modeObjective: updated.modeObjective,
          modeStartedAt: updated.modeStartedAt,
          modeExpiresAt: updated.modeExpiresAt,
        },
      });

      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.mode_updated",
        entityType: "room",
        entityId: roomId,
        details: {
          conversationMode: updated.conversationMode,
          modeObjective: updated.modeObjective,
          forceStopped: true,
          sessionId,
        },
      });

      return updated;
    },

    updateRoom: async (roomId: string, data: UpdateRoom, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can update room settings");
      }
      const room = await assertRoomAccess(roomId, actor);
      const issue = await db
        .select({ id: issuesTable.id })
        .from(issuesTable)
        .where(
          and(
            eq(issuesTable.id, data.standingIssueId),
            eq(issuesTable.companyId, room.companyId),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!issue) {
        throw notFound("Issue not found in this company");
      }

      const [updated] = await db
        .update(rooms)
        .set({
          standingIssueId: data.standingIssueId,
          updatedAt: new Date(),
        })
        .where(eq(rooms.id, roomId))
        .returning();

      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.updated",
        entityType: "room",
        entityId: roomId,
        details: { standingIssueId: updated.standingIssueId },
      });
      return updated;
    },

    postBrainstormSessionEvent,

    inviteMember: async (roomId: string, data: InviteRoomMember, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can invite room members");
      }
      const room = await assertRoomAccess(roomId, actor);
      await requireActiveCompanyMember(room.companyId, data.userId);
      return ensureMember(room, data.userId, data.role === "host" ? "host" : "member", actor);
    },

    removeMember: async (roomId: string, userId: string, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can remove room members");
      }
      const room = await assertRoomAccess(roomId, actor);
      const member = await getActiveRoomMember(roomId, userId);
      if (!member) throw notFound("Room member not found");

      const [updated] = await db
        .update(roomMembers)
        .set({ leftAt: new Date() })
        .where(eq(roomMembers.id, member.id))
        .returning();

      publishRoomLiveEvent({
        roomId,
        companyId: room.companyId,
        type: "member.left",
        payload: { member: updated },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_member.removed",
        entityType: "room",
        entityId: roomId,
        details: { userId },
      });
      return updated;
    },

    listMessages: async (roomId: string, actor: ActorContext, limit = 100) => {
      await assertRoomAccess(roomId, actor);
      const rows = await db
        .select()
        .from(roomMessages)
        .where(eq(roomMessages.roomId, roomId))
        .orderBy(desc(roomMessages.createdAt))
        .limit(Math.min(Math.max(limit, 1), 500));
      return rows.reverse();
    },

    postMessage: async (
      roomId: string,
      data: CreateRoomMessage & { metadata?: Record<string, unknown> | null },
      actor: ActorContext,
    ) => {
      if (!actor.userId && !actor.isLocalImplicit) {
        throw forbidden("Board user required");
      }
      const room = await assertRoomAccess(roomId, actor);
      const authorUserId = actor.userId ?? "board";
      const attachments = await resolveRoomMessageAttachmentRecords(
        db,
        room,
        data.attachmentAssetIds ?? [],
      );
      const trimmedBody = data.body.trim();
      const body = trimmedBody || (attachments.length > 0 ? formatAttachmentOnlyMessageBody(attachments) : "");
      if (!body) {
        throw unprocessable("Message body or attachments required");
      }
      const metadata =
        data.metadata != null
          ? { ...data.metadata, ...(attachments.length > 0 ? { attachments } : {}) }
          : attachments.length > 0
            ? { attachments }
            : null;
      const [message] = await db
        .insert(roomMessages)
        .values({
          roomId,
          companyId: room.companyId,
          authorType: "user",
          authorUserId,
          body,
          metadata: metadata && Object.keys(metadata).length > 0 ? metadata : null,
        })
        .returning();

      publishRoomLiveEvent({
        roomId,
        companyId: room.companyId,
        type: "message.created",
        payload: { message },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_message.created",
        entityType: "room_message",
        entityId: message.id,
        details: { roomId },
      });
      await emitRoomUserMentions(db, {
        room,
        message: { id: message.id, body: message.body, authorUserId },
        actor,
      });
      return message;
    },

    /** User-authorized cross-room post from private Proxy (Slice E act-on-behalf). */
    postMessageOnBehalf: async (
      roomId: string,
      data: { body: string },
      actor: ActorContext,
      onBehalf: { onBehalfOfUserId: string; sourceRoomId: string },
    ) => {
      if (!actor.userId || actor.userId !== onBehalf.onBehalfOfUserId) {
        throw forbidden("Board user required");
      }
      if (roomId === onBehalf.sourceRoomId) {
        throw unprocessable("Act-on-behalf posts must target a different room");
      }
      const room = await assertRoomAccess(roomId, actor);
      const authorUserId = actor.userId;
      const body = data.body.trim();
      if (!body) {
        throw unprocessable("Message body required");
      }
      const metadata = buildProxyActOnBehalfMessageMetadata({
        onBehalfOfUserId: onBehalf.onBehalfOfUserId,
        sourceRoomId: onBehalf.sourceRoomId,
      });
      const [message] = await db
        .insert(roomMessages)
        .values({
          roomId,
          companyId: room.companyId,
          authorType: "user",
          authorUserId,
          body,
          metadata,
        })
        .returning();

      publishRoomLiveEvent({
        roomId,
        companyId: room.companyId,
        type: "message.created",
        payload: { message },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_message.created",
        entityType: "room_message",
        entityId: message.id,
        details: { roomId, proxyActOnBehalf: true },
      });
      await emitRoomUserMentions(db, {
        room,
        message: { id: message.id, body: message.body, authorUserId },
        actor,
      });
      return message;
    },

    /** Persist a CEO facilitator reply without waking the CEO agent (fast stream lane). */
    postFacilitatorReply: async (
      roomId: string,
      data: {
        body: string;
        inReplyToRoomMessageId: string;
        recommendation?: RoomRecommendationPayload | null;
        extraMetadata?: Record<string, unknown>;
      },
      actor: ActorContext,
    ) => {
      const room = await assertRoomAccess(roomId, actor);
      const ceo = await findCeoAgent(room.companyId);
      await ensureCeoParticipant(room, actor);
      const recommendationMetadata =
        data.recommendation != null
          ? {
              recommendation: {
                ...data.recommendation,
                status: "pending" as const,
              },
            }
          : {};
      const extraMetadata =
        data.extraMetadata != null || data.recommendation != null
          ? { ...recommendationMetadata, ...(data.extraMetadata ?? {}) }
          : null;
      const message = await persistAgentRoomMessage(
        room,
        ceo.id,
        {
          body: data.body,
          inReplyToRoomMessageId: data.inReplyToRoomMessageId,
          extraMetadata,
        },
        {
          actorType: "agent",
          actorId: ceo.id,
          userId: null,
          agentId: ceo.id,
          membershipRole: actor.membershipRole,
          isLocalImplicit: actor.isLocalImplicit,
        },
      );
      if (data.recommendation != null) {
        const replyTo = await db
          .select({ authorUserId: roomMessages.authorUserId })
          .from(roomMessages)
          .where(eq(roomMessages.id, data.inReplyToRoomMessageId))
          .then((rows) => rows[0] ?? null);
        const userId = replyTo?.authorUserId?.trim() || actor.userId?.trim() || "";
        if (userId) {
          await roomRecommendationReminderService(db).schedule({
            companyId: room.companyId,
            roomId: room.id,
            messageId: message.id,
            userId,
            title: data.recommendation.title,
          });
        }
      }
      return message;
    },

    /** System-owned facilitator reply (owned-work investigation follow-ups, etc.). */
    postSystemFacilitatorReply: async (
      roomId: string,
      data: {
        body: string;
        inReplyToRoomMessageId?: string;
        extraMetadata?: Record<string, unknown> | null;
        /**
         * Owned-work completion intentionally posts a second facilitator reply to the
         * same trigger after the sync "I'll look into it" ack. Skip dedup or the
         * completion is swallowed and the job is falsely marked succeeded.
         */
        skipExistingReplyLookup?: boolean;
      },
    ) => {
      const room = await getRoomOrThrow(roomId);
      const ceo = await findCeoAgent(room.companyId);
      await ensureCeoParticipant(room, SYSTEM_ROOM_ACTOR);
      return persistAgentRoomMessage(
        room,
        ceo.id,
        {
          body: data.body,
          inReplyToRoomMessageId: data.inReplyToRoomMessageId,
          extraMetadata: data.extraMetadata ?? null,
          skipExistingReplyLookup: data.skipExistingReplyLookup,
        },
        SYSTEM_ROOM_ACTOR,
      );
    },

    /**
     * Conversation Leadership session-open: persist a store-backed CoS brief
     * with voiceDisposition listen so clients can TTS then open Listening.
     * Soft reopen / first-use always insert a new (usually hidden) row so TTS
     * can fire; clients hide greetings from the transcript.
     */
    postSessionOpenBrief: async (
      roomId: string,
      data: {
        body: string;
        extraMetadata?: Record<string, unknown> | null;
      },
      actor: ActorContext,
    ) => {
      const room = await assertRoomAccess(roomId, actor);
      const ceo = await findCeoAgent(room.companyId);
      await ensureCeoParticipant(room, actor);
      return persistAgentRoomMessage(
        room,
        ceo.id,
        {
          body: data.body,
          extraMetadata: data.extraMetadata ?? null,
        },
        {
          actorType: "agent",
          actorId: ceo.id,
          userId: null,
          agentId: ceo.id,
          membershipRole: actor.membershipRole,
          isLocalImplicit: actor.isLocalImplicit,
        },
      );
    },

    inviteAdvisor: async (roomId: string, data: InviteRoomAdvisor, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can invite room advisors");
      }
      const room = await assertRoomAccess(roomId, actor);
      return ensureAdvisorParticipant(room, data.agentId, actor);
    },

    removeAdvisor: async (roomId: string, agentId: string, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can remove room advisors");
      }
      const room = await assertRoomAccess(roomId, actor);
      const participant = await getActiveAdvisorParticipantOrThrow(roomId, agentId);
      const [updated] = await db
        .update(roomParticipants)
        .set({ leftAt: new Date() })
        .where(eq(roomParticipants.id, participant.id))
        .returning();
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_advisor.removed",
        entityType: "room",
        entityId: roomId,
        details: { agentId },
      });
      return updated;
    },

    listSeatedAdvisors: async (roomId: string, actor: ActorContext) => {
      const room = await assertRoomAccess(roomId, actor);
      const advisorRows = await listActiveAdvisorParticipants(room.id);
      if (advisorRows.length === 0) return [];

      const agentIds = advisorRows
        .map((row) => row.agentId)
        .filter((id): id is string => typeof id === "string");
      if (agentIds.length === 0) return [];

      const agentRows = await db
        .select({ id: agents.id, name: agents.name, role: agents.role, title: agents.title })
        .from(agents)
        .where(and(eq(agents.companyId, room.companyId)));

      return advisorRows
        .map((participant) => {
          const agent = agentRows.find((row) => row.id === participant.agentId);
          if (!agent) return null;
          return {
            participant,
            agentId: agent.id,
            name: agent.name,
            role: agent.role,
            title: agent.title,
          };
        })
        .filter((row): row is NonNullable<typeof row> => row != null);
    },

    /** Persist an advisor SSE reply without waking the worker agent. */
    postAdvisorReply: async (
      roomId: string,
      agentId: string,
      data: {
        body: string;
        inReplyToRoomMessageId: string;
      },
      actor: ActorContext,
    ) => {
      const room = await assertRoomAccess(roomId, actor);
      await getActiveAdvisorParticipantOrThrow(roomId, agentId);
      return persistAgentRoomMessage(
        room,
        agentId,
        {
          body: data.body,
          inReplyToRoomMessageId: data.inReplyToRoomMessageId,
          extraMetadata: { advisorStream: true },
        },
        {
          actorType: "agent",
          actorId: agentId,
          userId: null,
          agentId,
          membershipRole: actor.membershipRole,
          isLocalImplicit: actor.isLocalImplicit,
        },
      );
    },

    assertActiveAdvisorParticipant: async (roomId: string, agentId: string, actor: ActorContext) => {
      await assertRoomAccess(roomId, actor);
      return getActiveAdvisorParticipantOrThrow(roomId, agentId);
    },

    postAgentMessage: async (
      roomId: string,
      data: CreateAgentRoomMessage,
      actor: ActorContext,
    ) => {
      if (actor.actorType !== "agent" || !actor.agentId) {
        throw forbidden("Agent access required");
      }
      const room = await getRoomOrThrow(roomId);
      const agentRow = await db
        .select({ companyId: agents.companyId })
        .from(agents)
        .where(eq(agents.id, actor.agentId))
        .then((rows) => rows[0] ?? null);
      if (!agentRow || agentRow.companyId !== room.companyId) {
        throw forbidden("Agent cannot post to this room");
      }
      const participant = await getActiveAgentParticipant(roomId, actor.agentId);
      if (!participant) {
        throw forbidden("Active room participant required");
      }

      return persistAgentRoomMessage(room, actor.agentId, data, actor);
    },

    createProposal: async (roomId: string, data: CreateProposal, actor: ActorContext) => {
      const room = await assertRoomAccess(roomId, actor);
      const [proposal] = await db
        .insert(proposals)
        .values({
          companyId: room.companyId,
          roomId: room.id,
          source: "conference_room",
          title: data.title,
          body: data.body ?? "",
          status: "open",
          createdByUserId: actor.userId,
        })
        .returning();

      const event = await appendTimeline({
        companyId: room.companyId,
        proposalId: proposal.id,
        eventType: "proposal_created",
        actor,
        payload: { title: proposal.title },
      });

      publishRoomLiveEvent({
        roomId: room.id,
        companyId: room.companyId,
        type: "proposal.updated",
        payload: { proposal, event },
      });
      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "proposal.created",
        entityType: "proposal",
        entityId: proposal.id,
        details: { roomId: room.id },
      });
      return proposal;
    },

    updateProposal: async (proposalId: string, data: UpdateProposal, actor: ActorContext) => {
      const proposal = await getProposalOrThrow(proposalId);
      if (proposal.roomId) await assertRoomAccess(proposal.roomId, actor);
      if (!["draft", "open"].includes(proposal.status)) {
        throw unprocessable("Only draft or open proposals can be updated");
      }

      const [updated] = await db
        .update(proposals)
        .set({
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.body !== undefined ? { body: data.body } : {}),
          updatedAt: new Date(),
        })
        .where(eq(proposals.id, proposalId))
        .returning();

      if (updated.roomId) {
        publishRoomLiveEvent({
          roomId: updated.roomId,
          companyId: updated.companyId,
          type: "proposal.updated",
          payload: { proposal: updated },
        });
      }
      await logActivity(db, {
        companyId: updated.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "proposal.updated",
        entityType: "proposal",
        entityId: updated.id,
      });
      return updated;
    },

    submitApproval: async (proposalId: string, data: SubmitProposalApproval, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can approve proposals");
      }
      const proposal = await getProposalOrThrow(proposalId);
      if (proposal.roomId) await assertRoomAccess(proposal.roomId, actor);
      if (!["open", "in_approval"].includes(proposal.status)) {
        throw unprocessable("Proposal is not open for approval");
      }
      if (data.value === "rejected") {
        return rejectProposal(proposalId, actor, data.note ?? null);
      }

      const [approval] = await db
        .insert(proposalApprovals)
        .values({
          proposalId,
          companyId: proposal.companyId,
          principalType: "user",
          principalId: actor.userId ?? actor.actorId,
          value: "approved",
          note: data.note ?? null,
        })
        .returning();

      const [updated] = await db
        .update(proposals)
        .set({ status: "in_approval", updatedAt: new Date() })
        .where(eq(proposals.id, proposalId))
        .returning();

      await appendTimeline({
        companyId: proposal.companyId,
        proposalId,
        eventType: "approved",
        actor,
        payload: { approvalId: approval.id },
      });

      // R1 single-approver: approval immediately records an immutable decision.
      const decision = await recordDecisionInternal(proposalId, {
        summary: updated.title,
      }, actor);

      if (updated.roomId) {
        publishRoomLiveEvent({
          roomId: updated.roomId,
          companyId: updated.companyId,
          type: "proposal.updated",
          payload: { proposal: { ...updated, status: "approved" }, decision },
        });
      }

      await logActivity(db, {
        companyId: proposal.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "proposal.approved",
        entityType: "proposal",
        entityId: proposalId,
        details: { decisionId: decision.id },
      });

      return { approval, proposal: { ...updated, status: "approved" }, decision };
    },

    rejectProposal: async (proposalId: string, actor: ActorContext, note?: string | null) => {
      return rejectProposal(proposalId, actor, note ?? null);
    },

    deleteProposal: async (proposalId: string, actor: ActorContext) => {
      const proposal = await getProposalOrThrow(proposalId);
      if (proposal.roomId) await assertRoomAccess(proposal.roomId, actor);
      if (!["draft", "open"].includes(proposal.status)) {
        throw unprocessable("Only draft or open proposals can be deleted");
      }

      const existingDecision = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(eq(decisions.proposalId, proposalId))
        .then((rows) => rows[0] ?? null);
      if (existingDecision) {
        throw conflict("Decision already recorded for this proposal");
      }

      const canDelete =
        isOwnerOrAdmin(actor) ||
        (actor.userId != null && proposal.createdByUserId === actor.userId);
      if (!canDelete) {
        throw forbidden("Only the creator or Owner/Admin can delete this proposal");
      }

      await db.delete(proposals).where(eq(proposals.id, proposalId));

      if (proposal.roomId) {
        publishRoomLiveEvent({
          roomId: proposal.roomId,
          companyId: proposal.companyId,
          type: "proposal.updated",
          payload: { proposalId, deleted: true },
        });
      }

      await logActivity(db, {
        companyId: proposal.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "proposal.deleted",
        entityType: "proposal",
        entityId: proposalId,
        details: { roomId: proposal.roomId },
      });

      return { id: proposalId };
    },

    recordDecision: async (proposalId: string, data: RecordDecision, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can record decisions");
      }
      const proposal = await getProposalOrThrow(proposalId);
      if (proposal.roomId) await assertRoomAccess(proposal.roomId, actor);
      return recordDecisionInternal(proposalId, data, actor);
    },

    getDecision: async (decisionId: string, actor: ActorContext) => {
      const decision = await getDecisionOrThrow(decisionId);
      if (decision.roomId) await assertRoomAccess(decision.roomId, actor);
      const proposal = await getProposalOrThrow(decision.proposalId);
      const timeline = await db
        .select()
        .from(decisionTimelineEvents)
        .where(eq(decisionTimelineEvents.proposalId, decision.proposalId))
        .orderBy(asc(decisionTimelineEvents.createdAt));
      const assignments = await db
        .select()
        .from(decisionAssignments)
        .where(eq(decisionAssignments.decisionId, decisionId))
        .orderBy(asc(decisionAssignments.createdAt));
      return { ...decision, proposal, timeline, assignments };
    },

    assignToCeo: async (decisionId: string, data: AssignDecision, actor: ActorContext) => {
      if (!isOwnerOrAdmin(actor)) {
        throw forbidden("Only Owner/Admin can assign decisions to the facilitator");
      }
      const decision = await getDecisionOrThrow(decisionId);
      if (decision.roomId) await assertRoomAccess(decision.roomId, actor);
      if (decision.outcome !== "approved") {
        throw unprocessable("Only approved decisions can be assigned");
      }

      const existing = await db
        .select()
        .from(decisionAssignments)
        .where(eq(decisionAssignments.decisionId, decisionId))
        .then((rows) => rows[0] ?? null);
      if (existing) {
        throw conflict("Decision already assigned", { issueId: existing.issueId });
      }

      const proposal = await getProposalOrThrow(decision.proposalId);
      const ceo = await findCeoAgent(decision.companyId);

      const recentMessages = decision.roomId
        ? await db
            .select()
            .from(roomMessages)
            .where(eq(roomMessages.roomId, decision.roomId))
            .orderBy(desc(roomMessages.createdAt))
            .limit(10)
        : [];

      const excerpt = recentMessages
        .reverse()
        .map((message) => `- ${message.authorUserId ?? message.authorType}: ${message.body}`)
        .join("\n");

      const title = data.title?.trim() || proposal.title;
      const description = [
        data.description?.trim() || proposal.body || decision.summary,
        "",
        `## Decision`,
        `- Decision ID: ${decision.id}`,
        `- Proposal ID: ${proposal.id}`,
        `- Outcome: ${decision.outcome}`,
        `- Summary: ${decision.summary}`,
        excerpt ? `\n## Discussion excerpt\n${excerpt}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const issue = await issues.create(decision.companyId, {
        title,
        description,
        status: "todo",
        priority: "high",
        assigneeAgentId: ceo.id,
        createdByUserId: actor.userId,
        originKind: "conference_room_decision",
        originId: decision.id,
      });

      const [assignment] = await db
        .insert(decisionAssignments)
        .values({
          decisionId,
          companyId: decision.companyId,
          issueId: issue.id,
          assigneeAgentId: ceo.id,
          assignedByUserId: actor.userId,
        })
        .returning();

      await appendTimeline({
        companyId: decision.companyId,
        proposalId: decision.proposalId,
        decisionId,
        eventType: "assigned",
        actor,
        payload: { issueId: issue.id, assigneeAgentId: ceo.id },
      });

      await logActivity(db, {
        companyId: decision.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "decision.assigned",
        entityType: "decision",
        entityId: decisionId,
        details: { issueId: issue.id, assigneeAgentId: ceo.id },
      });

      return { assignment, issue, decision };
    },

    acceptRoomRecommendation: async (
      roomId: string,
      messageId: string,
      data: {
        title?: string;
        description?: string;
        assigneeAgentId?: string;
      },
      actor: ActorContext,
    ) => {
      if (!actor.userId && !actor.isLocalImplicit) {
        throw forbidden("Board user required");
      }
      const room = await assertRoomAccess(roomId, actor);
      const message = await db
        .select()
        .from(roomMessages)
        .where(and(eq(roomMessages.id, messageId), eq(roomMessages.roomId, roomId)))
        .then((rows) => rows[0] ?? null);
      if (!message) throw notFound("Room message not found");

      const recommendation = readRoomRecommendation(
        message.metadata as Record<string, unknown> | null,
      );
      if (!recommendation) {
        throw unprocessable("Message has no pending recommendation");
      }
      if (recommendation.status !== "pending") {
        // Idempotent Accept — calm current-state for voice/push races.
        const status =
          recommendation.status === "accepted"
            ? ("already_accepted" as const)
            : recommendation.status === "dismissed"
              ? ("already_dismissed" as const)
              : ("not_pending" as const);
        return {
          message,
          issue: recommendation.issueId
            ? await issues.getById(recommendation.issueId)
            : null,
          recommendation,
          receiptMessage: null,
          alreadyDecided: true as const,
          status,
          issueId: recommendation.issueId ?? null,
          projectId: recommendation.projectId ?? null,
          agentIds: recommendation.agentIds ?? null,
        };
      }

      await roomRecommendationReminderService(db).cancelForMessage(messageId);

      if (isStaffTeamRecommendation(recommendation)) {
        const title = data.title?.trim() || recommendation.title;
        const description = data.description?.trim() || recommendation.description || title;
        const facilitator = await ensureFacilitatorAgent(room.companyId);
        const staffed = await staffTeamFromRecommendation(db, {
          companyId: room.companyId,
          recommendation: { ...recommendation, title, description },
          actorUserId: actor.userId ?? null,
          facilitator,
          sourceMessageId: message.id,
        });

        const updatedRecommendation: RoomRecommendationRecord = {
          ...recommendation,
          title,
          description,
          kind: "staff_team",
          status: "accepted",
          agentIds: staffed.agentIds,
          decidedAt: new Date().toISOString(),
        };

        const [updatedMessage] = await db
          .update(roomMessages)
          .set({
            metadata: {
              ...(message.metadata as Record<string, unknown> | null),
              recommendation: updatedRecommendation,
            },
          })
          .where(eq(roomMessages.id, message.id))
          .returning();

        publishRoomLiveEvent({
          roomId: room.id,
          companyId: room.companyId,
          type: "message.created",
          payload: { message: updatedMessage },
        });

        await logActivity(db, {
          companyId: room.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "room_recommendation.accepted",
          entityType: "room_message",
          entityId: message.id,
          details: {
            kind: "staff_team",
            agentIds: staffed.agentIds,
            memberCount: staffed.members.length,
          },
        });

        let receiptMessage: typeof updatedMessage | null = null;
        try {
          const receiptBody = formatTeamStaffingReceiptBody({
            title,
            members: staffed.members,
          });
          receiptMessage = await persistAgentRoomMessage(
            room,
            facilitator.id,
            {
              body: receiptBody,
              inReplyToRoomMessageId: message.id,
              extraMetadata: {
                workReceipt: {
                  title,
                  description,
                  kind: "staff_team",
                  agentIds: staffed.agentIds,
                  memberNames: staffed.members.map((m) => m.name),
                },
                workReceiptSource: "staff_team_accept",
              },
            },
            {
              actorType: "system",
              actorId: "system",
              userId: null,
              agentId: null,
              membershipRole: null,
              isLocalImplicit: false,
            },
          );
        } catch (error) {
          console.warn(
            "[conference-rooms] failed to post team staffing receipt",
            message.id,
            error,
          );
        }

        return {
          message: updatedMessage,
          issue: null,
          recommendation: updatedRecommendation,
          receiptMessage,
          alreadyDecided: false as const,
          status: "ok" as const,
          issueId: null,
          projectId: null,
          agentIds: staffed.agentIds,
        };
      }

      if (isOrganizationChangeRecommendation(recommendation)) {
        const title = data.title?.trim() || recommendation.title;
        const description = data.description?.trim() || recommendation.description || title;
        const orgAction = recommendation.action ?? "create_project";
        const projectResult = await executeOrganizationChangeFromRecommendation(db, {
          companyId: room.companyId,
          recommendation: { ...recommendation, title, description },
          roomId: room.id,
          sourceMessageId: message.id,
          actorUserId: actor.userId ?? null,
        });

        const updatedRecommendation: RoomRecommendationRecord = {
          ...recommendation,
          title,
          description,
          kind: "organization_change",
          status: "accepted",
          projectId: projectResult.projectId,
          decidedAt: new Date().toISOString(),
        };

        const [updatedMessage] = await db
          .update(roomMessages)
          .set({
            metadata: {
              ...(message.metadata as Record<string, unknown> | null),
              recommendation: updatedRecommendation,
            },
          })
          .where(eq(roomMessages.id, message.id))
          .returning();

        const existingWorkingContext = readWorkingContext(
          room.metadata as Record<string, unknown> | null,
        );
        let nextRoomMetadata = room.metadata as Record<string, unknown> | null;
        if (orgAction === "create_project") {
          nextRoomMetadata = writeWorkingContext(nextRoomMetadata, {
            projectId: projectResult.projectId,
            setAt: new Date().toISOString(),
            sourceMessageId: message.id,
          });
        } else if (
          orgAction === "archive_project" &&
          existingWorkingContext?.projectId === projectResult.projectId
        ) {
          nextRoomMetadata = writeWorkingContext(nextRoomMetadata, {
            projectId: undefined,
            setAt: new Date().toISOString(),
            sourceMessageId: message.id,
          });
        }

        if (nextRoomMetadata !== room.metadata) {
          await db
            .update(rooms)
            .set({
              metadata: nextRoomMetadata,
              updatedAt: new Date(),
            })
            .where(eq(rooms.id, room.id));
        }

        publishRoomLiveEvent({
          roomId: room.id,
          companyId: room.companyId,
          type: "message.created",
          payload: { message: updatedMessage },
        });

        await logActivity(db, {
          companyId: room.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "room_recommendation.accepted",
          entityType: "room_message",
          entityId: message.id,
          details: {
            kind: "organization_change",
            action: orgAction,
            projectId: projectResult.projectId,
            projectName: projectResult.projectName,
            previousProjectName: projectResult.previousProjectName,
            changed: projectResult.changed,
          },
        });

        let receiptMessage: typeof updatedMessage | null = null;
        try {
          const facilitator = await ensureFacilitatorAgent(room.companyId);
          const receiptBody = formatOrganizationChangeReceiptBody({
            action: orgAction,
            projectName: projectResult.projectName,
            previousProjectName: projectResult.previousProjectName,
          });
          receiptMessage = await persistAgentRoomMessage(
            room,
            facilitator.id,
            {
              body: receiptBody,
              inReplyToRoomMessageId: message.id,
              extraMetadata: {
                workReceipt: {
                  title,
                  description,
                  kind: "organization_change",
                  action: orgAction,
                  projectId: projectResult.projectId,
                  projectName: projectResult.projectName,
                },
                workReceiptSource: "organization_change_accept",
              },
            },
            {
              actorType: "system",
              actorId: "system",
              userId: null,
              agentId: null,
              membershipRole: null,
              isLocalImplicit: false,
            },
          );
        } catch (error) {
          console.warn(
            "[conference-rooms] failed to post organization change receipt",
            message.id,
            error,
          );
        }

        return {
          message: updatedMessage,
          issue: null,
          recommendation: updatedRecommendation,
          receiptMessage,
          alreadyDecided: false as const,
          status: "ok" as const,
          issueId: null,
          projectId: projectResult.projectId,
          agentIds: null,
        };
      }

      const title = data.title?.trim() || recommendation.title;
      const description = data.description?.trim() || recommendation.description || title;
      const effectiveRecommendation =
        recommendation.kind === "knowledge_update" || recommendation.kind === "brainstorm_summary"
          ? {
              ...recommendation,
              assigneeAgentName: recommendation.assigneeAgentName ?? "Wiki Maintainer",
              assigneeRole: recommendation.assigneeRole ?? "knowledge-maintainer",
            }
          : recommendation;
      const assigneeAgentId = await resolveRecommendationAssignee(
        room.companyId,
        effectiveRecommendation,
        data.assigneeAgentId,
      );
      const projectId =
        (await resolveRecommendationProjectId(room.companyId, recommendation)) ??
        resolveProjectIdFromWorkingContext(
          recommendation,
          room.metadata as Record<string, unknown> | null,
        );
      const parentId = await resolveRecommendationParentIssueId(
        room.companyId,
        recommendation.parentIssueIdentifier,
      );
      const knowledgeCaptureLines =
        recommendation.kind === "knowledge_update" || recommendation.kind === "brainstorm_summary"
          ? [
              "",
              "## Knowledge capture",
              ...(recommendation.wikiPath
                ? [`- Target path: \`${recommendation.wikiPath}\``]
                : []),
              ...(recommendation.entryType
                ? [`- Entry type: ${recommendation.entryType.replace(/_/g, " ")}`]
                : []),
              ...(recommendation.sourceExcerpt
                ? [`- Source excerpt: ${recommendation.sourceExcerpt}`]
                : []),
              recommendation.kind === "brainstorm_summary"
                ? "- Writer: Wiki Maintainer (brainstorm synthesis archive)"
                : "- Writer: Wiki Maintainer (git-backed Knowledge Base)",
              "- After merge: run Knowledge Base sync to refresh the search index",
            ]
          : [];

      let issue: NonNullable<Awaited<ReturnType<typeof issues.getById>>>;
      const existingIssueIdentifier = recommendation.existingIssueIdentifier?.trim();
      if (existingIssueIdentifier) {
        const existingRow = await issues.getByIdentifier(existingIssueIdentifier);
        if (!existingRow || existingRow.companyId !== room.companyId) {
          throw unprocessable(`Issue ${existingIssueIdentifier} was not found in this company`);
        }
        const nextAssigneeAgentId = assigneeAgentId ?? existingRow.assigneeAgentId ?? null;
        if (nextAssigneeAgentId && nextAssigneeAgentId !== existingRow.assigneeAgentId) {
          await issues.update(existingRow.id, {
            assigneeAgentId: nextAssigneeAgentId,
          });
        }
        if (existingRow.status === "backlog") {
          await issues.update(existingRow.id, { status: "todo" });
        }
        const refreshed = await issues.getById(existingRow.id);
        if (!refreshed) {
          throw unprocessable(`Issue ${existingIssueIdentifier} was not found in this company`);
        }
        issue = refreshed;
      } else {
        issue = await issues.create(room.companyId, {
          title,
          description: [
            description,
            "",
            "## Origin",
            `- Conference Room ${
              recommendation.kind === "knowledge_update"
                ? "knowledge update"
                : recommendation.kind === "brainstorm_summary"
                  ? "brainstorm summary"
                  : "recommendation"
            } accepted by ${actor.userId ?? "board"}`,
            `- Source message: ${message.id}`,
            ...(projectId ? [`- Project: ${recommendation.projectName ?? projectId}`] : []),
            ...(parentId ? [`- Parent: ${recommendation.parentIssueIdentifier ?? parentId}`] : []),
            ...knowledgeCaptureLines,
          ].join("\n"),
          status: "todo",
          priority: "high",
          assigneeAgentId,
          projectId: projectId ?? undefined,
          parentId: parentId ?? undefined,
          createdByUserId: actor.userId,
          originKind: "conference_room_recommendation",
          originId: message.id,
        });
      }

      const updatedRecommendation: RoomRecommendationRecord = {
        ...recommendation,
        title,
        description,
        assigneeAgentId,
        status: "accepted",
        issueId: issue.id,
        issueIdentifier: issue.identifier ?? undefined,
        decidedAt: new Date().toISOString(),
      };

      const [updatedMessage] = await db
        .update(roomMessages)
        .set({
          metadata: {
            ...(message.metadata as Record<string, unknown> | null),
            recommendation: updatedRecommendation,
          },
        })
        .where(eq(roomMessages.id, message.id))
        .returning();

      // CommitmentRecord P1 (observe-only): the founder's Accept turns the
      // promise into durable work. Link the issue and record the transition
      // with the platform-fact evidence; never disturb the accept path.
      await observeCommitment(
        commitmentRecordService(db)
          .findByRecommendationMessageId(message.id)
          .then(async (record) => {
            if (!record) return;
            const commitments = commitmentRecordService(db);
            await commitments.linkIssue(record.id, issue.id, issue.assigneeAgentId ?? null);
            await commitments.transitionCompletion(record.id, "work_created", {
              refType: "issue",
              refId: issue.id,
              tier: "verified_result",
              label: issue.identifier ?? "issue created",
            });
          }),
      );
      const acceptWakeup = issue.assigneeAgentId ? await resolveEnqueueWakeup() : null;
      if (acceptWakeup && issue.assigneeAgentId) {
        await queueIssueAssignmentWakeup({
          heartbeat: { wakeup: acceptWakeup },
          issue: { id: issue.id, assigneeAgentId: issue.assigneeAgentId, status: issue.status },
          reason: "issue_assigned",
          mutation: "recommendation_accept",
          contextSource: "conference_room.recommendation.accept",
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
        });
      }

      publishRoomLiveEvent({
        roomId: room.id,
        companyId: room.companyId,
        type: "message.created",
        payload: { message: updatedMessage },
      });

      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_recommendation.accepted",
        entityType: "room_message",
        entityId: message.id,
        details: { issueId: issue.id, assigneeAgentId },
      });

      if (
        recommendation.kind === "knowledge_update" &&
        recommendation.entryType === "decision_log" &&
        projectId
      ) {
        const decisionSummary = buildKnowledgeDecisionSummary({
          title,
          description,
          sourceExcerpt: recommendation.sourceExcerpt,
        });
        if (decisionSummary) {
          try {
            await appendProjectMajorDecision(db, {
              companyId: room.companyId,
              projectId,
              summary: decisionSummary,
              sourceMessageId: message.id,
            });
          } catch (error) {
            console.warn(
              "[conference-rooms] failed to append project major decision",
              message.id,
              error,
            );
          }
        }
      }

      // Repo-scope honesty: a task filed into a multi-repo project will BLOCK
      // at dispatch until a repository is chosen. Say so on the receipt
      // instead of letting the founder discover it as a silent stall.
      let repoScopeNote: string | null = null;
      if (issue.projectId) {
        try {
          const workspaceRows = await db
            .select({
              id: projectWorkspaces.id,
              name: projectWorkspaces.name,
              repoUrl: projectWorkspaces.repoUrl,
              repoRef: projectWorkspaces.repoRef,
              isPrimary: projectWorkspaces.isPrimary,
            })
            .from(projectWorkspaces)
            .where(eq(projectWorkspaces.projectId, issue.projectId));
          const scope = resolveRepoScope({ workspaces: workspaceRows, explicitWorkspaceIds: null });
          if (scope.kind === "blocked" && scope.reason === "repository_scope_required") {
            repoScopeNote = `Heads up: this project has ${scope.connectedRepoCount} connected repositories (${scope.connectedRepoNames.join(", ")}) — the task needs a repository choice before an agent can run it.`;
            logger.warn(
              {
                companyId: room.companyId,
                issueId: issue.id,
                projectId: issue.projectId,
                connectedRepoCount: scope.connectedRepoCount,
              },
              "recommendation accept: task filed into a multi-repo project without a repository scope; dispatch will block until one is chosen",
            );
          }
        } catch (error) {
          logger.warn(
            { err: error, issueId: issue.id },
            "recommendation accept: repo-scope check failed",
          );
        }
      }

      // Shipping contract Gate D: Accept must leave a receipt the founder (and
      // the next facilitator turn) can use — never "I created it" with no body.
      let receiptMessage: typeof updatedMessage | null = null;
      try {
        const facilitator = await ensureFacilitatorAgent(room.companyId);
        const receipt: WorkReceipt = {
          title,
          description,
          issueId: issue.id,
          issueIdentifier: issue.identifier ?? updatedRecommendation.issueIdentifier ?? null,
          kind: updatedRecommendation.kind ?? null,
        };
        receiptMessage = await persistAgentRoomMessage(
          room,
          facilitator.id,
          {
            body: repoScopeNote
              ? `${formatWorkReceiptRoomBody(receipt)}\n\n${repoScopeNote}`
              : formatWorkReceiptRoomBody(receipt),
            inReplyToRoomMessageId: message.id,
            extraMetadata: {
              workReceipt: receipt,
              workReceiptSource: "recommendation_accept",
            },
          },
          {
            actorType: "system",
            actorId: "system",
            userId: null,
            agentId: null,
            membershipRole: null,
            isLocalImplicit: false,
          },
        );
      } catch (error) {
        console.warn(
          "[conference-rooms] failed to post work receipt after recommendation accept",
          message.id,
          error,
        );
      }

      return {
        message: updatedMessage,
        issue,
        recommendation: updatedRecommendation,
        receiptMessage,
        alreadyDecided: false as const,
        status: "ok" as const,
        issueId: issue.id,
        projectId: projectId ?? null,
        agentIds: null,
      };
    },

    dismissRoomRecommendation: async (roomId: string, messageId: string, actor: ActorContext) => {
      if (!actor.userId && !actor.isLocalImplicit) {
        throw forbidden("Board user required");
      }
      const room = await assertRoomAccess(roomId, actor);
      const message = await db
        .select()
        .from(roomMessages)
        .where(and(eq(roomMessages.id, messageId), eq(roomMessages.roomId, roomId)))
        .then((rows) => rows[0] ?? null);
      if (!message) throw notFound("Room message not found");

      const recommendation = readRoomRecommendation(
        message.metadata as Record<string, unknown> | null,
      );
      if (!recommendation) {
        throw unprocessable("Message has no pending recommendation");
      }
      if (recommendation.status !== "pending") {
        const status =
          recommendation.status === "accepted"
            ? ("already_accepted" as const)
            : recommendation.status === "dismissed"
              ? ("already_dismissed" as const)
              : ("not_pending" as const);
        return {
          message,
          recommendation,
          alreadyDecided: true as const,
          status,
          issueId: recommendation.issueId ?? null,
        };
      }

      await roomRecommendationReminderService(db).cancelForMessage(messageId);

      const updatedRecommendation: RoomRecommendationRecord = {
        ...recommendation,
        status: "dismissed",
        decidedAt: new Date().toISOString(),
      };

      const [updatedMessage] = await db
        .update(roomMessages)
        .set({
          metadata: {
            ...(message.metadata as Record<string, unknown> | null),
            recommendation: updatedRecommendation,
          },
        })
        .where(eq(roomMessages.id, message.id))
        .returning();

      publishRoomLiveEvent({
        roomId: room.id,
        companyId: room.companyId,
        type: "message.created",
        payload: { message: updatedMessage },
      });

      await logActivity(db, {
        companyId: room.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_recommendation.dismissed",
        entityType: "room_message",
        entityId: message.id,
        details: {},
      });

      return {
        message: updatedMessage,
        recommendation: updatedRecommendation,
        alreadyDecided: false as const,
        status: "ok" as const,
        issueId: updatedRecommendation.issueId ?? null,
      };
    },

    buildCompletedIssueContextMarkdown,

    notifyRecommendationIssueCompleted,

    dismissCompletionSummaryPrompt: async (
      roomId: string,
      messageId: string,
      actor: ActorContext,
    ) => {
      const updatedMessage = await updateCompletionSummaryPromptOnMessage(
        roomId,
        messageId,
        "dismissed",
        actor,
      );
      await logActivity(db, {
        companyId: updatedMessage.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_completion_summary.dismissed",
        entityType: "room_message",
        entityId: messageId,
        details: { roomId },
      });
      return { message: updatedMessage };
    },

    acceptCompletionSummaryPrompt: async (
      roomId: string,
      messageId: string,
      actor: ActorContext,
    ) => {
      const updatedMessage = await updateCompletionSummaryPromptOnMessage(
        roomId,
        messageId,
        "accepted",
        actor,
      );
      await logActivity(db, {
        companyId: updatedMessage.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room_completion_summary.accepted",
        entityType: "room_message",
        entityId: messageId,
        details: { roomId },
      });
      return { message: updatedMessage };
    },

    listRoomProposals: async (roomId: string, actor: ActorContext) => {
      await assertRoomAccess(roomId, actor);
      const rows = await db
        .select({
          proposal: proposals,
          decisionId: decisions.id,
        })
        .from(proposals)
        .leftJoin(decisions, eq(decisions.proposalId, proposals.id))
        .where(eq(proposals.roomId, roomId))
        .orderBy(desc(proposals.createdAt));
      return rows.map((row) => ({
        ...row.proposal,
        decisionId: row.decisionId ?? null,
      }));
    },

    ensureDefaultRoomMembershipForUser: async (
      companyId: string,
      userId: string,
      invitedByUserId: string | null,
      options?: { expiresAt?: Date | null; membershipRole?: string | null },
    ) => {
      const actor: ActorContext = {
        actorType: "user",
        actorId: invitedByUserId ?? userId,
        userId: invitedByUserId,
        membershipRole: options?.membershipRole ?? null,
        isLocalImplicit: false,
      };

      const existing = await db
        .select()
        .from(rooms)
        .where(
          and(
            eq(rooms.companyId, companyId),
            eq(rooms.status, "active"),
            isNull(rooms.projectId),
          ),
        )
        .orderBy(asc(rooms.createdAt));

      const room =
        existing[0] ??
        (await thisCreateDefaultRoom(companyId, {
          ...actor,
          userId: invitedByUserId ?? userId,
        }));

      await ensureCeoParticipant(room, actor);
      await ensureMember(
        room,
        userId,
        resolveConferenceRoomMemberRole(options?.membershipRole),
        actor,
        options,
      );
      return room;
    },

    /**
     * Ensure the company-default room (title Proxy) exists with a Proxy facilitator seated.
     * Does not require a human member — used by day-0 bootstrap / backfill.
     */
    ensureDefaultRoomAndFacilitator: async (
      companyId: string,
      actor: ActorContext = SYSTEM_ROOM_ACTOR,
    ) => {
      const existing = await db
        .select()
        .from(rooms)
        .where(
          and(
            eq(rooms.companyId, companyId),
            eq(rooms.status, "active"),
            isNull(rooms.projectId),
          ),
        )
        .orderBy(asc(rooms.createdAt));

      const room =
        existing[0] ?? (await thisCreateDefaultRoom(companyId, actor));
      await ensureCeoParticipant(room, actor);
      return await getRoomOrThrow(room.id);
    },

    /**
     * Create an additional private Proxy conversation (topic split).
     * Ensures the day-0 default "Proxy" room exists first. Not for project rooms.
     */
    createConferenceRoom: async (
      companyId: string,
      input: { title?: string },
      actor: ActorContext,
    ) => {
      let existing = await db
        .select()
        .from(rooms)
        .where(
          and(
            eq(rooms.companyId, companyId),
            eq(rooms.status, "active"),
            isNull(rooms.projectId),
          ),
        )
        .orderBy(asc(rooms.createdAt));

      if (existing.length === 0) {
        existing = [await thisCreateDefaultRoom(companyId, actor)];
      }

      if (existing.length >= MAX_PRIVATE_CONFERENCE_ROOMS) {
        throw unprocessable(
          `At most ${MAX_PRIVATE_CONFERENCE_ROOMS} private chats for now`,
        );
      }

      const rawTitle = input.title?.trim() ?? "";
      const title =
        rawTitle.length > 0 && rawTitle.toLowerCase() !== "proxy"
          ? rawTitle
          : "Chat";

      const [room] = await db
        .insert(rooms)
        .values({
          companyId,
          title,
          kind: "conference",
          status: "active",
          createdByUserId: actor.userId,
        })
        .returning();

      if (actor.userId) {
        await ensureMember(room, actor.userId, "host", actor);
      }
      await ensureCeoParticipant(room, actor);

      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "room.created",
        entityType: "room",
        entityId: room.id,
        details: { title: room.title, default: false },
      });

      return await getRoomOrThrow(room.id);
    },

    ensureProjectRoom,
  };

  async function thisCreateDefaultRoom(companyId: string, actor: ActorContext) {
    const [room] = await db
      .insert(rooms)
      .values({
        companyId,
        title: DEFAULT_ROOM_TITLE,
        kind: "conference",
        status: "active",
        createdByUserId: actor.userId,
      })
      .returning();

    if (actor.userId) {
      await ensureMember(room, actor.userId, "host", actor);
    }

    await ensureCeoParticipant(room, actor);

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "room.created",
      entityType: "room",
      entityId: room.id,
      details: { title: room.title, default: true },
    });
    return room;
  }

  async function rejectProposal(proposalId: string, actor: ActorContext, note: string | null) {
    if (!isOwnerOrAdmin(actor)) {
      throw forbidden("Only Owner/Admin can reject proposals");
    }
    const proposal = await getProposalOrThrow(proposalId);
    if (proposal.roomId) await assertRoomAccess(proposal.roomId, actor);
    if (!["open", "in_approval"].includes(proposal.status)) {
      throw unprocessable("Proposal is not open for rejection");
    }

    const existingDecision = await db
      .select()
      .from(decisions)
      .where(eq(decisions.proposalId, proposalId))
      .then((rows) => rows[0] ?? null);
    if (existingDecision) {
      throw conflict("Decision already recorded for this proposal");
    }

    const [approval] = await db
      .insert(proposalApprovals)
      .values({
        proposalId,
        companyId: proposal.companyId,
        principalType: "user",
        principalId: actor.userId ?? actor.actorId,
        value: "rejected",
        note,
      })
      .returning();

    const [updated] = await db
      .update(proposals)
      .set({ status: "rejected", updatedAt: new Date() })
      .where(eq(proposals.id, proposalId))
      .returning();

    await appendTimeline({
      companyId: proposal.companyId,
      proposalId,
      eventType: "rejected",
      actor,
      payload: { approvalId: approval.id, note },
    });

    if (updated.roomId) {
      publishRoomLiveEvent({
        roomId: updated.roomId,
        companyId: updated.companyId,
        type: "proposal.updated",
        payload: { proposal: updated },
      });
    }

    await logActivity(db, {
      companyId: proposal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "proposal.rejected",
      entityType: "proposal",
      entityId: proposalId,
    });

    return { approval, proposal: updated };
  }

  async function recordDecisionInternal(
    proposalId: string,
    data: RecordDecision,
    actor: ActorContext,
  ) {
    const proposal = await getProposalOrThrow(proposalId);
    const existing = await db
      .select()
      .from(decisions)
      .where(eq(decisions.proposalId, proposalId))
      .then((rows) => rows[0] ?? null);
    if (existing) {
      throw conflict("Decision is immutable and already recorded", { decisionId: existing.id });
    }

    if (!["open", "in_approval", "approved"].includes(proposal.status)) {
      throw unprocessable("Proposal cannot be decided in its current status");
    }

    const [decision] = await db
      .insert(decisions)
      .values({
        companyId: proposal.companyId,
        proposalId,
        roomId: proposal.roomId,
        summary: data.summary?.trim() || proposal.title,
        outcome: "approved",
      })
      .returning();

    const [updatedProposal] = await db
      .update(proposals)
      .set({ status: "approved", updatedAt: new Date() })
      .where(eq(proposals.id, proposalId))
      .returning();

    await appendTimeline({
      companyId: proposal.companyId,
      proposalId,
      decisionId: decision.id,
      eventType: "decision_recorded",
      actor,
      payload: { outcome: decision.outcome, summary: decision.summary },
    });

    if (decision.roomId) {
      publishRoomLiveEvent({
        roomId: decision.roomId,
        companyId: decision.companyId,
        type: "decision.recorded",
        payload: { decision, proposal: updatedProposal },
      });
    }

    await logActivity(db, {
      companyId: proposal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "decision.recorded",
      entityType: "decision",
      entityId: decision.id,
      details: { proposalId },
    });

    return decision;
  }
}

export type ProjectRoomBackfillStats = {
  projectsScanned: number;
  roomsCreated: number;
};

/** Ensure a grant-linked project room exists for every active project_company_grants row. */
export async function backfillProjectRoomsFromGrants(
  db: Db,
  opts: { isCrossCompanyProjectRoomsEnabled?: () => Promise<boolean> } = {},
): Promise<ProjectRoomBackfillStats> {
  const isEnabled =
    opts.isCrossCompanyProjectRoomsEnabled
    ?? (async () => {
      const experimental = await instanceSettingsService(db).getExperimental();
      return experimental.enableCrossCompanyProjectRooms === true;
    });
  if (!(await isEnabled())) {
    return { projectsScanned: 0, roomsCreated: 0 };
  }
  const svc = conferenceRoomService(db, { isCrossCompanyProjectRoomsEnabled: isEnabled });
  const activeRows = await db
    .select({ projectId: projectCompanyGrants.projectId })
    .from(projectCompanyGrants)
    .where(eq(projectCompanyGrants.status, "active"));
  const activeProjectIds = [...new Set(activeRows.map((row) => row.projectId))];

  let roomsCreated = 0;
  for (const projectId of activeProjectIds) {
    const existing = await db
      .select({ id: rooms.id })
      .from(rooms)
      .where(and(eq(rooms.projectId, projectId), eq(rooms.status, "active")))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) continue;
    await svc.ensureProjectRoom(projectId, SYSTEM_ROOM_ACTOR);
    roomsCreated += 1;
  }

  return { projectsScanned: activeProjectIds.length, roomsCreated };
}
