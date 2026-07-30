import { beforeEach, describe, expect, it, vi } from "vitest";

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockPublishRoomLiveEvent = vi.hoisted(() => vi.fn());
const mockIssueCreate = vi.hoisted(() => vi.fn());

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

vi.mock("../services/projects.js", () => ({
  projectService: () => ({
    create: vi.fn(),
    createWorkspace: vi.fn(),
  }),
}));

type Row = Record<string, unknown>;

function createMemoryDb() {
  const tables = {
    rooms: [] as Row[],
    roomMembers: [] as Row[],
    roomParticipants: [] as Row[],
    roomMessages: [] as Row[],
    companyMemberships: [] as Row[],
    agents: [] as Row[],
    projects: [] as Row[],
    projectCompanyGrants: [] as Row[],
    issues: [] as Row[],
    proposals: [] as Row[],
    proposalApprovals: [] as Row[],
    decisions: [] as Row[],
    decisionTimelineEvents: [] as Row[],
    decisionAssignments: [] as Row[],
    assets: [] as Row[],
  };

  function matches(row: Row, where: Row): boolean {
    if (where.__or) {
      return (where.__or as Row[]).some((clause) => matches(row, clause));
    }
    if (where.__in) {
      const { field, values } = where.__in as { field: string; values: unknown[] };
      return values.includes(row[field]);
    }
    if (where.__isNull) {
      const { field, value } = where.__isNull as { field: string; value: boolean };
      return value ? row[field] == null : row[field] != null;
    }
    return Object.entries(where).every(([key, value]) => {
      if (key.startsWith("__")) return true;
      if (value === null) return row[key] == null;
      return row[key] === value;
    });
  }

  const db = {
    _tables: tables,
    select: () => {
      let source: Row[] = [];
      let whereClause: Row | null = null;
      let orderAscField: string | null = null;
      let limitCount: number | null = null;

      const builder: any = {
        from: (table: { __name: string }) => {
          source = tables[table.__name as keyof typeof tables] ?? [];
          return builder;
        },
        where: (clause: Row) => {
          whereClause = clause;
          return builder;
        },
        orderBy: (field: unknown) => {
          if (field && typeof field === "object" && "field" in (field as object)) {
            orderAscField = (field as { field: string }).field;
          }
          return builder;
        },
        limit: (n: number) => {
          limitCount = n;
          return builder;
        },
        then: (resolve: (rows: Row[]) => unknown) => {
          let rows = [...source];
          if (whereClause) rows = rows.filter((row) => matches(row, whereClause!));
          if (orderAscField) {
            rows.sort((a, b) =>
              String(a[orderAscField!] ?? "").localeCompare(String(b[orderAscField!] ?? "")),
            );
          }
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
            conversationMode: "discussion",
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
            rows[idx] = { ...rows[idx], ...values, updatedAt: new Date() };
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
    "conversationMode",
  ]),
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
  companyMemberships: table("companyMemberships", [
    "id",
    "companyId",
    "principalType",
    "principalId",
    "status",
    "membershipRole",
  ]),
  agents: table("agents", ["id", "companyId", "role", "status", "name", "createdAt"]),
  projects: table("projects", ["id", "companyId", "name", "status"]),
  projectCompanyGrants: table("projectCompanyGrants", [
    "id",
    "projectId",
    "grantedToCompanyId",
    "userId",
    "status",
    "role",
  ]),
  issues: table("issues", ["id", "companyId"]),
  proposals: table("proposals", ["id", "companyId", "roomId", "status"]),
  proposalApprovals: table("proposalApprovals", ["id", "proposalId", "companyId"]),
  decisions: table("decisions", ["id", "companyId", "proposalId", "roomId"]),
  decisionTimelineEvents: table("decisionTimelineEvents", ["id", "proposalId"]),
  decisionAssignments: table("decisionAssignments", ["id", "decisionId"]),
  assets: table("assets", ["id", "companyId", "objectKey"]),
}));

vi.mock("drizzle-orm", () => ({
  and: (...args: Row[]) => Object.assign({}, ...args),
  or: (...clauses: Row[]) => ({ __or: clauses }),
  gt: (column: { field: string }, value: unknown) => ({ __gt: { field: column.field, value } }),
  eq: (column: { field: string }, value: unknown) => ({ [column.field]: value }),
  isNull: (column: { field: string }) => ({ __isNull: { field: column.field, value: true } }),
  asc: (column: { field: string }) => column,
  desc: (column: { field: string }) => ({ ...column, desc: true }),
  ilike: () => ({}),
  inArray: (column: { field: string }, values: unknown[]) => ({ __in: { field: column.field, values } }),
}));

describe("conference room project grant bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a project_shared room and lets a grant holder post without room membership", async () => {
    const db = createMemoryDb();
    db._tables.projects.push({
      id: "project-1",
      companyId: "owner-co",
      name: "Proxy Share Dogfood",
      status: "active",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "owner-co",
      role: "ceo",
      status: "active",
      name: "Proxy",
      createdAt: new Date(),
    });
    db._tables.projectCompanyGrants.push({
      id: "grant-1",
      projectId: "project-1",
      grantedToCompanyId: "guest-co",
      userId: "guest-user",
      status: "active",
      role: "collaborator",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const svc = conferenceRoomService(db as never, { isCrossCompanyProjectRoomsEnabled: async () => true });

    const room = await svc.ensureProjectRoom("project-1", {
      actorType: "user",
      actorId: "owner-user",
      userId: "owner-user",
      membershipRole: "owner",
      isLocalImplicit: false,
    });
    if (!room) throw new Error("expected ensureProjectRoom to create a room");

    expect(room.kind).toBe("project_shared");
    expect(room.projectId).toBe("project-1");
    expect(room.companyId).toBe("owner-co");

    const message = await svc.postMessage(
      room.id,
      { body: "hello from collaborator" },
      {
        actorType: "user",
        actorId: "guest-user",
        userId: "guest-user",
        membershipRole: "owner",
        isLocalImplicit: false,
      },
    );

    expect(message.body).toBe("hello from collaborator");
    expect(db._tables.roomMembers.some((member) => member.userId === "guest-user")).toBe(false);
  });

  it("unions default company room with grant-linked project rooms in listRooms", async () => {
    const db = createMemoryDb();
    db._tables.rooms.push({
      id: "default-room",
      companyId: "guest-co",
      projectId: null,
      title: "Conference Room",
      kind: "conference",
      status: "active",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      conversationMode: "discussion",
    });
    db._tables.projects.push({
      id: "project-1",
      companyId: "owner-co",
      name: "Proxy Share Dogfood",
      status: "active",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "owner-co",
      role: "ceo",
      status: "active",
      name: "Proxy",
      createdAt: new Date(),
    });
    db._tables.projectCompanyGrants.push({
      id: "grant-1",
      projectId: "project-1",
      grantedToCompanyId: "guest-co",
      userId: "guest-user",
      status: "active",
      role: "collaborator",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const svc = conferenceRoomService(db as never, { isCrossCompanyProjectRoomsEnabled: async () => true });

    const listed = await svc.listRooms("guest-co", {
      actorType: "user",
      actorId: "guest-user",
      userId: "guest-user",
      membershipRole: "owner",
      isLocalImplicit: false,
    });

    expect(listed).toHaveLength(2);
    expect(listed[0]?.id).toBe("default-room");
    expect(listed[1]?.projectId).toBe("project-1");
    expect(listed[1]?.kind).toBe("project_shared");
  });

  it("backfillProjectRoomsFromGrants creates rooms for active grants without one", async () => {
    const db = createMemoryDb();
    db._tables.projects.push({
      id: "project-1",
      companyId: "owner-co",
      name: "Proxy Share Dogfood",
      status: "active",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "owner-co",
      role: "ceo",
      status: "active",
      name: "Proxy",
      createdAt: new Date(),
    });
    db._tables.projectCompanyGrants.push({
      id: "grant-1",
      projectId: "project-1",
      grantedToCompanyId: "guest-co",
      userId: "guest-user",
      status: "active",
      role: "collaborator",
    });

    const { backfillProjectRoomsFromGrants } = await import("../services/conference-rooms.js");
    const isCrossCompanyProjectRoomsEnabled = async () => true;
    const stats = await backfillProjectRoomsFromGrants(db as never, { isCrossCompanyProjectRoomsEnabled });

    expect(stats).toEqual({ projectsScanned: 1, roomsCreated: 1 });
    expect(db._tables.rooms.some((room) => room.projectId === "project-1")).toBe(true);

    const second = await backfillProjectRoomsFromGrants(db as never, { isCrossCompanyProjectRoomsEnabled });
    expect(second).toEqual({ projectsScanned: 1, roomsCreated: 0 });
  });

  it("ensureProjectRoom and list/backfill no-op when the experimental gate is off", async () => {
    const db = createMemoryDb();
    db._tables.projects.push({
      id: "project-1",
      companyId: "owner-co",
      name: "Proxy Share Dogfood",
      status: "active",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "owner-co",
      role: "ceo",
      status: "active",
      name: "Proxy",
      createdAt: new Date(),
    });
    db._tables.rooms.push({
      id: "private-proxy",
      companyId: "owner-co",
      projectId: null,
      title: "Proxy",
      kind: "conference",
      status: "active",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      conversationMode: "discussion",
    });
    db._tables.projectCompanyGrants.push({
      id: "grant-1",
      projectId: "project-1",
      grantedToCompanyId: "guest-co",
      userId: "guest-user",
      status: "active",
      role: "collaborator",
    });

    const { conferenceRoomService, backfillProjectRoomsFromGrants } = await import(
      "../services/conference-rooms.js"
    );
    const svc = conferenceRoomService(db as never, {
      isCrossCompanyProjectRoomsEnabled: async () => false,
    });

    const room = await svc.ensureProjectRoom("project-1", {
      actorType: "user",
      actorId: "owner-user",
      userId: "owner-user",
      membershipRole: "owner",
      isLocalImplicit: false,
    });
    expect(room).toBeNull();
    expect(db._tables.rooms.filter((row) => row.projectId === "project-1")).toHaveLength(0);
    expect(db._tables.roomMembers.some((member) => member.userId === "guest-user")).toBe(false);
    expect(db._tables.rooms.find((row) => row.id === "private-proxy")?.projectId).toBeNull();

    const listed = await svc.listRooms("guest-co", {
      actorType: "user",
      actorId: "guest-user",
      userId: "guest-user",
      membershipRole: "owner",
      isLocalImplicit: false,
    });
    expect(listed.every((row) => row.projectId == null)).toBe(true);

    const stats = await backfillProjectRoomsFromGrants(db as never, {
      isCrossCompanyProjectRoomsEnabled: async () => false,
    });
    expect(stats).toEqual({ projectsScanned: 0, roomsCreated: 0 });
  });

  it("ensureProjectRoom when enabled creates project_shared without seating guests into the private Proxy room", async () => {
    const db = createMemoryDb();
    db._tables.projects.push({
      id: "project-1",
      companyId: "owner-co",
      name: "Proxy Share Dogfood",
      status: "active",
    });
    db._tables.agents.push({
      id: "ceo-1",
      companyId: "owner-co",
      role: "ceo",
      status: "active",
      name: "Proxy",
      createdAt: new Date(),
    });
    db._tables.rooms.push({
      id: "private-proxy",
      companyId: "owner-co",
      projectId: null,
      title: "Proxy",
      kind: "conference",
      status: "active",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      conversationMode: "discussion",
    });
    db._tables.roomMembers.push({
      id: "private-member-owner",
      roomId: "private-proxy",
      userId: "owner-user",
      role: "member",
      leftAt: null,
      expiresAt: null,
      joinedAt: new Date("2026-01-01"),
    });
    db._tables.projectCompanyGrants.push({
      id: "grant-1",
      projectId: "project-1",
      grantedToCompanyId: "guest-co",
      userId: "guest-user",
      status: "active",
      role: "collaborator",
    });

    const { conferenceRoomService } = await import("../services/conference-rooms.js");
    const svc = conferenceRoomService(db as never, {
      isCrossCompanyProjectRoomsEnabled: async () => true,
    });

    const room = await svc.ensureProjectRoom("project-1", {
      actorType: "user",
      actorId: "owner-user",
      userId: "owner-user",
      membershipRole: "owner",
      isLocalImplicit: false,
    });
    if (!room) throw new Error("expected ensureProjectRoom to create a room");

    expect(room.kind).toBe("project_shared");
    expect(room.projectId).toBe("project-1");
    expect(db._tables.roomMembers.some((member) => member.roomId === "private-proxy" && member.userId === "guest-user")).toBe(
      false,
    );
    expect(db._tables.roomMembers.filter((member) => member.roomId === "private-proxy")).toHaveLength(1);
  });
});
