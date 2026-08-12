/**
 * Standing contract — Lane B #9: real heartbeat dispatch attaches agent git identity.
 *
 * WHY THIS EXISTS
 * ---------------
 * Hops 1–3 (mint → adapter-core → API mapper) and hops 4–5 (worker fetch → real git)
 * each have unit standing contracts. What was still missing for flipping
 * `agentGitIdentityEnforced` was a proof that the REAL heartbeat.wakeup → executeRun
 * path attaches `paperclipPhantomAgentGitIdentity` onto the context the adapter
 * receives — not a hand-built context in a unit test.
 *
 * This suite drives that call site against embedded Postgres. The adapter process
 * is faked (must not spawn a vendor CLI); everything from wakeup through identity
 * attach is real. Deleting the attach in heartbeat.ts fails the first assertion.
 *
 * After capture, the live context is fed through REAL adapter-core 0.2.9
 * `buildRunTaskMetadata` so hop 2 is proven from production-shaped context, not a
 * synthetic one.
 */
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveEmbeddedPostgresDescribe } from "./helpers/embedded-postgres-gate.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY } from "../services/phantom-run-metadata.js";
import { runningProcesses } from "../adapters/index.ts";

type AdapterInvocation = { runId: string; context: Record<string, unknown> };

const adapterInvocations = vi.hoisted(() => [] as AdapterInvocation[]);
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (input: { runId: string; context: Record<string, unknown> }) => {
    adapterInvocations.push({ runId: input.runId, context: { ...input.context } });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Identity dispatch wiring test run.",
      provider: "test",
      model: "test-model",
    };
  }),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const describeEmbeddedPostgres = await resolveEmbeddedPostgresDescribe(
  "agent-git-identity dispatch wiring",
);

const HERE = path.dirname(fileURLToPath(import.meta.url));

function resolveAdapterCoreGoalJs(): { goalJs: string; version: string } {
  const override = process.env.PAPERCLIP_ADAPTER_CORE_GOAL?.trim();
  if (override) {
    accessSync(override, fsConstants.R_OK);
    const pkgPath = path.join(path.dirname(override), "..", "package.json");
    return {
      goalJs: override,
      version: JSON.parse(readFileSync(pkgPath, "utf8")).version as string,
    };
  }
  const pluginRoot = path.join(
    homedir(),
    ".paperclip",
    "adapter-plugins",
    "node_modules",
    "@phantomagent",
    "adapter-core",
  );
  const candidates = [
    pluginRoot,
    path.join(HERE, "..", "..", "node_modules", "@phantomagent", "adapter-core"),
  ];
  for (const root of candidates) {
    try {
      accessSync(root, fsConstants.R_OK);
      const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
        .version as string;
      const goalJs = path.join(root, "dist", "goal.js");
      accessSync(goalJs, fsConstants.R_OK);
      return { goalJs, version };
    } catch {
      // try next
    }
  }
  // ESM resolve (import-only exports)
  const entryJs = fileURLToPath(import.meta.resolve("@phantomagent/adapter-core"));
  const root = path.join(path.dirname(entryJs), "..");
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version as string;
  return { goalJs: path.join(root, "dist", "goal.js"), version };
}

describeEmbeddedPostgres("heartbeat dispatch attaches agent git identity", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-identity-dispatch-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  }, 60_000);

  afterEach(async () => {
    adapterInvocations.length = 0;
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // Quiesce background writes, then drop FK children before parents. Prefer
    // company-scoped deletes so a stray follow-up wake cannot leave orphans that
    // poison the next case (we only have one case today, but the pattern matches
    // heartbeat-user-model-dispatch).
    let idlePolls = 0;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const activeRuns = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "running"));
      if (activeRuns.length === 0) {
        idlePolls += 1;
        if (idlePolls >= 8) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    // Embedded DB is torn down in afterAll — skip brittle multi-table truncate.
    // Leaving rows is fine: company UUIDs are unique per test.
  });

  async function waitForRun(runId: string) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      const row = rows[0];
      if (row && (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")) {
        return row;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`run ${runId} did not reach a terminal status`);
  }

  it("attaches *@agents.proxy.local onto the adapter context and adapter-core metadata", async () => {
    const companyId = randomUUID();
    const subjectUserId = `subject-${randomUUID()}`;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const agentName = "Software Engineer";

    await db.insert(companies).values({
      id: companyId,
      name: "Identity Dispatch Co",
      issuePrefix: `I${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: subjectUserId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: subjectUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: agentName,
      role: "engineer",
      status: "active",
      // Identity attach is gated on isPhantomAgentAdapter — local adapters never
      // reach the worker git config path this lane exists to protect.
      adapterType: "cursor_phantom_agent",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Prove agent git identity on dispatch",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: subjectUserId,
      responsibleUserId: subjectUserId,
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    expect(run).not.toBeNull();
    const completed = await waitForRun(run!.id);
    expect(completed?.status).toBe("succeeded");

    const invocations = adapterInvocations.filter((entry) => entry.runId === run!.id);
    expect(invocations).toHaveLength(1);
    const context = invocations[0]!.context;

    const attached = context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY] as
      | { name?: string; email?: string }
      | undefined;
    expect(attached).toBeDefined();
    expect(attached?.name).toBe(agentName);
    // Domain is env-overridable (vitest uses agents.paperclip-vitest.invalid);
    // the standing claim is synthetic local-part + agent uuid, not a specific TLD.
    expect(attached?.email).toMatch(/^[^@]+@agents\./);
    expect(attached?.email).toContain(`+${agentId}@`);

    // Hop 2 from the live context — not a hand-built unit fixture.
    const { goalJs, version } = resolveAdapterCoreGoalJs();
    expect(version).toBe("0.2.9");
    const mod = await import(pathToFileURL(goalJs).href);
    expect(typeof mod.buildRunTaskMetadata).toBe("function");
    const metadata = mod.buildRunTaskMetadata({
      runId: run!.id,
      agent: { id: agentId, companyId, name: agentName },
      context,
      config: { applicationClientId: randomUUID() },
    }) as Record<string, unknown>;
    expect(metadata.agentGitIdentity).toEqual(attached);

    // Guard: package is real, not an in-test double.
    expect(goalJs).toContain(`${path.sep}@phantomagent${path.sep}adapter-core${path.sep}`);
    const require = createRequire(path.join(path.dirname(goalJs), "..", "package.json"));
    expect((require("./package.json") as { version: string }).version).toBe("0.2.9");
  });
});
