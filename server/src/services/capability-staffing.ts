/**
 * Capability staffing — Enhanced Memory (plugin-llm-wiki) first slice.
 *
 * Wire `staffEnhancedMemoryCapability` from the knowledge config write path after
 * storage is probed and persisted:
 *
 *   PUT /api/companies/:companyId/knowledge/config
 *   Body: { enabled: boolean, storageType?, storageConfig? }
 *
 * On `enabled: true` with usable storage, call:
 *   await staffEnhancedMemoryCapability(db, companyId, { enabled: true, storageUsable: true })
 *
 * On `enabled: false`, call:
 *   await staffEnhancedMemoryCapability(db, companyId, { enabled: false })
 *
 * See proxy-mobile/docs/CAPABILITY_STAFFING_HOOK.md for the full contract.
 */
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, routineTriggers } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { agentService } from "./agents.js";
import { pluginManagedAgentService } from "./plugin-managed-agents.js";
import { pluginManagedRoutineService } from "./plugin-managed-routines.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { projectService } from "./projects.js";
import { routineService } from "./routines.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export const LLM_WIKI_PLUGIN_KEY = "paperclipai.plugin-llm-wiki";
export const WIKI_MAINTAINER_AGENT_KEY = "wiki-maintainer";
export const WIKI_PROJECT_KEY = "llm-wiki";
export const WIKI_MAINTENANCE_ROUTINE_KEYS = [
  "cursor-window-processing",
  "nightly-wiki-lint",
  "index-refresh",
] as const;

/** Safe default when the maintainer agent has no monthly budget configured. */
export const DEFAULT_WIKI_MAINTAINER_BUDGET_MONTHLY_CENTS = 5_000;

export interface StaffEnhancedMemoryInput {
  enabled: boolean;
  /** Required when enabling; skips staffing when false. Defaults to true. */
  storageUsable?: boolean;
}

export interface StaffEnhancedMemoryRoutineState {
  routineKey: (typeof WIKI_MAINTENANCE_ROUTINE_KEYS)[number];
  routineId: string | null;
  status: string | null;
  enabledTriggerCount: number;
}

export interface StaffEnhancedMemoryResult {
  applied: boolean;
  skippedReason?: "storage_not_usable" | "plugin_not_installed";
  agentId: string | null;
  agentStatus: string | null;
  budgetMonthlyCents: number | null;
  routines: StaffEnhancedMemoryRoutineState[];
}

export interface CapabilityStaffingOptions {
  pluginWorkerManager?: PluginWorkerManager;
}

const SYSTEM_ACTOR = { agentId: null as string | null, userId: null as string | null };

function resolveWikiMaintainerBudgetCents(
  agentBudgetMonthlyCents: number,
  companyBudgetMonthlyCents: number,
): number | null {
  if (agentBudgetMonthlyCents > 0) return null;
  if (companyBudgetMonthlyCents > 0) {
    const proportional = Math.floor(companyBudgetMonthlyCents * 0.05);
    return Math.min(Math.max(proportional, 1_000), 10_000);
  }
  return DEFAULT_WIKI_MAINTAINER_BUDGET_MONTHLY_CENTS;
}

async function setRoutineScheduleTriggersEnabled(
  db: Db,
  routinesSvc: ReturnType<typeof routineService>,
  routineId: string,
  enabled: boolean,
) {
  const triggers = await db
    .select({ id: routineTriggers.id })
    .from(routineTriggers)
    .where(eq(routineTriggers.routineId, routineId));

  for (const trigger of triggers) {
    await routinesSvc.updateTrigger(trigger.id, { enabled }, SYSTEM_ACTOR);
  }
}

export function capabilityStaffingService(db: Db, options: CapabilityStaffingOptions = {}) {
  const registry = pluginRegistryService(db);
  const agentsSvc = agentService(db);
  const projectsSvc = projectService(db);
  const routinesSvc = routineService(db, { pluginWorkerManager: options.pluginWorkerManager });

  async function resolveLlmWikiContext() {
    const plugin = await registry.getByKey(LLM_WIKI_PLUGIN_KEY);
    if (!plugin?.manifestJson) return null;
    const manifest = plugin.manifestJson as PaperclipPluginManifestV1;
    const managedAgents = pluginManagedAgentService(db, {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
    });
    const managedRoutines = pluginManagedRoutineService(db, {
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
      pluginWorkerManager: options.pluginWorkerManager,
    });
    return { plugin, manifest, managedAgents, managedRoutines };
  }

  async function staffWikiMaintainerEnabled(
    companyId: string,
    ctx: NonNullable<Awaited<ReturnType<typeof resolveLlmWikiContext>>>,
  ): Promise<StaffEnhancedMemoryResult> {
    await projectsSvc.resolveManagedProject({
      companyId,
      pluginId: ctx.plugin.id,
      pluginKey: ctx.plugin.pluginKey,
      projectKey: WIKI_PROJECT_KEY,
    });

    const reconciled = await ctx.managedAgents.reconcile(WIKI_MAINTAINER_AGENT_KEY, companyId);
    let agent = reconciled.agent;
    let agentId = agent?.id ?? null;
    let agentStatus = agent?.status ?? null;
    let budgetMonthlyCents = agent?.budgetMonthlyCents ?? null;

    if (agent && agent.status === "paused") {
      const resumed = await agentsSvc.resume(agent.id);
      agent = (resumed as typeof agent | null) ?? agent;
      agentId = agent?.id ?? agentId;
      agentStatus = agent?.status ?? agentStatus;
    }

    if (agent) {
      const company = await db
        .select({ budgetMonthlyCents: companies.budgetMonthlyCents })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);
      if (!company) throw notFound("Company not found");

      const nextBudget = resolveWikiMaintainerBudgetCents(agent.budgetMonthlyCents, company.budgetMonthlyCents);
      if (nextBudget !== null) {
        const updated = await agentsSvc.update(agent.id, { budgetMonthlyCents: nextBudget }, {
          recordRevision: { source: "capability-staffing:enhanced-memory" },
        });
        if (updated) {
          agent = updated as typeof agent;
          budgetMonthlyCents = updated.budgetMonthlyCents;
        }
      } else {
        budgetMonthlyCents = agent.budgetMonthlyCents;
      }
    }

    const routineStates: StaffEnhancedMemoryRoutineState[] = [];
    for (const routineKey of WIKI_MAINTENANCE_ROUTINE_KEYS) {
      const resolution = await ctx.managedRoutines.reconcile(routineKey, companyId);
      const routineId = resolution.routine?.id ?? resolution.routineId ?? null;
      if (routineId) {
        await ctx.managedRoutines.update(routineKey, companyId, { status: "active" });
        await setRoutineScheduleTriggersEnabled(db, routinesSvc, routineId, true);
      }
      const refreshed = await ctx.managedRoutines.get(routineKey, companyId);
      const enabledTriggerCount = routineId
        ? await db
          .select({ enabled: routineTriggers.enabled })
          .from(routineTriggers)
          .where(eq(routineTriggers.routineId, routineId))
          .then((rows) => rows.filter((row) => row.enabled).length)
        : 0;

      routineStates.push({
        routineKey,
        routineId,
        status: refreshed.routine?.status ?? null,
        enabledTriggerCount,
      });
    }

    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "capability-staffing",
      action: "capability.enhanced_memory.staffed",
      entityType: agentId ? "agent" : "company",
      entityId: agentId ?? companyId,
      details: {
        agentStatus,
        budgetMonthlyCents,
        routineKeys: routineStates.map((routine) => routine.routineKey),
      },
    });

    return {
      applied: true,
      agentId,
      agentStatus,
      budgetMonthlyCents,
      routines: routineStates,
    };
  }

  async function staffWikiMaintainerDisabled(
    companyId: string,
    ctx: NonNullable<Awaited<ReturnType<typeof resolveLlmWikiContext>>>,
  ): Promise<StaffEnhancedMemoryResult> {
    const current = await ctx.managedAgents.get(WIKI_MAINTAINER_AGENT_KEY, companyId);
    let agent = current.agent;
    if (agent && agent.status !== "terminated" && agent.status !== "pending_approval" && agent.status !== "paused") {
      const paused = await agentsSvc.pause(agent.id, "system");
      agent = (paused as typeof agent | null) ?? agent;
    }

    const routineStates: StaffEnhancedMemoryRoutineState[] = [];
    for (const routineKey of WIKI_MAINTENANCE_ROUTINE_KEYS) {
      const resolution = await ctx.managedRoutines.get(routineKey, companyId);
      const routineId = resolution.routine?.id ?? resolution.routineId ?? null;
      if (routineId) {
        await ctx.managedRoutines.update(routineKey, companyId, { status: "paused" });
        await setRoutineScheduleTriggersEnabled(db, routinesSvc, routineId, false);
      }
      const refreshed = await ctx.managedRoutines.get(routineKey, companyId);
      const enabledTriggerCount = routineId
        ? await db
          .select({ enabled: routineTriggers.enabled })
          .from(routineTriggers)
          .where(eq(routineTriggers.routineId, routineId))
          .then((rows) => rows.filter((row) => row.enabled).length)
        : 0;

      routineStates.push({
        routineKey,
        routineId,
        status: refreshed.routine?.status ?? null,
        enabledTriggerCount,
      });
    }

    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "capability-staffing",
      action: "capability.enhanced_memory.unstaffed",
      entityType: agent?.id ? "agent" : "company",
      entityId: agent?.id ?? companyId,
      details: {
        agentStatus: agent?.status ?? null,
        routineKeys: routineStates.map((routine) => routine.routineKey),
      },
    });

    return {
      applied: true,
      agentId: agent?.id ?? null,
      agentStatus: agent?.status ?? null,
      budgetMonthlyCents: agent?.budgetMonthlyCents ?? null,
      routines: routineStates,
    };
  }

  async function staffEnhancedMemoryCapability(
    companyId: string,
    input: StaffEnhancedMemoryInput,
  ): Promise<StaffEnhancedMemoryResult> {
    const company = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
    if (!company) throw notFound("Company not found");

    if (input.enabled && input.storageUsable === false) {
      return {
        applied: false,
        skippedReason: "storage_not_usable",
        agentId: null,
        agentStatus: null,
        budgetMonthlyCents: null,
        routines: WIKI_MAINTENANCE_ROUTINE_KEYS.map((routineKey) => ({
          routineKey,
          routineId: null,
          status: null,
          enabledTriggerCount: 0,
        })),
      };
    }

    const ctx = await resolveLlmWikiContext();
    if (!ctx) {
      return {
        applied: false,
        skippedReason: "plugin_not_installed",
        agentId: null,
        agentStatus: null,
        budgetMonthlyCents: null,
        routines: WIKI_MAINTENANCE_ROUTINE_KEYS.map((routineKey) => ({
          routineKey,
          routineId: null,
          status: null,
          enabledTriggerCount: 0,
        })),
      };
    }

    if (input.enabled) {
      return staffWikiMaintainerEnabled(companyId, ctx);
    }
    return staffWikiMaintainerDisabled(companyId, ctx);
  }

  async function deriveEnhancedMemoryUpkeep(
    companyId: string,
    enabled: boolean,
  ): Promise<"active" | "paused"> {
    if (!enabled) return "paused";

    const ctx = await resolveLlmWikiContext();
    if (!ctx) return "paused";

    const maintainer = await ctx.managedAgents.get(WIKI_MAINTAINER_AGENT_KEY, companyId);
    const agent = maintainer.agent;
    if (!agent || agent.status === "paused" || agent.status === "terminated") {
      return "paused";
    }

    for (const routineKey of WIKI_MAINTENANCE_ROUTINE_KEYS) {
      const routine = await ctx.managedRoutines.get(routineKey, companyId);
      if (routine.routine?.status !== "active") {
        return "paused";
      }
    }

    return "active";
  }

  return { staffEnhancedMemoryCapability, deriveEnhancedMemoryUpkeep };
}

export async function staffEnhancedMemoryCapability(
  db: Db,
  companyId: string,
  input: StaffEnhancedMemoryInput,
  options?: CapabilityStaffingOptions,
): Promise<StaffEnhancedMemoryResult> {
  return capabilityStaffingService(db, options).staffEnhancedMemoryCapability(companyId, input);
}

export async function deriveEnhancedMemoryUpkeep(
  db: Db,
  companyId: string,
  enabled: boolean,
  options?: CapabilityStaffingOptions,
): Promise<"active" | "paused"> {
  return capabilityStaffingService(db, options).deriveEnhancedMemoryUpkeep(companyId, enabled);
}
