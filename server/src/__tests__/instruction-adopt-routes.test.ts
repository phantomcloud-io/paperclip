import express from "express";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";

/**
 * The adopt route's own seam is authorization plus wiring, so the adopt service
 * underneath is REAL here: a real temporary instance root, a real materialized
 * bundle, the real manifest. Only the agent row lookup and the activity log are
 * stubbed, because those are the route's dependencies rather than its behavior.
 *
 * The negative that matters most is the 403: an agent token must never be able
 * to rewrite its own persona. Note precisely what it defends. Removing the
 * `assertCanManageInstructionsPath` call from the adopt route fails it, which
 * is the mistake worth catching. Removing the `req.actor.type !== "board"`
 * check INSIDE that helper does not, because `assertBoardCanManageAgentsForCompany`
 * asserts board a moment later; that inner check is defended twice over, by
 * this test and by the existing instructions PUT coverage.
 */
const FIXTURES = fileURLToPath(new URL("./fixtures/instruction-canonical/", import.meta.url));

// These cases boot express, load the whole agents route graph and touch a real
// filesystem, which lands around 2.4s against the 5,000ms default and has gone
// spuriously red under parallel load. The headroom is about scheduling noise,
// not about anything here being slow enough to be interesting.
vi.setConfig({ testTimeout: 30_000 });

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  resolveByReference: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  getBundle: vi.fn(),
  readFile: vi.fn(),
  updateBundle: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  exportFiles: vi.fn(),
  ensureManagedBundle: vi.fn(),
  materializeManagedBundle: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  resolveAdapterConfigForRuntime: vi.fn(),
  normalizeAdapterConfigForPersistence: vi.fn(
    async (_companyId: string, config: Record<string, unknown>) => config,
  ),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockSyncInstructionsBundleConfigFromFilePath = vi.hoisted(() => vi.fn());
const mockFindServerAdapter = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => ({}),
    companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
    budgetService: () => ({}),
    environmentService: () => ({ getById: vi.fn() }),
    heartbeatService: () => ({}),
    issueApprovalService: () => ({}),
    issueService: () => ({}),
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../services/secrets.js", () => ({ secretService: () => mockSecretService }));
  vi.doMock("../services/environments.js", () => ({ environmentService: () => ({ getById: vi.fn() }) }));
  vi.doMock("../adapters/index.js", () => ({
    findServerAdapter: mockFindServerAdapter,
    listAdapterModels: vi.fn(),
  }));
}

type CapturedUpdate = { values: Record<string, unknown>; where: SQL | undefined };

const AGENT_ID = "66666666-6666-4666-8666-666666666666";
const COMPANY_ID = "company-1";

const TENANT_OVERLAY = "Never volunteer internal task or ticket codes (issue identifiers, UUIDs) "
  + "unless I explicitly ask for them. Speak in outcomes and plain labels.\n";

describe("agent instructions adopt route", () => {
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const cleanup = new Set<string>();
  const updates: CapturedUpdate[] = [];

  const db = {
    select: () => ({ from: async () => [] }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where?: SQL) => {
          updates.push({ values, where });
          return [];
        },
      }),
    }),
  };

  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    updates.length = 0;
    mockFindServerAdapter.mockImplementation((type: string) => ({ type }));
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });

    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-adopt-route-home-"));
    cleanup.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["PAPERCLIP_HOME", originalHome],
      ["PAPERCLIP_INSTANCE_ID", originalInstanceId],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([...cleanup].map(async (dir) => {
      await removeTree(dir);
      cleanup.delete(dir);
    }));
  });

  /**
   * Best effort: the route graph creates directories under the instance root
   * lazily, so a recursive remove can race a concurrent create and raise
   * ENOTEMPTY. A temp directory that outlives the run is not worth failing a
   * test over, and nothing here asserts on cleanup.
   */
  async function removeTree(dir: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  /** Materialize a real proxy bundle and point the stubbed agent row at it. */
  async function seedHostedProxy(soulContent: string) {
    const [{ agentInstructionsService }, { loadDefaultAgentInstructionsBundle }] = await Promise.all([
      vi.importActual<typeof import("../services/agent-instructions.js")>("../services/agent-instructions.js"),
      vi.importActual<typeof import("../services/default-agent-instructions.js")>(
        "../services/default-agent-instructions.js",
      ),
    ]);
    const base = { id: AGENT_ID, companyId: COMPANY_ID, name: "Proxy", adapterConfig: {} };
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const materialized = await agentInstructionsService().materializeManagedBundle(base, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
    });
    const root = materialized.bundle.managedRootPath;
    await fs.writeFile(path.join(root, "SOUL.md"), soulContent, "utf8");

    const agent = {
      ...base,
      role: "ceo",
      title: "Proxy",
      status: "active",
      reportsTo: null,
      capabilities: null,
      adapterType: "codex_local",
      adapterConfig: materialized.adapterConfig,
      runtimeConfig: {},
      defaultEnvironmentId: null,
      permissions: null,
      instructionsProvenance: null,
      updatedAt: new Date(),
    };
    mockAgentService.getById.mockResolvedValue(agent);
    return { agent, root, soulPath: path.join(root, "SOUL.md"), overlayPath: path.join(root, "overlay", "SOUL.md") };
  }

  async function createApp(actorType: "board" | "agent") {
    const [{ agentRoutes }, { errorHandler }] = await Promise.all([
      vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    ]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actorType === "board"
        ? {
          type: "board",
          userId: "local-board",
          companyIds: [COMPANY_ID],
          source: "local_implicit",
          isInstanceAdmin: false,
        }
        : { type: "agent", agentId: AGENT_ID, companyId: COMPANY_ID, scope: "standard" };
      next();
    });
    app.use("/api", agentRoutes(db as any));
    app.use(errorHandler);
    return app;
  }

  async function post(app: express.Express, body: Record<string, unknown>) {
    const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
    const server = createServer(app);
    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      return await request(`http://127.0.0.1:${address.port}`)
        .post(`/api/agents/${AGENT_ID}/instructions-bundle/file/adopt-canonical?companyId=${COMPANY_ID}`)
        .send(body);
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    }
  }

  /** Drive the ordinary instructions-bundle file routes, not the adopt route. */
  async function requestFileRoute(
    app: express.Express,
    build: (agent: request.SuperTest<request.Test>, url: string) => request.Test,
  ) {
    const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
    const server = createServer(app);
    try {
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      return await build(
        request(`http://127.0.0.1:${address.port}`),
        `/api/agents/${AGENT_ID}/instructions-bundle/file?companyId=${COMPANY_ID}`,
      );
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    }
  }

  it("adopts for a board actor, records the activity and stamps provenance", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);

    const res = await post(await createApp("board"), {
      path: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.outcome).toBe("adopted");
    expect(res.body.backupPath).toMatch(/^\.backup\/SOUL\.md\./);
    expect(res.body.overlayPath).toBe("overlay/SOUL.md");
    expect(await fs.readFile(path.join(seeded.root, res.body.backupPath), "utf8")).toBe(hosted);
    expect(await fs.readFile(seeded.overlayPath, "utf8")).toBe(TENANT_OVERLAY);
    expect(await fs.readFile(seeded.soulPath, "utf8")).not.toBe(hosted);
    expect(updates).toHaveLength(1);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "agent.instructions_file_adopted",
        entityId: AGENT_ID,
        details: expect.objectContaining({ path: "SOUL.md", backupPath: res.body.backupPath }),
      }),
    );
  });

  // ── negative: an agent token may never adopt its own persona ───────────────
  it("refuses an agent actor with 403 and writes nothing", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);

    const res = await post(await createApp("agent"), { path: "SOUL.md", overlayContent: TENANT_OVERLAY });

    expect(res.status).toBe(403);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(await fs.readFile(seeded.overlayPath, "utf8").catch(() => null)).toBeNull();
    expect(await fs.readdir(path.join(seeded.root, ".backup")).catch(() => [])).toEqual([]);
    expect(updates).toHaveLength(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("previews without writing when dryRun is set", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);

    const res = await post(await createApp("board"), {
      path: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
      dryRun: true,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.outcome).toBe("planned");
    expect(res.body.plan.writes).toHaveLength(3);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(await fs.readdir(path.join(seeded.root, ".backup")).catch(() => [])).toEqual([]);
    expect(updates).toHaveLength(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("writes the backup the preview named when the plan instant is posted back", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);

    const preview = await post(await createApp("board"), { path: "SOUL.md", dryRun: true });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);

    // The route has to thread `at` through for this to hold. Without it both
    // calls take their own instant and the founder authorizes a write from a
    // document naming a backup filename that never exists.
    const real = await post(await createApp("board"), { path: "SOUL.md", at: preview.body.plan.at });

    expect(real.status, JSON.stringify(real.body)).toBe(200);
    expect(real.body.backupPath).toBe(preview.body.plan.backup.path);
    expect(await fs.readFile(path.join(seeded.root, real.body.backupPath), "utf8")).toBe(hosted);
  });

  it("answers a repeated request with 409 and a message, not a crash-shaped 500", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);

    const preview = await post(await createApp("board"), { path: "SOUL.md", dryRun: true });
    const first = await post(await createApp("board"), { path: "SOUL.md", at: preview.body.plan.at });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // The state a `raced` abort leaves behind: backup written, file not
    // replaced. The supervised runbook's obvious next move is to re-run the
    // identical curl.
    await fs.writeFile(seeded.soulPath, hosted, "utf8");

    const repeat = await post(await createApp("board"), { path: "SOUL.md", at: preview.body.plan.at });

    expect(repeat.status, JSON.stringify(repeat.body)).toBe(409);
    expect(repeat.body.error).toMatch(/already exists/);
    expect(repeat.body.error).not.toBe("Internal server error");
    expect(await fs.readFile(path.join(seeded.root, first.body.backupPath), "utf8")).toBe(hosted);
  });

  it("answers a refused real run with 409 and the refusal code", async () => {
    const { loadDefaultAgentInstructionsBundle } = await vi.importActual<
      typeof import("../services/default-agent-instructions.js")
    >("../services/default-agent-instructions.js");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedHostedProxy(canonical);

    const res = await post(await createApp("board"), { path: "SOUL.md" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("already_current");
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);
    expect(updates).toHaveLength(0);
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("refuses to overwrite or delete a backup through the file routes", async () => {
    const hosted = await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8");
    const seeded = await seedHostedProxy(hosted);
    const adopted = await post(await createApp("board"), { path: "SOUL.md" });
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    const backupPath: string = adopted.body.backupPath;

    // The file routes go through the instructions service, which this file
    // stubs for every other case. Point those two methods at the real
    // implementation: the guard under test lives inside them, so stubbing them
    // here would prove only that the route calls something.
    const { agentInstructionsService } = await vi.importActual<
      typeof import("../services/agent-instructions.js")
    >("../services/agent-instructions.js");
    mockAgentInstructionsService.writeFile.mockImplementation(
      async (agent: never, filePath: never, content: never, options: never) =>
        agentInstructionsService().writeFile(agent, filePath, content, options),
    );
    mockAgentInstructionsService.deleteFile.mockImplementation(
      async (agent: never, filePath: never) => agentInstructionsService().deleteFile(agent, filePath),
    );

    // Same board gate as adopt, so being an authorized operator is exactly the
    // position from which the only copy of the pre-adopt bytes was reachable.
    const put = await requestFileRoute(await createApp("board"), (agent, url) => agent
      .put(url)
      .send({ path: backupPath, content: "clobbered" }));
    const del = await requestFileRoute(await createApp("board"), (agent, url) => agent
      .delete(`${url}&path=${encodeURIComponent(backupPath)}`));

    expect(put.status).toBe(422);
    expect(del.status).toBe(422);
    expect(await fs.readFile(path.join(seeded.root, backupPath), "utf8")).toBe(hosted);
  });

  it("answers an unknown bundle file with 422", async () => {
    await seedHostedProxy(await fs.readFile(path.join(FIXTURES, "hosted-proxy-soul-488dc2e5.md"), "utf8"));

    const res = await post(await createApp("board"), { path: "overlay/SOUL.md" });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe("not_canonical");
  });
});
