import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentConfigRevisions,
  agents,
  approvals,
  companies,
  createDb,
  pluginManagedResources,
  plugins,
  projects,
  routineTriggers,
  routines,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  DEFAULT_WIKI_MAINTAINER_BUDGET_MONTHLY_CENTS,
  staffEnhancedMemoryCapability,
  WIKI_MAINTENANCE_ROUTINE_KEYS,
  WIKI_MAINTAINER_AGENT_KEY,
  WIKI_PROJECT_KEY,
} from "../services/capability-staffing.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

function llmWikiStaffingManifest(): PaperclipPluginManifestV1 {
  return {
    id: "paperclipai.plugin-llm-wiki",
    apiVersion: 1,
    version: "0.1.0",
    displayName: "LLM Wiki",
    description: "Capability staffing test manifest",
    author: "Paperclip",
    categories: ["automation"],
    capabilities: ["agents.managed", "projects.managed", "routines.managed"],
    entrypoints: { worker: "./dist/worker.js" },
    agents: [{
      agentKey: WIKI_MAINTAINER_AGENT_KEY,
      displayName: "Wiki Maintainer",
      role: "knowledge-maintainer",
      adapterType: "process",
      adapterConfig: { command: "pnpm wiki:maintain" },
      status: "paused",
      budgetMonthlyCents: 0,
    }],
    projects: [{
      projectKey: WIKI_PROJECT_KEY,
      displayName: "LLM Wiki",
      description: "Plugin-managed wiki operations",
      status: "in_progress",
    }],
    routines: WIKI_MAINTENANCE_ROUTINE_KEYS.map((routineKey, index) => ({
      routineKey,
      title: routineKey,
      description: `Maintenance routine ${routineKey}`,
      status: "paused" as const,
      priority: "low" as const,
      assigneeRef: { resourceKind: "agent" as const, resourceKey: WIKI_MAINTAINER_AGENT_KEY },
      projectRef: { resourceKind: "project" as const, resourceKey: WIKI_PROJECT_KEY },
      concurrencyPolicy: "skip_if_active" as const,
      catchUpPolicy: "skip_missed" as const,
      triggers: [{
        kind: "schedule" as const,
        label: index === 0 ? "Every 6 hours" : index === 1 ? "Nightly" : "Hourly",
        enabled: false,
        cronExpression: index === 0 ? "0 */6 * * *" : index === 1 ? "0 3 * * *" : "0 * * * *",
        timezone: "UTC",
      }],
      issueTemplate: {
        surfaceVisibility: "plugin_operation" as const,
        originId: `routine:${routineKey}`,
        billingCode: "plugin-llm-wiki:maintenance",
      },
    })),
  };
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres capability staffing tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("capability staffing — Enhanced Memory", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-capability-staffing-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(agentConfigRevisions);
    await db.delete(activityLog);
    await db.delete(approvals);
    await db.delete(pluginManagedResources);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(plugins);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function seedCompany(
    manifest = llmWikiStaffingManifest(),
    opts: { requireBoardApprovalForNewAgents?: boolean } = {},
  ) {
    const companyId = randomUUID();
    const pluginId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Staffing Test Co",
      issuePrefix: issuePrefix(companyId),
      budgetMonthlyCents: 50_000,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: opts.requireBoardApprovalForNewAgents ?? false,
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: manifest.id,
      packageName: "@paperclipai/plugin-llm-wiki",
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      categories: manifest.categories,
      manifestJson: manifest,
      status: "ready",
      installOrder: 1,
    });
    return { companyId, pluginId, manifest };
  }

  it("staffs wiki maintainer and maintenance routines when Enhanced Memory is enabled", async () => {
    const { companyId } = await seedCompany();

    const result = await staffEnhancedMemoryCapability(db, companyId, {
      enabled: true,
      storageUsable: true,
    });

    expect(result.applied).toBe(true);
    expect(result.agentStatus).toBe("idle");
    expect(result.budgetMonthlyCents).toBe(2_500);

    const [agent] = await db.select().from(agents).where(eq(agents.id, result.agentId!));
    expect(agent?.status).toBe("idle");
    expect(agent?.budgetMonthlyCents).toBe(2_500);

    for (const routineState of result.routines) {
      expect(routineState.status).toBe("active");
      expect(routineState.enabledTriggerCount).toBe(1);
    }

    const routineRows = await db.select().from(routines).where(eq(routines.companyId, companyId));
    expect(routineRows).toHaveLength(WIKI_MAINTENANCE_ROUTINE_KEYS.length);
    expect(routineRows.every((row) => row.status === "active")).toBe(true);

    const triggerRows = await db
      .select({ enabled: routineTriggers.enabled })
      .from(routineTriggers)
      .innerJoin(routines, eq(routineTriggers.routineId, routines.id))
      .where(eq(routines.companyId, companyId));
    expect(triggerRows.every((row) => row.enabled)).toBe(true);
  });

  it("pauses wiki maintainer and disables maintenance routines when Enhanced Memory is disabled", async () => {
    const { companyId } = await seedCompany();

    await staffEnhancedMemoryCapability(db, companyId, { enabled: true, storageUsable: true });
    const disabled = await staffEnhancedMemoryCapability(db, companyId, { enabled: false });

    expect(disabled.applied).toBe(true);
    expect(disabled.agentStatus).toBe("paused");

    const [agent] = await db.select().from(agents).where(eq(agents.id, disabled.agentId!));
    expect(agent?.status).toBe("paused");

    for (const routineState of disabled.routines) {
      expect(routineState.status).toBe("paused");
      expect(routineState.enabledTriggerCount).toBe(0);
    }

    const routineRows = await db.select().from(routines).where(eq(routines.companyId, companyId));
    expect(routineRows.every((row) => row.status === "paused")).toBe(true);
  });

  it("does not staff when storage is not usable", async () => {
    const { companyId } = await seedCompany();

    const result = await staffEnhancedMemoryCapability(db, companyId, {
      enabled: true,
      storageUsable: false,
    });

    expect(result.applied).toBe(false);
    expect(result.skippedReason).toBe("storage_not_usable");
    expect(result.agentId).toBeNull();

    const agentRows = await db.select().from(agents).where(eq(agents.companyId, companyId));
    expect(agentRows).toHaveLength(0);
  });

  it("uses the safe default budget when the company has no monthly budget policy", async () => {
    const { companyId } = await seedCompany();
    await db.update(companies).set({ budgetMonthlyCents: 0 }).where(eq(companies.id, companyId));

    const result = await staffEnhancedMemoryCapability(db, companyId, {
      enabled: true,
      storageUsable: true,
    });

    expect(result.budgetMonthlyCents).toBe(DEFAULT_WIKI_MAINTAINER_BUDGET_MONTHLY_CENTS);
  });

  it("auto-activates Wiki Maintainer even when the company requires board hire approval", async () => {
    const { companyId } = await seedCompany(llmWikiStaffingManifest(), {
      requireBoardApprovalForNewAgents: true,
    });

    const result = await staffEnhancedMemoryCapability(db, companyId, {
      enabled: true,
      storageUsable: true,
    });

    expect(result.applied).toBe(true);
    expect(result.agentStatus).toBe("idle");
    expect(result.skippedReason).toBeUndefined();

    const [agent] = await db.select().from(agents).where(eq(agents.id, result.agentId!));
    expect(agent?.status).toBe("idle");
    expect(agent?.name).toBe("Wiki Maintainer");

    const approvalRows = await db.select().from(approvals).where(eq(approvals.companyId, companyId));
    expect(approvalRows).toHaveLength(0);
  });
});
