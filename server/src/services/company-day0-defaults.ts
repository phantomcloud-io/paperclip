import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companies, companyMemberships, projects, rooms } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { conferenceRoomService } from "./conference-rooms.js";
import { projectService } from "./projects.js";

/** Product name for the default company project (never "Life"). */
export const DEFAULT_PERSONAL_PROJECT_NAME = "Personal";

/** Product name for the default facilitator agent (role remains `ceo` internally). */
export const DEFAULT_FACILITATOR_AGENT_NAME = "Proxy";

export type CompanyDay0EnsureResult = {
  companyId: string;
  facilitatorAgentId: string;
  facilitatorAgentName: string;
  roomId: string;
  roomTitle: string;
  personalProjectId: string;
  personalProjectCreated: boolean;
};

export type CompanyDay0BackfillStats = {
  companiesScanned: number;
  companiesUpdated: number;
  personalProjectsCreated: number;
  roomsEnsured: number;
  facilitatorsEnsured: number;
};

function isPersonalProjectName(name: string): boolean {
  return name.trim().toLowerCase() === DEFAULT_PERSONAL_PROJECT_NAME.toLowerCase();
}

export async function findFacilitatorAgent(db: Db, companyId: string) {
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")))
    .orderBy(asc(agents.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

async function findOwnerUserId(db: Db, companyId: string): Promise<string | null> {
  const owner = await db
    .select({ principalId: companyMemberships.principalId })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
        eq(companyMemberships.membershipRole, "owner"),
      ),
    )
    .orderBy(asc(companyMemberships.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return owner?.principalId ?? null;
}

/**
 * Day-0 defaults for a Proxy personal company:
 * 1. Proxy facilitator agent (internal role `ceo`)
 * 2. Default room titled Proxy with Proxy seated as facilitator
 * 3. Default project named Personal
 *
 * Idempotent — safe to re-run on bootstrap, membership side-effects, or backfill.
 */
export async function ensureCompanyDay0Defaults(
  db: Db,
  input: {
    companyId: string;
    ownerUserId?: string | null;
    actorUserId?: string | null;
    source?: string;
  },
): Promise<CompanyDay0EnsureResult> {
  const roomsSvc = conferenceRoomService(db);
  const projectsSvc = projectService(db);
  const source = input.source ?? "company.day0_defaults";
  const ownerUserId = input.ownerUserId ?? (await findOwnerUserId(db, input.companyId));
  const actorUserId = input.actorUserId ?? ownerUserId;

  const room = ownerUserId
    ? await roomsSvc.ensureDefaultRoomMembershipForUser(
        input.companyId,
        ownerUserId,
        actorUserId,
        { membershipRole: "owner" },
      )
    : await roomsSvc.ensureDefaultRoomAndFacilitator(input.companyId);

  const facilitator = await findFacilitatorAgent(db, input.companyId);
  if (!facilitator) {
    throw new Error(`Day-0 defaults failed: no facilitator agent for company ${input.companyId}`);
  }

  const existingProjects = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.companyId, input.companyId));
  const existingPersonal = existingProjects.find((row) => isPersonalProjectName(row.name));

  let personalProjectId: string;
  let personalProjectCreated = false;
  if (existingPersonal) {
    personalProjectId = existingPersonal.id;
  } else {
    const created = await projectsSvc.create(input.companyId, {
      name: DEFAULT_PERSONAL_PROJECT_NAME,
      status: "backlog",
    });
    personalProjectId = created.id;
    personalProjectCreated = true;
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "system",
      actorId: "system",
      action: "project.created",
      entityType: "project",
      entityId: created.id,
      details: {
        name: created.name,
        source,
        day0: true,
      },
    });
  }

  return {
    companyId: input.companyId,
    facilitatorAgentId: facilitator.id,
    facilitatorAgentName: facilitator.name,
    roomId: room.id,
    roomTitle: room.title,
    personalProjectId,
    personalProjectCreated,
  };
}

/**
 * Backfill Proxy facilitator, default Proxy room, and Personal project for
 * existing companies that predate day-0 bootstrap.
 */
export async function backfillCompanyDay0Defaults(
  db: Db,
  opts?: { companyIds?: string[] },
): Promise<CompanyDay0BackfillStats> {
  const filterIds = opts?.companyIds?.filter((id) => id.trim().length > 0) ?? [];
  const companyRows = await db
    .select({ id: companies.id })
    .from(companies)
    .where(
      filterIds.length > 0
        ? and(ne(companies.status, "archived"), inArray(companies.id, filterIds))
        : ne(companies.status, "archived"),
    )
    .orderBy(asc(companies.createdAt));

  let companiesUpdated = 0;
  let personalProjectsCreated = 0;
  let roomsEnsured = 0;
  let facilitatorsEnsured = 0;

  for (const company of companyRows) {
    const beforeFacilitator = await findFacilitatorAgent(db, company.id);
    const beforeRoom = await db
      .select({ id: rooms.id })
      .from(rooms)
      .where(
        and(
          eq(rooms.companyId, company.id),
          eq(rooms.status, "active"),
          isNull(rooms.projectId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);

    const result = await ensureCompanyDay0Defaults(db, {
      companyId: company.id,
      source: "company.day0_backfill",
    });

    let changed = false;
    if (!beforeFacilitator) {
      facilitatorsEnsured += 1;
      changed = true;
    }
    if (!beforeRoom) {
      roomsEnsured += 1;
      changed = true;
    }
    if (result.personalProjectCreated) {
      personalProjectsCreated += 1;
      changed = true;
    }
    if (changed) companiesUpdated += 1;
  }

  return {
    companiesScanned: companyRows.length,
    companiesUpdated,
    personalProjectsCreated,
    roomsEnsured,
    facilitatorsEnsured,
  };
}
