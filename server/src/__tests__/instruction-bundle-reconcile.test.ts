import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { agents, type Db } from "@paperclipai/db";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../middleware/logger.js", () => ({ logger: loggerMock }));

const {
  planInstructionFileWrite,
  reconcileAgentInstructionBundle,
  reconcileInstructionBundlesOnStartup,
  resolveInstructionReconcileMode,
  upgradeInstructionFile,
} = await import("../services/instruction-bundle-reconcile.js");
const { agentInstructionsService } = await import("../services/agent-instructions.js");
const { loadDefaultAgentInstructionsBundle } = await import("../services/default-agent-instructions.js");
const { classifyInstructionFile } = await import("../services/instruction-bundle-classifier.js");
const { currentCanonicalVersion, sha256OfContent } = await import("../services/instruction-canonical-versions.js");
const { applyInstructionProvenanceStamps, parseInstructionProvenance } = await import("../services/instruction-provenance.js");

/**
 * The seam under test is the reconcile's real decision path, so the filesystem
 * is real (a temporary instance root), the manifest is real, the classifier is
 * real and the canonical assets are the ones this build ships. Only the
 * database is stubbed, because a Postgres row is a dependency's input rather
 * than the behavior in question.
 *
 * Every branch has a negative case: a customized file, a newer branch-only
 * file, an unknown file and the flag being off must all come out of a full
 * sweep byte-identical.
 */
const FIXTURES = fileURLToPath(new URL("./fixtures/instruction-canonical/", import.meta.url));

type CapturedUpdate = { values: Record<string, unknown>; where: SQL | undefined };

const dialect = new PgDialect();

function makeDb(rows: unknown[], updates: CapturedUpdate[]): Db {
  return {
    select: () => ({ from: async () => rows }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where?: SQL) => {
          updates.push({ values, where });
          return [];
        },
      }),
    }),
  } as unknown as Db;
}

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";

describe("instruction bundle reconcile", () => {
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const originalMode = process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
  const cleanup = new Set<string>();
  let agentSeq = 0;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const [key, value] of [
      ["PAPERCLIP_HOME", originalHome],
      ["PAPERCLIP_INSTANCE_ID", originalInstanceId],
      ["PAPERCLIP_INSTRUCTION_RECONCILE_MODE", originalMode],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([...cleanup].map(async (dir) => {
      await fs.rm(dir, { recursive: true, force: true });
      cleanup.delete(dir);
    }));
  });

  async function useTempInstanceRoot(): Promise<void> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-reconcile-home-"));
    cleanup.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";
  }

  /** A real materialized proxy bundle whose SOUL.md holds `soulContent`. */
  async function seedAgent(soulContent?: string) {
    agentSeq += 1;
    const id = `33333333-3333-4333-8333-${String(agentSeq).padStart(12, "0")}`;
    const base = { id, companyId: COMPANY_ID, name: `Proxy ${agentSeq}`, adapterConfig: {} };
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const materialized = await agentInstructionsService().materializeManagedBundle(base, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
    });
    const root = materialized.bundle.managedRootPath;
    if (soulContent !== undefined) {
      await fs.writeFile(path.join(root, "SOUL.md"), soulContent, "utf8");
    }
    return {
      agent: {
        ...base,
        role: "ceo",
        adapterConfig: materialized.adapterConfig,
        instructionsProvenance: null as unknown,
      },
      root,
      soulPath: path.join(root, "SOUL.md"),
    };
  }

  async function fixture(name: string): Promise<string> {
    return fs.readFile(path.join(FIXTURES, name), "utf8");
  }

  // ── the flag ───────────────────────────────────────────────────────────────
  it("defaults to off and only recognises the two explicit modes", () => {
    expect(resolveInstructionReconcileMode(undefined)).toBe("off");
    expect(resolveInstructionReconcileMode("")).toBe("off");
    expect(resolveInstructionReconcileMode("off")).toBe("off");
    expect(resolveInstructionReconcileMode("true")).toBe("off");
    expect(resolveInstructionReconcileMode("1")).toBe("off");
    expect(resolveInstructionReconcileMode("ENFORCED")).toBe("off");
    expect(resolveInstructionReconcileMode(" Observe ")).toBe("observe");
    expect(resolveInstructionReconcileMode("ENFORCE")).toBe("enforce");
  });

  it("reads the mode from the environment with off as the shipped default", async () => {
    delete process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
    expect(resolveInstructionReconcileMode()).toBe("off");
  });

  // ── negative: the flag being off does nothing ──────────────────────────────
  it("writes nothing and reads no agents when the flag is off", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const seeded = await seedAgent(v13);
    const before = await fs.stat(seeded.soulPath);

    const updates: CapturedUpdate[] = [];
    let selected = false;
    const db = {
      select: () => ({ from: async () => { selected = true; return [seeded.agent]; } }),
      update: () => ({ set: () => ({ where: async () => { updates.push({ values: {}, where: undefined }); return []; } }) }),
    } as unknown as Db;

    const summary = await reconcileInstructionBundlesOnStartup(db, "off");

    expect(summary.mode).toBe("off");
    expect(summary.scanned).toBe(0);
    expect(selected).toBe(false);
    expect(updates).toHaveLength(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v13);
    expect((await fs.stat(seeded.soulPath)).mtimeMs).toBe(before.mtimeMs);
  });

  // ── negative: the single-agent entry point defaults to off ────────────────
  it("writes nothing from the per-agent entry point when the environment is unset", async () => {
    // This is the entry point ensureFacilitatorInstructionBundle calls on every
    // room touch, so its default has to be inert on its own, not only because
    // the caller happens to guard it.
    await useTempInstanceRoot();
    delete process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
    const v13 = await fixture("proxy-soul-v13.md");
    const seeded = await seedAgent(v13);
    const updates: CapturedUpdate[] = [];

    const result = await reconcileAgentInstructionBundle(makeDb([], updates), seeded.agent);

    expect(result.unresolvableReason).toBe("reconcile mode is off");
    expect(result.decisions).toEqual([]);
    expect(updates).toHaveLength(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v13);
  });

  it("takes the mode from the environment when the caller passes none", async () => {
    await useTempInstanceRoot();
    process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE = "enforce";
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(await fixture("proxy-soul-v13.md"));
    const updates: CapturedUpdate[] = [];

    const result = await reconcileAgentInstructionBundle(makeDb([], updates), seeded.agent);

    expect(result.decisions.find((decision) => decision.filePath === "SOUL.md")?.outcome).toBe("upgraded");
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);
  });

  // ── negative: observe writes nothing ───────────────────────────────────────
  it("writes zero bytes and zero rows in observe mode", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const seeded = await seedAgent(v13);
    const before = await fs.stat(seeded.soulPath);
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "observe");

    expect(summary.wouldUpgrade).toBe(1);
    expect(summary.upgraded).toBe(0);
    expect(updates).toHaveLength(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v13);
    expect((await fs.stat(seeded.soulPath)).mtimeMs).toBe(before.mtimeMs);
  });

  // ── enforce: the one thing it may do ───────────────────────────────────────
  it("upgrades an earlier shipped version to the current canonical and records it", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(v13);
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");

    expect(summary.upgraded).toBe(1);
    expect(summary.upgradedAgentIds).toEqual([seeded.agent.id]);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);

    expect(updates).toHaveLength(1);
    const rendered = dialect.sqlToQuery(updates[0]!.where!);
    expect(rendered.params).toContain(seeded.agent.id);
    const provenance = parseInstructionProvenance(updates[0]!.values.instructionsProvenance);
    expect(provenance.files["SOUL.md"]!.canonicalVersion).toBe(currentCanonicalVersion("proxy/SOUL.md")!.version);
    expect(provenance.files["SOUL.md"]!.origin).toBe("reconcile");
    expect(provenance.files["SOUL.md"]!.sha256).toBe(sha256OfContent(canonical));
  });

  it("is idempotent: a second enforce sweep writes nothing", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("proxy-soul-v13.md"));
    const updates: CapturedUpdate[] = [];

    await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");
    const afterFirst = await fs.stat(seeded.soulPath);
    const second = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");

    expect(second.upgraded).toBe(0);
    expect(second.upToDate).toBeGreaterThan(0);
    expect(updates).toHaveLength(1);
    expect((await fs.stat(seeded.soulPath)).mtimeMs).toBe(afterFirst.mtimeMs);
  });

  // ── negative: never downgrade ──────────────────────────────────────────────
  it("preserves the larger branch-only version byte for byte through enforce", async () => {
    await useTempInstanceRoot();
    const v15 = await fixture("proxy-soul-v15.md");
    const seeded = await seedAgent(v15);
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");

    expect(summary.preservedDivergent).toBe(1);
    expect(summary.upgraded).toBe(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v15);
    expect(updates).toHaveLength(0);
    expect(summary.needsAttentionAgentIds).toEqual([seeded.agent.id]);
  });

  // ── negative: never overwrite unknown ──────────────────────────────────────
  it("preserves an unknown file byte for byte through enforce", async () => {
    await useTempInstanceRoot();
    const hosted = "# Proxy\n\nA short frozen persona nobody shipped.\n";
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");

    expect(summary.preservedUnknown).toBe(1);
    expect(summary.upgraded).toBe(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(updates).toHaveLength(0);
  });

  // ── negative: never overwrite customized ───────────────────────────────────
  it("preserves a customized file byte for byte through enforce", async () => {
    await useTempInstanceRoot();
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const edited = `${canonical}\n\n## House rules\n\n- Always greet in French.\n`;
    const seeded = await seedAgent(edited);
    seeded.agent.instructionsProvenance = applyInstructionProvenanceStamps(null, [{
      filePath: "SOUL.md",
      assetPath: "proxy/SOUL.md",
      content: canonical,
      origin: "seed",
    }]);
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], updates), "enforce");

    expect(summary.preservedCustomized).toBe(1);
    expect(summary.upgraded).toBe(0);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(edited);
    expect(updates).toHaveLength(0);
  });

  // ── negative: the overlay and the agent's own files ────────────────────────
  it("leaves the tenant overlay and agent-authored files untouched", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("proxy-soul-v13.md"));
    await fs.mkdir(path.join(seeded.root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(seeded.root, "overlay", "SOUL.md"), "TENANT_MARKER_KEPT", "utf8");
    await fs.writeFile(path.join(seeded.root, "HEARTBEAT_LOG.md"), "AGENT_WROTE_THIS", "utf8");

    await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], []), "enforce");

    expect(await fs.readFile(path.join(seeded.root, "overlay", "SOUL.md"), "utf8")).toBe("TENANT_MARKER_KEPT");
    expect(await fs.readFile(path.join(seeded.root, "HEARTBEAT_LOG.md"), "utf8")).toBe("AGENT_WROTE_THIS");
  });

  it("refuses outright when handed an overlay path, even with a reconcilable verdict", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(v13);
    const result = classifyInstructionFile({ assetPath: "proxy/SOUL.md", liveContent: v13, record: null });

    expect(planInstructionFileWrite({ mode: "enforce", filePath: "overlay/SOUL.md", result }).write).toBe(false);
    await expect(upgradeInstructionFile({
      mode: "enforce",
      absolutePath: seeded.soulPath,
      filePath: "overlay/SOUL.md",
      result,
      canonicalContent: canonical,
    })).rejects.toThrow(/refusing to write/);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v13);
  });

  it("refuses outright when the content does not hash to the authorized version", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const seeded = await seedAgent(v13);
    const result = classifyInstructionFile({ assetPath: "proxy/SOUL.md", liveContent: v13, record: null });

    await expect(upgradeInstructionFile({
      mode: "enforce",
      absolutePath: seeded.soulPath,
      filePath: "SOUL.md",
      result,
      canonicalContent: "not the canonical bytes",
    })).rejects.toThrow(/does not hash to/);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v13);
  });

  it("refuses outright when the classification is not reconcilable", async () => {
    await useTempInstanceRoot();
    const v15 = await fixture("proxy-soul-v15.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(v15);
    const result = classifyInstructionFile({ assetPath: "proxy/SOUL.md", liveContent: v15, record: null });

    await expect(upgradeInstructionFile({
      mode: "enforce",
      absolutePath: seeded.soulPath,
      filePath: "SOUL.md",
      result,
      canonicalContent: canonical,
    })).rejects.toThrow(/refusing to write/);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v15);
  });

  // ── negative: concurrent write ─────────────────────────────────────────────
  it("abandons the write when the file changed between classification and rename", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(v13);
    // Classify against v13, then let a board actor save an edit before the write.
    const result = classifyInstructionFile({ assetPath: "proxy/SOUL.md", liveContent: v13, record: null });
    const raceWinner = "SAVED_BY_A_BOARD_ACTOR_MID_SWEEP";
    await fs.writeFile(seeded.soulPath, raceWinner, "utf8");

    const outcome = await upgradeInstructionFile({
      mode: "enforce",
      absolutePath: seeded.soulPath,
      filePath: "SOUL.md",
      result,
      canonicalContent: canonical,
    });

    expect(outcome).toBe("raced");
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(raceWinner);
    expect((await fs.readdir(seeded.root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("leaves no temporary files behind after a successful upgrade", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("proxy-soul-v13.md"));
    await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], []), "enforce");
    expect((await fs.readdir(seeded.root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  // ── sweep robustness ───────────────────────────────────────────────────────
  it("counts a mixed fleet correctly and never stops on one bad agent", async () => {
    await useTempInstanceRoot();
    const stale = await seedAgent(await fixture("proxy-soul-v13.md"));
    const divergent = await seedAgent(await fixture("proxy-soul-v15.md"));
    const unknown = await seedAgent("# nobody shipped this\n");
    const current = await seedAgent();
    const unmanaged = {
      id: "44444444-4444-4444-8444-444444444444",
      companyId: COMPANY_ID,
      name: "External",
      role: "general",
      adapterConfig: { instructionsBundleMode: "external", instructionsRootPath: "/nonexistent/root" },
      instructionsProvenance: null,
    };
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileInstructionBundlesOnStartup(
      makeDb([stale.agent, divergent.agent, unknown.agent, current.agent, unmanaged], updates),
      "enforce",
    );

    expect(summary.scanned).toBe(5);
    expect(summary.unresolvable).toBe(1);
    expect(summary.upgraded).toBe(1);
    expect(summary.preservedDivergent).toBe(1);
    expect(summary.preservedUnknown).toBe(1);
    expect(summary.failed).toBe(0);
    // Only the stale agent's SOUL.md moved; the other three are untouched.
    expect(await fs.readFile(divergent.soulPath, "utf8")).toBe(await fixture("proxy-soul-v15.md"));
    expect(await fs.readFile(unknown.soulPath, "utf8")).toBe("# nobody shipped this\n");
    expect(updates).toHaveLength(1);
  });

  it("does not fail the sweep when the provenance write throws", async () => {
    await useTempInstanceRoot();
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(await fixture("proxy-soul-v13.md"));
    const db = {
      select: () => ({ from: async () => [seeded.agent] }),
      update: () => ({ set: () => ({ where: async () => { throw new Error("db down"); } }) }),
    } as unknown as Db;

    const summary = await reconcileInstructionBundlesOnStartup(db, "enforce");

    expect(summary.upgraded).toBe(1);
    expect(summary.failed).toBe(0);
    // The file is already correct; only the record is missing.
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);
  });

  it("counts a missing canonical file as absent and never creates it", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent();
    await fs.rm(seeded.soulPath, { force: true });

    const summary = await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], []), "enforce");

    expect(summary.absent).toBe(1);
    await expect(fs.stat(seeded.soulPath)).rejects.toThrow();
  });

  it("logs a decision for every file, no-ops included", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent();

    await reconcileInstructionBundlesOnStartup(makeDb([seeded.agent], []), "observe");

    const decisions = loggerMock.debug.mock.calls.filter(
      (call) => call[1] === "instruction bundle reconcile decision",
    );
    expect(decisions).toHaveLength(4);
    expect(decisions.map((call) => (call[0] as { filePath: string }).filePath).sort())
      .toEqual(["AGENTS.md", "HEARTBEAT.md", "SOUL.md", "TOOLS.md"]);
    for (const call of decisions) {
      expect((call[0] as { outcome: string }).outcome).toBe("up_to_date");
    }
  });

  it("scopes every provenance update to a single agent row", async () => {
    await useTempInstanceRoot();
    const a = await seedAgent(await fixture("proxy-soul-v13.md"));
    const b = await seedAgent(await fixture("proxy-soul-v13.md"));
    const updates: CapturedUpdate[] = [];

    await reconcileInstructionBundlesOnStartup(makeDb([a.agent, b.agent], updates), "enforce");

    expect(updates).toHaveLength(2);
    for (const [index, update] of updates.entries()) {
      const rendered = dialect.sqlToQuery(update.where!);
      expect(rendered.sql).toBe(dialect.sqlToQuery(eq(agents.id, "x")).sql);
      expect(rendered.params).toEqual([index === 0 ? a.agent.id : b.agent.id]);
    }
  });
});
