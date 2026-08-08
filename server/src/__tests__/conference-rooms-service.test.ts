import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockPublishRoomLiveEvent = vi.hoisted(() => vi.fn());
const mockIssueCreate = vi.hoisted(() => vi.fn());
const mockEnqueueWakeup = vi.hoisted(() => vi.fn());

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../services/room-live-events.js", () => ({
  publishRoomLiveEvent: mockPublishRoomLiveEvent,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ enableCrossCompanyProjectRooms: false }),
  }),
}));

vi.mock("../services/issues.js", () => ({
  issueService: () => ({
    create: mockIssueCreate,
  }),
}));

// Cross-company rooms are gated by instance experimental settings (default off).
// Mock so listRooms does not pull a real instanceSettings row through the memory db.
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ enableCrossCompanyProjectRooms: false }),
  }),
}));

type Row = Record<string, unknown>;

function createMemoryDb() {
  const tables = {
    rooms: [] as Row[],
    roomMembers: [] as Row[],
    roomParticipants: [] as Row[],
    roomMessages: [] as Row[],
    proposals: [] as Row[],
    proposalApprovals: [] as Row[],
    decisions: [] as Row[],
    decisionTimelineEvents: [] as Row[],
    decisionAssignments: [] as Row[],
    companyMemberships: [] as Row[],
    agents: [] as Row[],
    issues: [] as Row[],
    projects: [] as Row[],
    projectCompanyGrants: [] as Row[],
    assets: [] as Row[],
  };

  function matches(row: Row, where: Row): boolean {
    if (where.__or) {
      return (where.__or as Row[]).some((clause) => matches(row, clause));
    }
    if (where.__gt) {
      const { field, value } = where.__gt as { field: string; value: unknown };
      const rowValue = row[field];
      if (rowValue == null) return false;
      return new Date(rowValue as string | Date).getTime() > new Date(value as Date).getTime();
    }
    return Object.entries(where).every(([key, value]) => {
      if (key === "__or" || key === "__gt" || key === "__in" || key === "__ilike" || key === "__null") return true;
      if (value === null) return row[key] == null;
      return row[key] === value;
    });
  }

  const db = {
    _tables: tables,
    select: () => {
      let source: Row[] = [];
      let whereClause: Row | null = null;
      let orderDesc = false;
      let limitCount: number | null = null;
      let joinDecision = false;

      const builder: any = {
        from: (table: { __name: string }) => {
          source = tables[table.__name as keyof typeof tables] ?? [];
          return builder;
        },
        leftJoin: () => {
          joinDecision = true;
          return builder;
        },
        where: (clause: Row) => {
          whereClause = clause;
          return builder;
        },
        orderBy: (...args: unknown[]) => {
          orderDesc = Boolean(args[0] && (args[0] as { desc?: boolean }).desc);
          return builder;
        },
        limit: (n: number) => {
          limitCount = n;
          return builder;
        },
        then: (resolve: (rows: Row[]) => unknown) => {
          let rows = [...source];
          if (whereClause) {
            rows = rows.filter((row) => matches(row, whereClause!));
          }
          if (joinDecision) {
            rows = rows.map((proposal) => ({
              proposal,
              decisionId:
                tables.decisions.find((decision) => decision.proposalId === proposal.id)?.id ?? null,
            }));
          }
          if (orderDesc) rows.reverse();
          if (limitCount != null) rows = rows.slice(0, limitCount);
          return Promise.resolve(resolve(rows));
        },
      };
      return builder;
    },
    insert: (table: { __name: string }) => ({
      values: (values: Row) => ({
        returning: async () => {
          const row = {
            id: values.id ?? `${table.__name}-${tables[table.__name as keyof typeof tables].length + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...values,
          };
          tables[table.__name as keyof typeof tables].push(row);
          return [row];
        },
      }),
    }),
    update: (table: { __name: string }) => ({
      set: (values: Row) => ({
        where: (clause: Row) => ({
          returning: async () => {
            const rows = tables[table.__name as keyof typeof tables];
            const idx = rows.findIndex((row) => matches(row, clause));
            if (idx < 0) return [];
            rows[idx] = { ...rows[idx], ...values };
            return [rows[idx]];
          },
        }),
      }),
    }),
  };

  return db;
}

function col(field: string) {
  return { field };
}

function table(name: string, fields: string[]) {
  const obj: Record<string, unknown> = { __name: name };
  for (const field of fields) obj[field] = col(field);
  return obj;
}

vi.mock("@paperclipai/db", () => ({
  rooms: table("rooms", [
    "id",
    "companyId",
    "projectId",
    "title",
    "kind",
    "status",
    "standingIssueId",
    "createdByUserId",
    "createdAt",
    "updatedAt",
  ]),
  projects: table("projects", ["id", "companyId", "name", "description", "status", "createdAt", "updatedAt"]),
  projectCompanyGrants: table("projectCompanyGrants", [
    "id",
    "projectId",
    "grantedToCompanyId",
    "userId",
    "status",
    "createdAt",
    "updatedAt",
  ]),
  assets: table("assets", ["id", "companyId"]),
  roomMembers: table("roomMembers", [
    "id",
    "roomId",
    "companyId",
    "userId",
    "role",
    "joinedAt",
    "expiresAt",
    "leftAt",
  ]),
  roomParticipants: table("roomParticipants", [
    "id",
    "roomId",
    "companyId",
    "participantType",
    "userId",
    "agentId",
    "role",
    "joinedAt",
    "leftAt",
  ]),
  roomMessages: table("roomMessages", [
    "id",
    "roomId",
    "companyId",
    "authorType",
    "authorUserId",
    "authorAgentId",
    "body",
    "metadata",
    "createdAt",
  ]),
  issues: table("issues", ["id", "companyId"]),
  proposals: table("proposals", [
    "id",
    "companyId",
    "roomId",
    "source",
    "title",
    "body",
    "status",
    "createdByUserId",
    "createdAt",
    "updatedAt",
  ]),
  proposalApprovals: table("proposalApprovals", [
    "id",
    "proposalId",
    "companyId",
    "principalType",
    "principalId",
    "value",
    "note",
  ]),
  decisions: table("decisions", [
    "id",
    "companyId",
    "proposalId",
    "roomId",
    "summary",
    "outcome",
    "createdAt",
  ]),
  decisionTimelineEvents: table("decisionTimelineEvents", [
    "id",
    "companyId",
    "decisionId",
    "proposalId",
    "eventType",
    "actorType",
    "actorId",
    "payload",
    "createdAt",
  ]),
  decisionAssignments: table("decisionAssignments", [
    "id",
    "decisionId",
    "companyId",
    "issueId",
    "assigneeAgentId",
    "assignedByUserId",
  ]),
  companyMemberships: table("companyMemberships", [
    "id",
    "companyId",
    "principalType",
    "principalId",
    "status",
    "membershipRole",
  ]),
  agents: table("agents", ["id", "companyId", "role", "name", "createdAt"]),
  instanceSettings: table("instanceSettings", [
    "id",
    "singletonKey",
    "defaultEnvironmentId",
    "general",
    "experimental",
    "createdAt",
    "updatedAt",
  ]),
}));

vi.mock("drizzle-orm", () => ({
  and: (...args: Row[]) => Object.assign({}, ...args),
  or: (...args: Row[]) => ({ __or: args }),
  gt: (column: { field: string }, value: unknown) => ({ __gt: { field: column.field, value } }),
  eq: (column: { field: string }, value: unknown) => ({ [column.field]: value }),
  isNull: (column?: { field?: string } | null) => ({ [column?.field ?? "__null"]: null }),
  inArray: (column: { field: string }, values: unknown[]) => ({ __in: { field: column.field, values } }),
  ilike: (column: { field: string }, value: unknown) => ({ __ilike: { field: column.field, value } }),
  asc: (column: { field: string }) => ({ field: column.field, desc: false }),
  desc: (column: { field: string }) => ({ field: column.field, desc: true }),
}));

describe("conferenceRoomService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnqueueWakeup.mockResolvedValue(null);
    mockIssueCreate.mockResolvedValue({
      id: "issue-1",
      identifier: "PHA-900",
      title: "Ship v2",
    });
  });

  it("seeds CEO participant when creating the default room", async () => {
    const db = createMemoryDb();
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    const rooms = await service.listRooms("company-1", {
      actorType: "user",
      actorId: "owner-1",
      userId: "owner-1",
      membershipRole: "owner",
      isLocalImplicit: true,
    });

    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.title).toBe("Proxy");
    expect(db._tables.roomParticipants).toHaveLength(1);
    expect(db._tables.roomParticipants[0]).toMatchObject({
      roomId: rooms[0]!.id,
      participantType: "agent",
      agentId: "ceo-1",
      role: "facilitator",
    });
  });

  it("createConferenceRoom adds a titled private thread after the default Proxy room", async () => {
    const db = createMemoryDb();
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);
    const actor = {
      actorType: "user" as const,
      actorId: "owner-1",
      userId: "owner-1",
      membershipRole: "owner" as const,
      isLocalImplicit: true,
    };

    await service.listRooms("company-1", actor);
    const created = await service.createConferenceRoom(
      "company-1",
      { title: "Launch plan" },
      actor,
    );

    expect(created.title).toBe("Launch plan");
    expect(created.projectId ?? null).toBeNull();
    const listed = await service.listRooms("company-1", actor);
    expect(listed.some((r) => r.id === created.id)).toBe(true);
    expect(listed.filter((r) => r.projectId == null).length).toBeGreaterThanOrEqual(2);
  });

  it("auto-creates Proxy facilitator when company has no CEO agent", async () => {
    const db = createMemoryDb();

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    const rooms = await service.listRooms("company-1", {
      actorType: "user",
      actorId: "owner-1",
      userId: "owner-1",
      membershipRole: "owner",
      isLocalImplicit: true,
    });

    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.title).toBe("Proxy");
    expect(db._tables.agents).toHaveLength(1);
    expect(db._tables.agents[0]).toMatchObject({
      companyId: "company-1",
      role: "ceo",
      name: "Proxy",
      title: "Facilitator",
    });
    expect(db._tables.roomParticipants).toHaveLength(1);
    expect(db._tables.roomParticipants[0]).toMatchObject({
      roomId: rooms[0]!.id,
      agentId: db._tables.agents[0]!.id,
      role: "facilitator",
    });
  });

  it("lazy-joins an operator when opening a room without prior room membership", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });
    db._tables.companyMemberships.push({
      id: "cm-1",
      companyId: "company-1",
      principalType: "user",
      principalId: "operator-1",
      status: "active",
      membershipRole: "operator",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    await service.getRoom("room-1", {
      actorType: "user",
      actorId: "operator-1",
      userId: "operator-1",
      membershipRole: null,
      isLocalImplicit: false,
    });

    expect(db._tables.roomMembers).toHaveLength(1);
    expect(db._tables.roomMembers[0]).toMatchObject({
      roomId: "room-1",
      userId: "operator-1",
      role: "member",
    });
  });

  it("does not wake CEO when a human posts a room message (fast stream lane)", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.roomMembers.push({
      id: "rm-1",
      roomId: "room-1",
      companyId: "company-1",
      userId: "owner-1",
      role: "host",
      leftAt: null,
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any, { enqueueWakeup: mockEnqueueWakeup });

    const message = await service.postMessage(
      "room-1",
      { body: "Status update?" },
      {
        actorType: "user",
        actorId: "owner-1",
        userId: "owner-1",
        membershipRole: "owner",
        isLocalImplicit: false,
      },
    );

    expect(message.authorType).toBe("user");
    expect(mockEnqueueWakeup).not.toHaveBeenCalled();
  });

  it("persists agent replies with authorType agent and broadcasts SSE", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: "standing-issue-1",
      createdByUserId: "owner-1",
    });
    db._tables.roomParticipants.push({
      id: "rp-1",
      roomId: "room-1",
      companyId: "company-1",
      participantType: "agent",
      agentId: "ceo-1",
      role: "facilitator",
      leftAt: null,
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    const message = await service.postAgentMessage(
      "room-1",
      { body: "Here is the latest status." },
      {
        actorType: "agent",
        actorId: "ceo-1",
        userId: null,
        agentId: "ceo-1",
        membershipRole: null,
        isLocalImplicit: false,
      },
    );

    expect(message).toMatchObject({
      authorType: "agent",
      authorAgentId: "ceo-1",
      body: "Here is the latest status.",
    });
    expect(mockPublishRoomLiveEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: "room-1",
        type: "message.created",
      }),
    );
  });

  it("dedupes agent replies for the same trigger message", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: "standing-issue-1",
      createdByUserId: "owner-1",
    });
    db._tables.roomParticipants.push({
      id: "rp-1",
      roomId: "room-1",
      companyId: "company-1",
      participantType: "agent",
      agentId: "ceo-1",
      role: "facilitator",
      leftAt: null,
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });
    db._tables.roomMessages.push({
      id: "human-msg-1",
      roomId: "room-1",
      companyId: "company-1",
      authorType: "user",
      authorUserId: "owner-1",
      body: "Status update?",
      createdAt: new Date(),
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any, { enqueueWakeup: mockEnqueueWakeup });

    const actor = {
      actorType: "agent" as const,
      actorId: "ceo-1",
      userId: null,
      agentId: "ceo-1",
      membershipRole: null,
      isLocalImplicit: false,
    };

    const first = await service.postAgentMessage(
      "room-1",
      { body: "Reply one", inReplyToRoomMessageId: "human-msg-1" },
      actor,
    );
    const second = await service.postAgentMessage(
      "room-1",
      { body: "Reply two", inReplyToRoomMessageId: "human-msg-1" },
      actor,
    );

    expect(second.id).toBe(first.id);
    expect(db._tables.roomMessages.filter((row) => row.authorType === "agent")).toHaveLength(1);
  });

  it("the auto-accept failure note survives the same-trigger dedup by replying to the assistant message", async () => {
    // Independent review 2026-08-08: a note replying to the TRIGGER message is
    // swallowed by the dedup above — the exact silent failure it exists to
    // eliminate. The route replies to the assistant message instead; this pins
    // that a second facilitator message keyed that way really inserts.
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: "standing-issue-1",
      createdByUserId: "owner-1",
    });
    db._tables.roomParticipants.push({
      id: "rp-1",
      roomId: "room-1",
      companyId: "company-1",
      participantType: "agent",
      agentId: "ceo-1",
      role: "facilitator",
      leftAt: null,
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });
    db._tables.roomMessages.push({
      id: "human-msg-1",
      roomId: "room-1",
      companyId: "company-1",
      authorType: "user",
      authorUserId: "owner-1",
      body: "Yes, do it.",
      createdAt: new Date(),
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any, { enqueueWakeup: mockEnqueueWakeup });
    const actor = {
      actorType: "user" as const,
      actorId: "owner-1",
      userId: "owner-1",
      agentId: null,
      membershipRole: "owner",
      isLocalImplicit: false,
    };

    const assistant = await service.postFacilitatorReply(
      "room-1",
      { body: "Filed it.", inReplyToRoomMessageId: "human-msg-1" },
      actor,
    );
    const note = await service.postFacilitatorReply(
      "room-1",
      {
        body: "That filing didn't go through on my side — the card above is still waiting for your Accept.",
        inReplyToRoomMessageId: assistant.id,
        extraMetadata: { verbalAcceptFailed: true },
      },
      actor,
    );

    expect(note.id).not.toBe(assistant.id);
    const agentRows = db._tables.roomMessages.filter((row) => row.authorType === "agent");
    expect(agentRows).toHaveLength(2);
    expect(agentRows.some((row) => String(row.body).includes("didn't go through"))).toBe(true);
  });

  it("forbids operator from assigning to CEO", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.roomMembers.push({
      id: "rm-1",
      roomId: "room-1",
      companyId: "company-1",
      userId: "operator-1",
      role: "member",
      leftAt: null,
    });
    db._tables.decisions.push({
      id: "decision-1",
      companyId: "company-1",
      proposalId: "proposal-1",
      roomId: "room-1",
      summary: "Ship v2",
      outcome: "approved",
    });
    db._tables.proposals.push({
      id: "proposal-1",
      companyId: "company-1",
      roomId: "room-1",
      title: "Ship v2",
      body: "Do it",
      status: "approved",
      source: "conference_room",
      createdByUserId: "operator-1",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    await expect(
      service.assignToCeo(
        "decision-1",
        {},
        {
          actorType: "user",
          actorId: "operator-1",
          userId: "operator-1",
          membershipRole: "operator",
          isLocalImplicit: false,
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(mockIssueCreate).not.toHaveBeenCalled();
  });

  it("records an immutable decision and rejects a second decide", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.roomMembers.push({
      id: "rm-1",
      roomId: "room-1",
      companyId: "company-1",
      userId: "owner-1",
      role: "host",
      leftAt: null,
    });
    db._tables.proposals.push({
      id: "proposal-1",
      companyId: "company-1",
      roomId: "room-1",
      title: "Ship v2",
      body: "Do it",
      status: "open",
      source: "conference_room",
      createdByUserId: "owner-1",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);
    const owner = {
      actorType: "user" as const,
      actorId: "owner-1",
      userId: "owner-1",
      membershipRole: "owner",
      isLocalImplicit: false,
    };

    const decision = await service.recordDecision("proposal-1", { summary: "Approved ship" }, owner);
    expect(decision.summary).toBe("Approved ship");
    expect(db._tables.decisions).toHaveLength(1);

    await expect(
      service.recordDecision("proposal-1", { summary: "Try again" }, owner),
    ).rejects.toMatchObject({ status: 409 });
    expect(db._tables.decisions).toHaveLength(1);
  });

  it("owner assign-to-CEO creates a normal issue linked to the decision", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.roomMembers.push({
      id: "rm-1",
      roomId: "room-1",
      companyId: "company-1",
      userId: "owner-1",
      role: "host",
      leftAt: null,
    });
    db._tables.proposals.push({
      id: "proposal-1",
      companyId: "company-1",
      roomId: "room-1",
      title: "Ship v2",
      body: "Do it",
      status: "approved",
      source: "conference_room",
      createdByUserId: "owner-1",
    });
    db._tables.decisions.push({
      id: "decision-1",
      companyId: "company-1",
      proposalId: "proposal-1",
      roomId: "room-1",
      summary: "Ship v2",
      outcome: "approved",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "CEO",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    const result = await service.assignToCeo(
      "decision-1",
      {},
      {
        actorType: "user",
        actorId: "owner-1",
        userId: "owner-1",
        membershipRole: "owner",
        isLocalImplicit: false,
      },
    );

    expect(mockIssueCreate).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Ship v2",
        assigneeAgentId: "ceo-1",
        originKind: "conference_room_decision",
        originId: "decision-1",
        status: "todo",
      }),
    );
    expect(result.assignment.issueId).toBe("issue-1");
    expect(result.assignment.assigneeAgentId).toBe("ceo-1");
    expect(db._tables.decisionAssignments).toHaveLength(1);
  });

  it("rejects room invite for non-company members", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "room-1",
      companyId: "company-1",
      title: "Conference Room",
      kind: "conference",
      status: "active",
      standingIssueId: null,
      createdByUserId: "owner-1",
    });
    db._tables.roomMembers.push({
      id: "rm-1",
      roomId: "room-1",
      companyId: "company-1",
      userId: "owner-1",
      role: "host",
      leftAt: null,
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const service = conferenceRoomService(db as any);

    await expect(
      service.inviteMember(
        "room-1",
        { userId: "stranger-1", role: "member" },
        {
          actorType: "user",
          actorId: "owner-1",
          userId: "owner-1",
          membershipRole: "owner",
          isLocalImplicit: false,
        },
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
});

/**
 * The room path is where this feature is actually wired into production, and
 * nothing else exercises that wiring: deleting the reconcile call from
 * ensureFacilitatorInstructionBundle used to pass the entire suite. These run
 * the REAL instructions service against a real temporary instance root, so what
 * is proved is the bytes on disk after an ordinary listRooms, not that a mock
 * was called.
 */
describe("conferenceRoomService facilitator instruction bundle", () => {
  const ORIGINAL_HOME = process.env.PAPERCLIP_HOME;
  const ORIGINAL_INSTANCE_ID = process.env.PAPERCLIP_INSTANCE_ID;
  const ORIGINAL_RECONCILE_MODE = process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
  const cleanup = new Set<string>();

  const ACTOR = {
    actorType: "user" as const,
    actorId: "owner-1",
    userId: "owner-1",
    membershipRole: "owner" as const,
    isLocalImplicit: true,
  };

  function restoreEnv(name: string, original: string | undefined) {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-facilitator-bundle-"));
    cleanup.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";
    delete process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
  });

  afterEach(async () => {
    restoreEnv("PAPERCLIP_HOME", ORIGINAL_HOME);
    restoreEnv("PAPERCLIP_INSTANCE_ID", ORIGINAL_INSTANCE_ID);
    restoreEnv("PAPERCLIP_INSTRUCTION_RECONCILE_MODE", ORIGINAL_RECONCILE_MODE);
    await Promise.all([...cleanup].map(async (dir) => {
      await fs.rm(dir, { recursive: true, force: true });
      cleanup.delete(dir);
    }));
  });

  /** A facilitator row with a real materialized proxy bundle on disk. */
  async function seedFacilitator(db: ReturnType<typeof createMemoryDb>) {
    const { agentInstructionsService } = await import("../services/agent-instructions.js");
    const { loadDefaultAgentInstructionsBundle } = await import("../services/default-agent-instructions.js");
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const agent: Row = {
      id: "ceo-1",
      companyId: "company-1",
      role: "ceo",
      name: "Proxy",
      adapterType: "claude_local",
      adapterConfig: {},
      status: "idle",
      instructionsProvenance: null,
      createdAt: new Date(),
    };
    const materialized = await agentInstructionsService().materializeManagedBundle(agent as never, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
    });
    agent.adapterConfig = materialized.adapterConfig;
    db._tables.agents.push(agent);
    return { agent, files, root: materialized.bundle.managedRootPath };
  }

  it("upgrades a stale facilitator persona on the ordinary room path", async () => {
    process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE = "enforce";
    const db = createMemoryDb();
    const { files, root } = await seedFacilitator(db);

    // proxy-soul@v13: bytes the product genuinely shipped on origin/main before
    // the current version, so the classifier calls it pristine_stale.
    const stalePath = fileURLToPath(
      new URL("./fixtures/instruction-canonical/proxy-soul-v13.md", import.meta.url),
    );
    const stale = await fs.readFile(stalePath, "utf8");
    await fs.writeFile(path.join(root, "SOUL.md"), stale, "utf8");

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    await conferenceRoomService(db as never).listRooms("company-1", ACTOR);

    expect(await fs.readFile(path.join(root, "SOUL.md"), "utf8")).toBe(files["SOUL.md"]);
  });

  it("leaves a stale persona alone while the reconcile is off", async () => {
    // The default. Same input, opposite expectation: the flag is the whole gate.
    const db = createMemoryDb();
    const { root } = await seedFacilitator(db);
    const stalePath = fileURLToPath(
      new URL("./fixtures/instruction-canonical/proxy-soul-v13.md", import.meta.url),
    );
    const stale = await fs.readFile(stalePath, "utf8");
    await fs.writeFile(path.join(root, "SOUL.md"), stale, "utf8");

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    await conferenceRoomService(db as never).listRooms("company-1", ACTOR);

    expect(await fs.readFile(path.join(root, "SOUL.md"), "utf8")).toBe(stale);
  });

  it("never rewrites a customized persona, even in enforce", async () => {
    process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE = "enforce";
    const db = createMemoryDb();
    const { root } = await seedFacilitator(db);
    await fs.writeFile(path.join(root, "SOUL.md"), "# Tenant wrote this\n", "utf8");

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    await conferenceRoomService(db as never).listRooms("company-1", ACTOR);

    expect(await fs.readFile(path.join(root, "SOUL.md"), "utf8")).toBe("# Tenant wrote this\n");
  });

  it("seeds only the missing file and preserves customized neighbours", async () => {
    // The seed path fires on SOUL.md alone being unreadable, but it materializes
    // the WHOLE bundle. Without file-granular writes, listing rooms overwrote a
    // customized AGENTS.md, HEARTBEAT.md and TOOLS.md with canonical bytes.
    const db = createMemoryDb();
    const { files, root } = await seedFacilitator(db);
    await fs.writeFile(path.join(root, "AGENTS.md"), "# TENANT AGENTS\n", "utf8");
    await fs.writeFile(path.join(root, "HEARTBEAT.md"), "# TENANT HEARTBEAT\n", "utf8");
    await fs.rm(path.join(root, "SOUL.md"), { force: true });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    await conferenceRoomService(db as never).listRooms("company-1", ACTOR);

    expect(await fs.readFile(path.join(root, "SOUL.md"), "utf8")).toBe(files["SOUL.md"]);
    expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toBe("# TENANT AGENTS\n");
    expect(await fs.readFile(path.join(root, "HEARTBEAT.md"), "utf8")).toBe("# TENANT HEARTBEAT\n");

    // And the record must not claim a write that did not happen.
    const { instructionProvenanceForFile } = await import("../services/instruction-provenance.js");
    const stored = (db._tables.agents[0] as Row).instructionsProvenance;
    expect(instructionProvenanceForFile(stored, "SOUL.md")).toMatchObject({
      assetPath: "proxy/SOUL.md",
      origin: "seed",
    });
    expect(instructionProvenanceForFile(stored, "AGENTS.md")).toBeNull();
    expect(instructionProvenanceForFile(stored, "HEARTBEAT.md")).toBeNull();
  });
});
