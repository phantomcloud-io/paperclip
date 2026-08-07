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
  INSTRUCTION_BACKUP_DIRECTORY,
  adoptInstructionFile,
  instructionBackupPathFor,
  planInstructionFileAdoption,
} = await import("../services/instruction-adopt.js");
const { agentInstructionsService } = await import("../services/agent-instructions.js");
const { loadDefaultAgentInstructionsBundle } = await import("../services/default-agent-instructions.js");
const { reconcileInstructionBundlesOnStartup } = await import("../services/instruction-bundle-reconcile.js");
const { currentCanonicalVersion, sha256OfContent } = await import("../services/instruction-canonical-versions.js");
const { parseInstructionProvenance } = await import("../services/instruction-provenance.js");

/**
 * Adopt is the one write in this program that can destroy content the product
 * cannot reproduce, so the seam under test is its REAL decision path: a real
 * temporary instance root, real materialized bundles, the real manifest, the
 * real classifier and the canonical assets this build actually ships. Only the
 * database is stubbed, matching the sibling reconcile suite, because a Postgres
 * row is a dependency's input rather than the behavior in question.
 *
 * Every guard has a negative case that fails if the guard is deleted: the
 * backup, the downgrade refusal, the overlay protection, the second adopt and
 * the board-actor authorization.
 */
const FIXTURES = fileURLToPath(new URL("./fixtures/instruction-canonical/", import.meta.url));

/**
 * The verbatim bytes hosted Proxy `2fe65f67-cb45-422e-ba09-bafad2993f3b` runs
 * today: `proxy-soul@v2` plus three hand-added lines, matching no manifest
 * entry, which is what makes it `unknown_provenance` and unreachable by the
 * reconcile. Using the real file rather than arbitrary text is what makes this
 * suite a rehearsal of the supervised hosted run instead of an analogy.
 */
const HOSTED_SOUL_SHA256 = "488dc2e5933558565d711eb40b32528cdd7ade9e67b9cc12c0fb03f12f0f123f";
const HOSTED_SOUL_BYTES = 2802;

/** The one hosted line the evidence packet found uncovered by canonical. */
const TENANT_OVERLAY = "Never volunteer internal task or ticket codes (issue identifiers, UUIDs) "
  + "unless I explicitly ask for them. Speak in outcomes and plain labels.\n";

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

const COMPANY_ID = "44444444-4444-4444-8444-444444444444";

describe("operator instruction adopt", () => {
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const originalMode = process.env.PAPERCLIP_INSTRUCTION_RECONCILE_MODE;
  const cleanup = new Set<string>();
  let agentSeq = 0;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const [key, value] of [
      ["PAPERCLIP_HOME", originalHome],
      ["PAPERCLIP_INSTANCE_ID", originalInstanceId],
      ["PAPERCLIP_INSTRUCTION_RECONCILE_MODE", originalMode],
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

  async function useTempInstanceRoot(): Promise<void> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-adopt-home-"));
    cleanup.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";
  }

  async function fixture(name: string): Promise<string> {
    return fs.readFile(path.join(FIXTURES, name), "utf8");
  }

  /** A real materialized proxy bundle whose SOUL.md holds `soulContent`. */
  async function seedAgent(soulContent?: string) {
    agentSeq += 1;
    const id = `55555555-5555-4555-8555-${String(agentSeq).padStart(12, "0")}`;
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
      overlayPath: path.join(root, "overlay", "SOUL.md"),
      backupDir: path.join(root, INSTRUCTION_BACKUP_DIRECTORY),
    };
  }

  async function listBackups(backupDir: string): Promise<string[]> {
    return fs.readdir(backupDir).catch(() => [] as string[]);
  }

  // ── the preview ────────────────────────────────────────────────────────────
  it("previews every write without touching disk or database", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const before = await fs.stat(seeded.soulPath);
    const updates: CapturedUpdate[] = [];

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
      dryRun: true,
      now: new Date("2026-08-07T09:15:00.000Z"),
    });

    expect(result.outcome).toBe("planned");
    expect(result.dryRun).toBe(true);
    expect(result.plan.adoptable).toBe(true);
    expect(result.plan.classification).toBe("unknown_provenance");
    expect(result.plan.from).toEqual({ version: null, sha256: HOSTED_SOUL_SHA256, bytes: HOSTED_SOUL_BYTES });
    expect(result.plan.to).toEqual({
      version: currentCanonicalVersion("proxy/SOUL.md")!.version,
      sha256: currentCanonicalVersion("proxy/SOUL.md")!.sha256,
      bytes: currentCanonicalVersion("proxy/SOUL.md")!.bytes,
    });
    expect(result.plan.backup).toEqual({
      path: ".backup/SOUL.md.2026-08-07T09-15-00-000Z",
      bytes: HOSTED_SOUL_BYTES,
    });
    expect(result.plan.overlay).toEqual({
      path: "overlay/SOUL.md",
      bytes: Buffer.byteLength(TENANT_OVERLAY, "utf8"),
      exists: false,
    });
    expect(result.plan.writes).toEqual([
      ".backup/SOUL.md.2026-08-07T09-15-00-000Z",
      "overlay/SOUL.md",
      "SOUL.md",
    ]);

    // Nothing written: not the file, not the backup, not the overlay, not a row.
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect((await fs.stat(seeded.soulPath)).mtimeMs).toBe(before.mtimeMs);
    expect(await listBackups(seeded.backupDir)).toEqual([]);
    expect(await fs.readFile(seeded.overlayPath, "utf8").catch(() => null)).toBeNull();
    expect(updates).toHaveLength(0);
    expect(result.backupPath).toBeNull();
    expect(result.overlayPath).toBeNull();
  });

  it("reports the refusal in the preview instead of failing it", async () => {
    await useTempInstanceRoot();
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(canonical);

    const result = await adoptInstructionFile(makeDb([], []), seeded.agent, {
      filePath: "SOUL.md",
      dryRun: true,
    });

    expect(result.outcome).toBe("refused");
    expect(result.plan.adoptable).toBe(false);
    expect(result.plan.refusal?.code).toBe("already_current");
    expect(result.plan.writes).toEqual([]);
  });

  // ── the hosted case, end to end ────────────────────────────────────────────
  it("adopts the hosted unknown-provenance persona and preserves its exact bytes", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];

    const preAdoptMtime = (await fs.stat(seeded.soulPath)).mtime.toISOString();

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
      now: new Date("2026-08-07T09:15:00.000Z"),
    });

    expect(result.outcome).toBe("adopted");
    expect(result.backupPath).toBe(".backup/SOUL.md.2026-08-07T09-15-00-000Z");
    expect(result.overlayPath).toBe("overlay/SOUL.md");

    // The pre-adopt bytes survive, exactly.
    const backed = await fs.readFile(path.join(seeded.root, result.backupPath!), "utf8");
    expect(sha256OfContent(backed)).toBe(HOSTED_SOUL_SHA256);
    expect(Buffer.byteLength(backed, "utf8")).toBe(HOSTED_SOUL_BYTES);

    // The product-owned file moved to the version this build ships.
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);
    // The tenant line moved to the overlay, byte for byte.
    expect(await fs.readFile(seeded.overlayPath, "utf8")).toBe(TENANT_OVERLAY);
    // No temporary files left behind.
    expect((await fs.readdir(seeded.root)).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);

    expect(updates).toHaveLength(1);
    expect(dialect.sqlToQuery(updates[0]!.where!).params).toEqual([seeded.agent.id]);
    const provenance = parseInstructionProvenance(updates[0]!.values.instructionsProvenance);
    expect(provenance.files["SOUL.md"]).toMatchObject({
      assetPath: "proxy/SOUL.md",
      canonicalVersion: currentCanonicalVersion("proxy/SOUL.md")!.version,
      sha256: sha256OfContent(canonical),
      origin: "adopt",
      // The pre-adopt state stays answerable without reading the backup, and
      // `at` dates the OLD bytes rather than the adopt. Reading the mtime after
      // the replacement would pass every other assertion here while recording
      // the adopt instant, on exactly the agent with no record to fall back to.
      previous: {
        canonicalVersion: null,
        sha256: HOSTED_SOUL_SHA256,
        origin: "unknown",
        at: preAdoptMtime,
      },
    });
    expect(provenance.files["overlay/SOUL.md"]).toMatchObject({
      assetPath: null,
      canonicalVersion: null,
      origin: "adopt",
    });
    expect(result.provenanceRecorded).toBe(true);
  });

  it("names the version it came from when the pre-adopt bytes are recognisable", async () => {
    await useTempInstanceRoot();
    const v13 = await fixture("proxy-soul-v13.md");
    const seeded = await seedAgent(v13);
    const updates: CapturedUpdate[] = [];

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, { filePath: "SOUL.md" });

    expect(result.outcome).toBe("adopted");
    expect(result.plan.classification).toBe("pristine_stale");
    expect(result.plan.from?.version).toBe("proxy-soul@v13");
    const provenance = parseInstructionProvenance(updates[0]!.values.instructionsProvenance);
    expect(provenance.files["SOUL.md"]?.previous).toMatchObject({
      canonicalVersion: "proxy-soul@v13",
      sha256: sha256OfContent(v13),
    });
  });

  // ── negative: the backup is a precondition, not a courtesy ─────────────────
  it("aborts the entire adopt when the backup cannot be written", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    // A regular file where the backup directory must go, so mkdir fails.
    await fs.writeFile(seeded.backupDir, "not a directory", "utf8");
    const updates: CapturedUpdate[] = [];

    await expect(adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    })).rejects.toThrow();

    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(await fs.readFile(seeded.overlayPath, "utf8").catch(() => null)).toBeNull();
    expect(updates).toHaveLength(0);
  });

  it("never overwrites an existing backup of the same instant", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const now = new Date("2026-08-07T09:15:00.000Z");
    await fs.mkdir(seeded.backupDir, { recursive: true });
    await fs.writeFile(
      path.join(seeded.root, instructionBackupPathFor("SOUL.md", now)),
      "an earlier backup",
      "utf8",
    );

    await expect(adoptInstructionFile(makeDb([], []), seeded.agent, {
      filePath: "SOUL.md",
      now,
    })).rejects.toThrow();

    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(
      await fs.readFile(path.join(seeded.root, instructionBackupPathFor("SOUL.md", now)), "utf8"),
    ).toBe("an earlier backup");
  });

  // ── negative: never downgrade ──────────────────────────────────────────────
  it("refuses to write the current version over a newer branch-only version", async () => {
    await useTempInstanceRoot();
    // proxy-soul@v15 is the 13,902 byte variant that only ever existed on
    // origin/fix/execution-integrity, and it is LARGER and NEWER than the
    // version this build ships. Adopting it would be a downgrade dressed as an
    // upgrade, on dozens of already-materialized agents.
    const v15 = await fixture("proxy-soul-v15.md");
    const seeded = await seedAgent(v15);
    const updates: CapturedUpdate[] = [];

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    });

    expect(result.outcome).toBe("refused");
    expect(result.plan.classification).toBe("pristine_divergent");
    expect(result.plan.refusal?.code).toBe("would_downgrade");
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(v15);
    expect(await listBackups(seeded.backupDir)).toEqual([]);
    expect(await fs.readFile(seeded.overlayPath, "utf8").catch(() => null)).toBeNull();
    expect(updates).toHaveLength(0);
  });

  // ── negative: a second adopt is an error, not a silent rewrite ─────────────
  it("refuses a second adopt and leaves exactly one backup", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const canonical = (await loadDefaultAgentInstructionsBundle("proxy"))["SOUL.md"]!;
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];

    const first = await adoptInstructionFile(makeDb([], updates), seeded.agent, { filePath: "SOUL.md" });
    expect(first.outcome).toBe("adopted");

    const adopted = {
      ...seeded.agent,
      instructionsProvenance: updates[0]!.values.instructionsProvenance,
    };
    const second = await adoptInstructionFile(makeDb([], updates), adopted, { filePath: "SOUL.md" });

    expect(second.outcome).toBe("refused");
    expect(second.plan.refusal?.code).toBe("already_current");
    expect(await listBackups(seeded.backupDir)).toHaveLength(1);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(canonical);
    expect(updates).toHaveLength(1);
  });

  // ── negative: the overlay is tenant property, even to adopt ────────────────
  it("leaves an existing overlay untouched when adopting the canonical file", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    await fs.mkdir(path.dirname(seeded.overlayPath), { recursive: true });
    await fs.writeFile(seeded.overlayPath, "tenant text nobody else may write\n", "utf8");

    const result = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md" });

    expect(result.outcome).toBe("adopted");
    expect(await fs.readFile(seeded.overlayPath, "utf8")).toBe("tenant text nobody else may write\n");
  });

  it("refuses the whole operation rather than overwriting an existing overlay", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    await fs.mkdir(path.dirname(seeded.overlayPath), { recursive: true });
    await fs.writeFile(seeded.overlayPath, "tenant text nobody else may write\n", "utf8");
    const updates: CapturedUpdate[] = [];

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    });

    expect(result.outcome).toBe("refused");
    expect(result.plan.refusal?.code).toBe("overlay_exists");
    expect(await fs.readFile(seeded.overlayPath, "utf8")).toBe("tenant text nobody else may write\n");
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(await listBackups(seeded.backupDir)).toEqual([]);
    expect(updates).toHaveLength(0);
  });

  it("refuses to adopt an overlay path as if it were a product-owned file", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("hosted-proxy-soul-488dc2e5.md"));

    const result = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "overlay/SOUL.md" });

    expect(result.outcome).toBe("refused");
    expect(result.plan.refusal?.code).toBe("not_canonical");
  });

  // ── negative: only product-owned bundle files, no traversal ────────────────
  it.each([
    ["../../../etc/passwd"],
    ["NOTES.md"],
    ["subdir/SOUL.md"],
  ])("refuses %s, which is not a product-owned bundle file", async (candidate) => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("hosted-proxy-soul-488dc2e5.md"));

    const result = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: candidate });

    expect(result.outcome).toBe("refused");
    expect(result.plan.refusal?.code).toBe("unknown_bundle_file");
    expect(result.plan.writes).toEqual([]);
  });

  it("refuses when there is no file on disk to preserve", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent();
    await fs.rm(seeded.soulPath);

    const result = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md" });

    expect(result.outcome).toBe("refused");
    expect(result.plan.refusal?.code).toBe("file_absent");
    expect(await fs.readFile(seeded.soulPath, "utf8").catch(() => null)).toBeNull();
  });

  it("refuses when the agent has no managed bundle this action may write", async () => {
    await useTempInstanceRoot();
    const seeded = await seedAgent(await fixture("hosted-proxy-soul-488dc2e5.md"));
    const external = {
      ...seeded.agent,
      adapterConfig: { instructionsBundleMode: "external", instructionsRootPath: "/tmp/somewhere-else" },
    };

    const result = await adoptInstructionFile(makeDb([], []), external, { filePath: "SOUL.md" });

    expect(result.outcome).toBe("refused");
    expect(result.plan.refusal?.code).toBe("no_managed_bundle");
  });

  // ── negative: the write loses to a concurrent edit ─────────────────────────
  it("abandons the replacement when another writer lands between backup and write", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];
    const concurrent = "a board actor saved this mid-operation\n";

    // The filesystem is a dependency, so driving another writer through it is
    // fair; the guard being proven (re-read, re-hash, abandon) stays real. The
    // backup is the operation's first write, so landing the concurrent edit
    // there puts it exactly inside the window the guard exists to close.
    const nodeFs = await import("node:fs");
    const realWriteFile = nodeFs.promises.writeFile;
    vi.spyOn(nodeFs.promises, "writeFile").mockImplementation(async (...args: unknown[]) => {
      const result = await (realWriteFile as (...inner: unknown[]) => Promise<unknown>)(...args);
      if (String(args[0]).includes(INSTRUCTION_BACKUP_DIRECTORY)) {
        await (realWriteFile as (...inner: unknown[]) => Promise<unknown>)(
          seeded.soulPath,
          concurrent,
          "utf8",
        );
      }
      return result as void;
    });

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, { filePath: "SOUL.md" });

    expect(result.outcome).toBe("raced");
    // The other writer's bytes survive: theirs cannot be reproduced, ours are
    // in the repo.
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(concurrent);
    expect(updates).toHaveLength(0);
    // The backup still holds the bytes that were there when the plan was built.
    expect(await fs.readFile(path.join(seeded.root, result.backupPath!), "utf8")).toBe(hosted);
  });

  // ── the backup must stay invisible to the automatic path ──────────────────
  it("leaves a backup that the reconcile never classifies or touches", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];
    const adopted = await adoptInstructionFile(makeDb([], updates), seeded.agent, { filePath: "SOUL.md" });
    const backupAbsolute = path.join(seeded.root, adopted.backupPath!);
    const before = await fs.stat(backupAbsolute);

    const summary = await reconcileInstructionBundlesOnStartup(
      makeDb([{ ...seeded.agent, instructionsProvenance: updates[0]!.values.instructionsProvenance }], []),
      "enforce",
    );

    expect(summary.upgraded).toBe(0);
    expect(await fs.readFile(backupAbsolute, "utf8")).toBe(hosted);
    expect((await fs.stat(backupAbsolute)).mtimeMs).toBe(before.mtimeMs);
  });
  // ── negative: the overlay write refuses rather than replacing ─────────────
  it("aborts rather than replacing an overlay created after the plan was built", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];
    const raced = "an overlay written by someone else mid-operation\n";

    // The plan checks for an overlay, then the backup runs, then the overlay is
    // written: another writer landing in that window must lose to the write's
    // own exclusive-create flag, not merely to the earlier check. Tenant
    // overlay content is the one thing adopt writes that has no backup.
    const nodeFs = await import("node:fs");
    const realWriteFile = nodeFs.promises.writeFile;
    vi.spyOn(nodeFs.promises, "writeFile").mockImplementation(async (...args: unknown[]) => {
      const result = await (realWriteFile as (...inner: unknown[]) => Promise<unknown>)(...args);
      if (String(args[0]).includes(INSTRUCTION_BACKUP_DIRECTORY)) {
        await fs.mkdir(path.dirname(seeded.overlayPath), { recursive: true });
        await (realWriteFile as (...inner: unknown[]) => Promise<unknown>)(
          seeded.overlayPath,
          raced,
          "utf8",
        );
      }
      return result as void;
    });

    await expect(adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    })).rejects.toThrow();

    expect(await fs.readFile(seeded.overlayPath, "utf8")).toBe(raced);
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(updates).toHaveLength(0);
  });

  // ── the backup is an audit artifact, not a bundle file ────────────────────
  it("keeps the backup out of the bundle listing while leaving it readable", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const adopted = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md" });

    const bundle = await agentInstructionsService().getBundle(seeded.agent);
    const exported = await agentInstructionsService().exportFiles(seeded.agent);

    // Absent from the file tree and from a company export, and still readable
    // by explicit path, which is what a restore needs. Enumeration is all this
    // asserts: that it cannot be WRITTEN or DELETED is a separate rule with its
    // own test below, because hiding a file is not protecting it.
    expect(bundle.files.map((file) => file.path)).not.toContain(adopted.backupPath);
    expect(Object.keys(exported.files)).not.toContain(adopted.backupPath);
    expect((await agentInstructionsService().readFile(seeded.agent, adopted.backupPath!)).content)
      .toBe(hosted);
  });

  // ── the backup is read-only, not merely unlisted ──────────────────────────
  it("refuses to overwrite or delete a backup through the ordinary file surface", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const adopted = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md" });
    const backupPath = adopted.backupPath!;
    const instructions = agentInstructionsService();

    // Both of these reach a file by explicit path, so excluding the directory
    // from the listing does not stop them. Left reachable, a cleanup script or
    // an operator tidying the bundle destroys the only copy of the pre-adopt
    // bytes and gets a 200 for it, on a file the UI never showed exists.
    await expect(instructions.writeFile(seeded.agent, backupPath, "clobbered"))
      .rejects.toThrow(/cannot be written/);
    await expect(instructions.deleteFile(seeded.agent, backupPath))
      .rejects.toThrow(/cannot be deleted/);

    expect(await fs.readFile(path.join(seeded.root, backupPath), "utf8")).toBe(hosted);
  });

  it("still refuses when the backup path is dressed up to look like another path", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const adopted = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md" });
    const instructions = agentInstructionsService();

    for (const variant of [
      `./${adopted.backupPath}`,
      `overlay/../${adopted.backupPath}`,
      `${INSTRUCTION_BACKUP_DIRECTORY}//${adopted.backupPath!.split("/")[1]}`,
    ]) {
      // Both operations, not just delete. They normalize at different points,
      // so a guard that checks the raw path stops one and waves the other
      // through, and an overwrite destroys the bytes exactly as a delete does.
      await expect(instructions.deleteFile(seeded.agent, variant)).rejects.toThrow(/cannot be deleted/);
      await expect(instructions.writeFile(seeded.agent, variant, "clobbered"))
        .rejects.toThrow(/cannot be written/);
    }

    expect(await fs.readFile(path.join(seeded.root, adopted.backupPath!), "utf8")).toBe(hosted);
  });

  // ── negative: the backup read-back is what makes "fail closed" true ───────
  it("aborts and leaves no artifact when the backup lands with different bytes", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];

    // A short write is the failure the read-back exists for: the file appears,
    // the write call succeeds, and only comparing the bytes back tells us the
    // preserved copy is truncated. Driven through the filesystem, which is a
    // dependency; the comparison being proven stays real.
    const nodeFs = await import("node:fs");
    const realWriteFile = nodeFs.promises.writeFile;
    vi.spyOn(nodeFs.promises, "writeFile").mockImplementation(async (...args: unknown[]) => {
      const write = realWriteFile as (...inner: unknown[]) => Promise<unknown>;
      if (String(args[0]).includes(INSTRUCTION_BACKUP_DIRECTORY)) {
        return (await write(args[0], String(args[1]).slice(0, 100), args[2])) as void;
      }
      return (await write(...args)) as void;
    });

    await expect(adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
    })).rejects.toThrow(/does not match the bytes/);

    // Nothing replaced, nothing recorded, and no truncated backup left behind
    // to be mistaken for a good one at restore time.
    expect(await fs.readFile(seeded.soulPath, "utf8")).toBe(hosted);
    expect(await fs.readFile(seeded.overlayPath, "utf8").catch(() => null)).toBeNull();
    expect(await listBackups(seeded.backupDir)).toEqual([]);
    expect(updates).toHaveLength(0);
  });

  // ── the caller's instant names a file, it does not set the clock ─────────
  it("stamps provenance at write time even when the caller supplies an instant", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const updates: CapturedUpdate[] = [];
    const before = Date.now();

    const result = await adoptInstructionFile(makeDb([], updates), seeded.agent, {
      filePath: "SOUL.md",
      overlayContent: TENANT_OVERLAY,
      now: new Date("2020-01-01T00:00:00.000Z"),
    });

    // The instant reaches the backup filename, which is its whole job.
    expect(result.backupPath).toBe(".backup/SOUL.md.2020-01-01T00-00-00-000Z");

    // It must not reach the record. These stamps are the durable audit of when
    // this agent was adopted, and the docblock leans on them as the only
    // surviving evidence of pre-adoption state, so a caller-supplied value
    // backdating them would corrupt the one thing this action promises to keep.
    const provenance = parseInstructionProvenance(updates[0]!.values.instructionsProvenance);
    for (const filePath of ["SOUL.md", "overlay/SOUL.md"]) {
      const stampedAt = Date.parse(provenance.files[filePath]!.at);
      expect(stampedAt).toBeGreaterThanOrEqual(before);
      expect(stampedAt).toBeLessThanOrEqual(Date.now());
    }
  });

  // ── negative: a repeated request is a refusal, not a crash ───────────────
  it("refuses a repeat of the same request with a conflict rather than an opaque failure", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);
    const at = new Date("2026-08-07T09:15:00.000Z");

    const first = await adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md", now: at });
    expect(first.outcome).toBe("adopted");
    // The state a `raced` abort leaves: the backup was written, the file was
    // not replaced. An operator re-running the identical command lands here.
    await fs.writeFile(seeded.soulPath, hosted, "utf8");

    const repeat = adoptInstructionFile(makeDb([], []), seeded.agent, { filePath: "SOUL.md", now: at });

    // Refusing is right. Refusing with a 500 and no message, mid-way through an
    // irreversible operation, is not.
    await expect(repeat).rejects.toMatchObject({ status: 409 });
    await expect(repeat).rejects.toThrow(/already exists/);
    expect(await fs.readFile(path.join(seeded.root, first.backupPath!), "utf8")).toBe(hosted);
    expect(await listBackups(seeded.backupDir)).toHaveLength(1);
  });

  // ── the previewed backup path is the path the run writes ─────────────────
  it("writes the backup the preview named when the plan instant is threaded back", async () => {
    await useTempInstanceRoot();
    const hosted = await fixture("hosted-proxy-soul-488dc2e5.md");
    const seeded = await seedAgent(hosted);

    const preview = await adoptInstructionFile(makeDb([], []), seeded.agent, {
      filePath: "SOUL.md",
      dryRun: true,
    });
    // The founder authorizes an irreversible write from the preview document,
    // and the backup path is the one field they would need afterwards to find
    // the preserved bytes. Re-deriving it from a second `new Date()` would
    // print a filename that never exists.
    const real = await adoptInstructionFile(makeDb([], []), seeded.agent, {
      filePath: "SOUL.md",
      now: new Date(preview.plan.at),
    });

    expect(real.backupPath).toBe(preview.plan.backup!.path);
    expect(await fs.readFile(path.join(seeded.root, preview.plan.backup!.path), "utf8")).toBe(hosted);
  });
});
