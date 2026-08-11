import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  principalPermissionGrants,
  projects,
  roomMembers,
  roomParticipants,
  rooms,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  backfillCompanyDay0Defaults,
  DEFAULT_FACILITATOR_AGENT_NAME,
  DEFAULT_PERSONAL_PROJECT_NAME,
  ensureCompanyDay0Defaults,
} from "../services/company-day0-defaults.js";
import { companyService } from "../services/companies.js";
import { accessService } from "../services/access.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: async () => {},
        subscribe: () => {},
        clear: () => {},
      };
    },
  } as any;
}

function issuePrefix(id: string) {
  return `D0${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping company day-0 defaults tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("company day-0 defaults", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-day0-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(roomParticipants);
    await db.delete(roomMembers);
    await db.delete(rooms);
    await db.delete(projects);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function assertDay0Shape(companyId: string) {
    const facilitator = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")))
      .then((rows) => rows[0] ?? null);
    expect(facilitator).toBeTruthy();
    expect(facilitator!.name).toBe(DEFAULT_FACILITATOR_AGENT_NAME);
    expect(facilitator!.adapterType).toBe("claude_local");
    expect(facilitator!.name.toLowerCase()).not.toContain("ceo");
    expect(facilitator!.name.toLowerCase()).not.toContain("paperclip");
    expect(facilitator!.name.toLowerCase()).not.toContain("phantom");

    const room = await db
      .select()
      .from(rooms)
      .where(and(eq(rooms.companyId, companyId), eq(rooms.status, "active"), isNull(rooms.projectId)))
      .orderBy(asc(rooms.createdAt))
      .then((rows) => rows[0] ?? null);
    expect(room).toBeTruthy();
    expect(room!.title).toBe("Proxy");
    expect(room!.title.toLowerCase()).not.toContain("conference");
    expect(room!.title.toLowerCase()).not.toContain("ceo");

    const seat = await db
      .select()
      .from(roomParticipants)
      .where(
        and(
          eq(roomParticipants.roomId, room!.id),
          eq(roomParticipants.agentId, facilitator!.id),
          eq(roomParticipants.role, "facilitator"),
        ),
      )
      .then((rows) => rows[0] ?? null);
    expect(seat).toBeTruthy();
    expect(seat!.leftAt).toBeNull();

    const personal = await db
      .select()
      .from(projects)
      .where(eq(projects.companyId, companyId))
      .then((rows) => rows.find((row) => row.name === DEFAULT_PERSONAL_PROJECT_NAME) ?? null);
    expect(personal).toBeTruthy();
    expect(personal!.name).not.toBe("Life");

    return { facilitator, room, personal };
  }

  it("ensureCompanyDay0Defaults creates Proxy agent, Proxy room seat, and Personal project", async () => {
    const companyId = randomUUID();
    const ownerId = `user-${randomUUID()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Day0 Co",
      issuePrefix: issuePrefix(companyId),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      status: "active",
      membershipRole: "owner",
    });

    const first = await ensureCompanyDay0Defaults(db, {
      companyId,
      ownerUserId: ownerId,
      source: "test",
    });
    expect(first.personalProjectCreated).toBe(true);
    expect(first.facilitatorAgentName).toBe("Proxy");
    expect(first.roomTitle).toBe("Proxy");
    await assertDay0Shape(companyId);

    const second = await ensureCompanyDay0Defaults(db, {
      companyId,
      ownerUserId: ownerId,
      source: "test",
    });
    expect(second.personalProjectCreated).toBe(false);
    expect(second.personalProjectId).toBe(first.personalProjectId);
    expect(second.facilitatorAgentId).toBe(first.facilitatorAgentId);
    expect(second.roomId).toBe(first.roomId);

    const projectCount = await db
      .select()
      .from(projects)
      .where(eq(projects.companyId, companyId));
    expect(projectCount.filter((row) => row.name === "Personal")).toHaveLength(1);
  });

  it("companies.bootstrap yields day-0 Proxy + Personal + room facilitator", async () => {
    const pluginId = randomUUID();
    const host = buildHostServices(db, pluginId, "paperclip.day0-test", createEventBusStub());
    const ownerId = `board-${randomUUID()}`;

    const { company, isNewCompany } = await host.companies.bootstrap({
      name: "Bootstrap Day0",
      ownerPrincipalId: ownerId,
      actorUserId: ownerId,
      budgetMonthlyCents: 0,
    });
    expect(isNewCompany).toBe(true);

    const shape = await assertDay0Shape(company.id);
    const labels = [shape.facilitator!.name, shape.room!.title, shape.personal!.name].join(" ");
    expect(labels.toLowerCase()).not.toMatch(/ceo facilitator/);
    expect(labels.toLowerCase()).not.toContain("paperclip");
    expect(labels.toLowerCase()).not.toContain("phantom");
    expect(labels.toLowerCase()).not.toContain("life");

    host.dispose();
  });

  it("companies.bootstrap reuses the oldest active owned company", async () => {
    const pluginId = randomUUID();
    const host = buildHostServices(db, pluginId, "paperclip.day0-reuse", createEventBusStub());
    const ownerId = `board-${randomUUID()}`;

    const first = await host.companies.bootstrap({
      name: "First Company",
      ownerPrincipalId: ownerId,
      actorUserId: ownerId,
      budgetMonthlyCents: 0,
    });
    const second = await host.companies.bootstrap({
      name: "Should Not Create",
      ownerPrincipalId: ownerId,
      actorUserId: ownerId,
      budgetMonthlyCents: 0,
    });

    expect(first.isNewCompany).toBe(true);
    expect(second.isNewCompany).toBe(false);
    expect(second.company.id).toBe(first.company.id);

    const owned = await db
      .select()
      .from(companies)
      .innerJoin(companyMemberships, eq(companyMemberships.companyId, companies.id))
      .where(
        and(
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, ownerId),
          eq(companyMemberships.membershipRole, "owner"),
          eq(companyMemberships.status, "active"),
        ),
      );
    expect(owned).toHaveLength(1);

    host.dispose();
  });

  it("backfill creates Personal project for companies missing day-0 pieces", async () => {
    const companyId = randomUUID();
    const ownerId = `user-${randomUUID()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Legacy Co",
      issuePrefix: issuePrefix(companyId),
    });
    await accessService(db).ensureMembership(companyId, "user", ownerId, "owner", "active");

    // No room / facilitator / project yet.
    const stats = await backfillCompanyDay0Defaults(db, { companyIds: [companyId] });
    expect(stats.companiesScanned).toBe(1);
    expect(stats.personalProjectsCreated).toBe(1);
    expect(stats.facilitatorsEnsured).toBe(1);
    expect(stats.roomsEnsured).toBe(1);

    await assertDay0Shape(companyId);

    const second = await backfillCompanyDay0Defaults(db, { companyIds: [companyId] });
    expect(second.personalProjectsCreated).toBe(0);
    expect(second.facilitatorsEnsured).toBe(0);
    expect(second.roomsEnsured).toBe(0);
  });

  it("repairs day-0 Proxy seeded as process without command", async () => {
    const companyId = randomUUID();
    const ownerId = `user-${randomUUID()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Broken Proxy Co",
      issuePrefix: issuePrefix(companyId),
    });
    await accessService(db).ensureMembership(companyId, "user", ownerId, "owner", "active");
    await db.insert(agents).values({
      companyId,
      name: DEFAULT_FACILITATOR_AGENT_NAME,
      role: "ceo",
      title: "Facilitator",
      status: "error",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      errorReason: "Process adapter missing command",
    });

    await ensureCompanyDay0Defaults(db, {
      companyId,
      ownerUserId: ownerId,
      source: "test.repair",
    });

    const shape = await assertDay0Shape(companyId);
    expect(shape.facilitator!.adapterType).toBe("claude_local");
    expect(shape.facilitator!.status).toBe("idle");
    expect(shape.facilitator!.errorReason).toBeNull();
  });

  it("board-style company create path can be healed via ensure after membership", async () => {
    const companiesSvc = companyService(db);
    const company = await companiesSvc.create({
      name: "Board Create Day0",
      issuePrefix: issuePrefix(randomUUID()),
    });
    const ownerId = `board-${randomUUID()}`;
    await accessService(db).ensureMembership(company.id, "user", ownerId, "owner", "active");

    await ensureCompanyDay0Defaults(db, {
      companyId: company.id,
      ownerUserId: ownerId,
      source: "companies.create",
    });
    await assertDay0Shape(company.id);
  });
});
