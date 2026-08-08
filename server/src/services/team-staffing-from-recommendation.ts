/**
 * Room Accept → hire an entire proposed team (staff_team recommendations).
 * Founder Accept is the governance gate — agents are created idle (not pending_approval).
 */

import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companies } from "@paperclipai/db";
import {
  AGENT_ROLES,
  type AgentRole,
  type RoomRecommendationPayload,
  type RoomTeamMemberProposal,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { notifyHireApproved } from "./hire-hook.js";
import { accessService } from "./access.js";
import { budgetService } from "./budgets.js";
import { agentInstructionsService } from "./agent-instructions.js";
import { agentService } from "./agents.js";
import {
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "./default-agent-instructions.js";
import {
  applyInstructionProvenanceStamps,
  buildCanonicalMaterializeStamps,
} from "./instruction-provenance.js";

const MAX_TEAM_MEMBERS = 12;
const DEFAULT_ADAPTER_TYPE = "claude_local";

export type StaffedTeamMember = {
  id: string;
  name: string;
  role: string;
  title: string | null;
  created: boolean;
};

export type StaffTeamFromRecommendationResult = {
  members: StaffedTeamMember[];
  agentIds: string[];
};

function normalizeRole(raw: string | undefined): AgentRole {
  const token = (raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((AGENT_ROLES as readonly string[]).includes(token)) {
    return token as AgentRole;
  }
  const aliases: Record<string, AgentRole> = {
    eng: "engineer",
    engineering: "engineer",
    developer: "engineer",
    swe: "engineer",
    product: "pm",
    product_manager: "pm",
    "product-manager": "pm",
    design: "designer",
    ux: "designer",
    research: "researcher",
    ops: "devops",
    sre: "devops",
    quality: "qa",
    testing: "qa",
    tech_lead: "engineer",
    lead: "engineer",
  };
  return aliases[token] ?? "general";
}

async function materializeInstructions(
  db: Db,
  agent: typeof agents.$inferSelect,
): Promise<typeof agents.$inferSelect> {
  const instructions = agentInstructionsService();
  try {
    await instructions.readFile(agent, "AGENTS.md");
    return agent;
  } catch {
    // seed defaults
  }
  try {
    const assetRole = resolveDefaultAgentInstructionsBundleRole(agent.role);
    const files = await loadDefaultAgentInstructionsBundle(assetRole);
    const materialized = await instructions.materializeManagedBundle(agent, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
      clearLegacyPromptTemplate: true,
    });
    const [updated] = await db
      .update(agents)
      .set({
        adapterConfig: materialized.adapterConfig,
        instructionsProvenance: applyInstructionProvenanceStamps(
          agent.instructionsProvenance,
          buildCanonicalMaterializeStamps(assetRole, files, "seed"),
        ),
        updatedAt: new Date(),
      })
      .where(eq(agents.id, agent.id))
      .returning();
    return updated ?? { ...agent, adapterConfig: materialized.adapterConfig };
  } catch (error) {
    console.warn(
      "[team-staffing] failed to materialize instruction bundle",
      agent.id,
      error,
    );
    return agent;
  }
}

async function findAgentByName(
  db: Db,
  companyId: string,
  name: string,
): Promise<typeof agents.$inferSelect | null> {
  const needle = name.trim().toLowerCase();
  if (!needle) return null;
  const rows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId)));
  return (
    rows.find((row) => row.name.trim().toLowerCase() === needle && row.status !== "terminated")
    ?? null
  );
}

/**
 * Same budget policy the Wiki Maintainer staffing applies
 * (capability-staffing.ts): 5% of the company monthly budget clamped to
 * [1_000, 10_000] cents, or 5_000 when the company has none. A zero-budget
 * seat is a stop-after-first-cent agent — a seat, not a worker.
 */
const DEFAULT_STAFFED_MEMBER_BUDGET_MONTHLY_CENTS = 5_000;
export function resolveStaffedMemberBudgetCents(companyBudgetMonthlyCents: number): number {
  if (companyBudgetMonthlyCents > 0) {
    const proportional = Math.floor(companyBudgetMonthlyCents * 0.05);
    return Math.min(Math.max(proportional, 1_000), 10_000);
  }
  return DEFAULT_STAFFED_MEMBER_BUDGET_MONTHLY_CENTS;
}

export async function staffTeamFromRecommendation(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
    actorUserId: string | null;
    /** Facilitator (Proxy) — reportsTo + adapter template. */
    facilitator: typeof agents.$inferSelect;
    /** Accepted recommendation message — provenance for the hire hook. */
    sourceMessageId?: string | null;
  },
): Promise<StaffTeamFromRecommendationResult> {
  const members = input.recommendation.members ?? [];
  if (members.length < 2) {
    throw unprocessable("Team proposal needs at least two members");
  }
  if (members.length > MAX_TEAM_MEMBERS) {
    throw unprocessable(`Team proposal is limited to ${MAX_TEAM_MEMBERS} members`);
  }

  const company = await db
    .select({ budgetMonthlyCents: companies.budgetMonthlyCents })
    .from(companies)
    .where(eq(companies.id, input.companyId))
    .then((rows) => rows[0] ?? null);
  const memberBudgetCents = resolveStaffedMemberBudgetCents(company?.budgetMonthlyCents ?? 0);

  const adapterType = input.facilitator.adapterType?.trim() || DEFAULT_ADAPTER_TYPE;
  const adapterConfig =
    input.facilitator.adapterConfig && typeof input.facilitator.adapterConfig === "object"
      ? { ...(input.facilitator.adapterConfig as Record<string, unknown>) }
      : {};
  // New seats should not inherit Proxy's instruction root paths.
  delete adapterConfig.instructionsBundleMode;
  delete adapterConfig.instructionsRootPath;
  delete adapterConfig.instructionsEntryFile;
  delete adapterConfig.instructionsFilePath;
  delete adapterConfig.agentsMdPath;
  delete adapterConfig.promptTemplate;
  delete adapterConfig.bootstrapPromptTemplate;

  const agentsSvc = agentService(db);
  const access = accessService(db);
  const budgets = budgetService(db);
  const staffed: StaffedTeamMember[] = [];

  for (const seat of members as RoomTeamMemberProposal[]) {
    const name = seat.name.trim();
    if (!name) continue;
    const existing = await findAgentByName(db, input.companyId, name);
    if (existing) {
      // Top-up, same as the Wiki Maintainer policy: a reused seat created by
      // the pre-Step-2 code carries budget 0 and would stay a non-worker
      // forever. Fund it and write the enforced policy row; leave any real
      // budget alone. No hire hook on reuse — already hired.
      if ((existing.budgetMonthlyCents ?? 0) <= 0) {
        await agentsSvc.update(
          existing.id,
          { budgetMonthlyCents: memberBudgetCents },
          { recordRevision: { source: "conference-room:staff-team-topup" } },
        );
        await budgets.upsertPolicy(
          input.companyId,
          {
            scopeType: "agent",
            scopeId: existing.id,
            amount: memberBudgetCents,
            windowKind: "calendar_month_utc",
          },
          input.actorUserId ?? null,
        );
      }
      staffed.push({
        id: existing.id,
        name: existing.name,
        role: existing.role,
        title: existing.title ?? null,
        created: false,
      });
      continue;
    }

    const role = normalizeRole(seat.role);
    const title = seat.title?.trim() || seat.role?.trim() || null;
    const capabilities = seat.capabilities?.trim() || null;
    const created = await agentsSvc.create(input.companyId, {
      name,
      role,
      title,
      capabilities,
      status: "idle",
      adapterType,
      adapterConfig,
      runtimeConfig: {},
      permissions: {},
      reportsTo: input.facilitator.id,
      budgetMonthlyCents: memberBudgetCents,
      spentMonthlyCents: 0,
      metadata: {
        hiredVia: "conference_room.staff_team",
        hiredByUserId: input.actorUserId,
        teamTitle: input.recommendation.title,
      },
    });

    const materialized = await materializeInstructions(db, created);
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "user",
      actorId: input.actorUserId ?? "board",
      action: "agent.created",
      entityType: "agent",
      entityId: materialized.id,
      details: {
        name: materialized.name,
        role: materialized.role,
        adapterType: materialized.adapterType,
        source: "conference_room.staff_team.accept",
        teamTitle: input.recommendation.title,
      },
    });

    // Parity with the route-hired path, so a staffed member is a WORKER:
    // member access + tasks:assign (they can delegate onward), and the
    // budget_policies row — which is what getInvocationBlock/evaluateCostEvent
    // actually enforce; the agents column alone is display.
    await access.ensureMembership(input.companyId, "agent", materialized.id, "member", "active");
    await access.setPrincipalPermission(
      input.companyId,
      "agent",
      materialized.id,
      "tasks:assign",
      true,
      input.actorUserId ?? null,
    );
    await budgets.upsertPolicy(
      input.companyId,
      {
        scopeType: "agent",
        scopeId: materialized.id,
        amount: memberBudgetCents,
        windowKind: "calendar_month_utc",
      },
      input.actorUserId ?? null,
    );

    // Real hire, real hook: the founder's Accept IS the approval, so the new
    // seat gets the same onHireApproved nudge an approval-gated hire gets
    // ("your hire was approved — ask for a task"). Sequenced but never
    // aborting the Accept — same posture as both existing call sites.
    await notifyHireApproved(db, {
      companyId: input.companyId,
      agentId: materialized.id,
      source: "approval",
      sourceId: input.sourceMessageId ?? `staff_team:${input.recommendation.title ?? "team"}`,
    }).catch(() => {});

    staffed.push({
      id: materialized.id,
      name: materialized.name,
      role: materialized.role,
      title: materialized.title ?? null,
      created: true,
    });
  }

  if (staffed.length === 0) {
    throw unprocessable("Team proposal had no valid members");
  }

  return {
    members: staffed,
    agentIds: staffed.map((m) => m.id),
  };
}

/** Resolve CEO/facilitator for reportsTo — oldest ceo by createdAt. */
export async function findFacilitatorForStaffing(
  db: Db,
  companyId: string,
): Promise<typeof agents.$inferSelect | null> {
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")))
    .orderBy(asc(agents.createdAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

export function formatTeamStaffingReceiptBody(input: {
  title: string;
  members: StaffedTeamMember[];
}): string {
  const names = input.members.map((m) => m.name).join(", ");
  const created = input.members.filter((m) => m.created).length;
  const reused = input.members.length - created;
  const detail =
    reused > 0 && created > 0
      ? `Brought on ${created} new ${created === 1 ? "teammate" : "teammates"} (${names}); ${reused} already on the roster.`
      : reused > 0
        ? `Those seats were already filled (${names}).`
        : `Onboarded **${input.members.length}**: ${names}.`;
  // Commitment honesty: no code auto-assigns work after staffing yet, so the
  // receipt must not promise it. The truthful state is "ready for
  // assignments" — the founder hands them work, or accepts a task card.
  return `Done — **${input.title}** is set. ${detail} They report to me and are ready for assignments — tell me what to hand them first.`;
}
