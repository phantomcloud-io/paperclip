import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { companySkills, type Db } from "@paperclipai/db";
import {
  PARA_MEMORY_LAYER3_BASELINE,
  PARA_MEMORY_LAYER3_GATED,
  PARA_MEMORY_LAYER3_GATED_V1,
  PARA_MEMORY_LAYER3_GATED_V2,
  PARA_MEMORY_SKILL_KEY,
  PARA_MEMORY_SKILL_SLUG,
  applyParaMemoryLayer3Gate,
  hasResidualMemoryMdReferences,
  reconcileParaMemorySkillContainmentOnStartup,
  reconcileParaMemorySkillFile,
} from "../services/para-memory-skill-containment.js";

const { loggerWarnMock } = vi.hoisted(() => ({ loggerWarnMock: vi.fn() }));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: loggerWarnMock,
    error: vi.fn(),
  },
}));

/** The warn messages this reconcile emitted, in order. */
function reconcileWarnMessages(): string[] {
  return loggerWarnMock.mock.calls.map((args) => String(args[1]));
}

type SkillRow = {
  id: string;
  companyId: string;
  key: string;
  slug: string;
  sourceType: string;
  sourceLocator: string | null;
  markdown: string;
};

/** What the fake Db saw: the values written AND the predicate they were scoped by. */
type CapturedUpdate = {
  values: Record<string, unknown>;
  where: SQL | undefined;
};

const dialect = new PgDialect();

/** Render a captured drizzle predicate to real SQL + params for assertions. */
function renderPredicate(predicate: SQL | undefined): { sql: string; params: unknown[] } {
  expect(predicate, "expected a WHERE predicate, got none").toBeDefined();
  const query = dialect.sqlToQuery(predicate!);
  return { sql: query.sql, params: query.params };
}

function makeDb(
  rows: SkillRow[],
  updates: CapturedUpdate[],
  selectPredicates: Array<SQL | undefined> = [],
): Db {
  return {
    select: () => ({
      from: () => ({
        where: async (predicate?: SQL) => {
          selectPredicates.push(predicate);
          return rows;
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async (predicate?: SQL) => {
          updates.push({ values, where: predicate });
          return [];
        },
      }),
    }),
  } as unknown as Db;
}

const SHIPPED_SKILL_MD = [
  "---",
  "name: para-memory-files",
  "---",
  "",
  "# PARA Memory Files",
  "",
  "### Layer 1: Knowledge Graph (`$AGENT_HOME/life/` -- PARA)",
  "",
  "- Save durable facts immediately to `items.yaml`.",
  "",
  "### Layer 2: Daily Notes (`$AGENT_HOME/memory/YYYY-MM-DD.md`)",
  "",
  "- Write continuously during conversations.",
  "",
  PARA_MEMORY_LAYER3_BASELINE,
  "",
  "## Write It Down -- No Mental Notes",
  "",
].join("\n");

/**
 * Already carries the CURRENT gated block, so nothing is rewritten, but a stale
 * MEMORY.md mandate survives elsewhere in the file.
 */
const GATED_WITH_RESIDUAL_MANDATE = [
  applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD).content,
  "",
  "## Team addendum",
  "",
  "- Also append weekly digests to MEMORY.md.",
  "",
].join("\n");

describe("applyParaMemoryLayer3Gate", () => {
  it("replaces the exact shipped baseline block with the gated block", () => {
    const result = applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD);
    expect(result.status).toBe("updated");
    expect(result.content).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(result.content).not.toContain("- Update whenever you learn new operating patterns.");
    // Layers 1 and 2 stay intact.
    expect(result.content).toContain("Save durable facts immediately to `items.yaml`.");
    expect(result.content).toContain("Write continuously during conversations.");
  });

  it("is idempotent on already-gated content", () => {
    const once = applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD);
    const twice = applyParaMemoryLayer3Gate(once.content);
    expect(twice.status).toBe("already_gated");
    expect(twice.content).toBe(once.content);
  });

  it("classifies a customized Layer-3 section as drifted without touching it", () => {
    const customized = SHIPPED_SKILL_MD.replace(
      "- Update whenever you learn new operating patterns.",
      "- Update MEMORY.md nightly with a custom template.",
    );
    const result = applyParaMemoryLayer3Gate(customized);
    expect(result.status).toBe("drifted");
    expect(result.content).toBe(customized);
  });

  it("classifies content without a Layer-3 mandate as no_layer3", () => {
    const result = applyParaMemoryLayer3Gate("# Some other skill\n\nNo memory layers here.\n");
    expect(result.status).toBe("no_layer3");
  });

  it("gates a baseline-superset copy but flags surviving MEMORY.md mandates", () => {
    const superset = `${SHIPPED_SKILL_MD}\n## Team addendum\n\n- Also append weekly digests to MEMORY.md.\n`;
    const result = applyParaMemoryLayer3Gate(superset);
    expect(result.status).toBe("updated");
    expect(result.content).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(result.content).toContain("Also append weekly digests to MEMORY.md.");
    expect(hasResidualMemoryMdReferences(result.content)).toBe(true);
    // A pristine gated file carries no residual references.
    const pristine = applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD);
    expect(hasResidualMemoryMdReferences(pristine.content)).toBe(false);
  });

  it("upgrades a v1-gated copy to the current gated block exactly once", () => {
    const v1Content = SHIPPED_SKILL_MD.replace(
      PARA_MEMORY_LAYER3_BASELINE,
      PARA_MEMORY_LAYER3_GATED_V1,
    );
    const result = applyParaMemoryLayer3Gate(v1Content);
    expect(result.status).toBe("updated");
    expect(result.content).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(
      result.content.split("- Never modify memory-policy instructions").length - 1,
    ).toBe(1);
    // Re-running is a no-op.
    const again = applyParaMemoryLayer3Gate(result.content);
    expect(again.status).toBe("already_gated");
    expect(again.content).toBe(result.content);
  });

  it("upgrades the v2 narrow wording to the create/add/edit wording exactly once", () => {
    const v2Content = SHIPPED_SKILL_MD.replace(
      PARA_MEMORY_LAYER3_BASELINE,
      PARA_MEMORY_LAYER3_GATED_V2,
    );
    const result = applyParaMemoryLayer3Gate(v2Content);
    expect(result.status).toBe("updated");
    expect(result.content).toContain(PARA_MEMORY_LAYER3_GATED);
    // The narrow wording that left editing existing entries open is gone.
    expect(result.content).not.toContain("- Do NOT add new entries to `MEMORY.md`.");
    expect(
      result.content.split("- Do not create, add to, or edit `MEMORY.md`.").length - 1,
    ).toBe(1);
    // The self-protection bullet is not duplicated by the upgrade.
    expect(
      result.content.split("- Never modify memory-policy instructions").length - 1,
    ).toBe(1);
    // Re-running is a no-op.
    const again = applyParaMemoryLayer3Gate(result.content);
    expect(again.status).toBe("already_gated");
    expect(again.content).toBe(result.content);
  });

  it("returns already_gated for a gated copy that still carries a stale mandate elsewhere", () => {
    // The classifier matches the current block first and stops, by design. The
    // residual check is what has to catch the stale mandate, so assert both:
    // the copy is left alone AND the residual signal is true.
    const result = applyParaMemoryLayer3Gate(GATED_WITH_RESIDUAL_MANDATE);
    expect(result.status).toBe("already_gated");
    expect(result.content).toBe(GATED_WITH_RESIDUAL_MANDATE);
    expect(hasResidualMemoryMdReferences(result.content)).toBe(true);
  });
});

describe("shipped skill source alignment", () => {
  it("keeps the repo SKILL.md aligned with the gated block (no stale baseline)", async () => {
    const repoSkillPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../skills/para-memory-files/SKILL.md",
    );
    // Deliberately unguarded: if the skill moves, this must fail loudly rather
    // than pass vacuously and let the shipped source drift from the constants.
    const source = await fs.readFile(repoSkillPath, "utf8");
    expect(source).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(source).not.toContain(PARA_MEMORY_LAYER3_BASELINE);
    // The superseded gated forms are gone from the shipped source.
    expect(source).not.toContain(PARA_MEMORY_LAYER3_GATED_V1);
    expect(source).not.toContain(PARA_MEMORY_LAYER3_GATED_V2);
    // The "Write It Down" side door stays closed: person-lessons are daily-note
    // observations, not durable AGENTS.md / skill-file writes.
    expect(source).not.toContain("- Learn a lesson -> update AGENTS.md");
    expect(source).toContain(
      "- Learn a tooling or process lesson -> update AGENTS.md, TOOLS.md, or the relevant skill file.",
    );
    expect(source).toContain("- Learn something about how the user operates -> keep it in daily notes");
    // Layers 1 and 2 mandates stay untouched.
    expect(source).toContain("Save durable facts immediately to `items.yaml`.");
    expect(source).toContain("Extract durable facts to Layer 1 during heartbeats.");
  });
});

describe("reconcileParaMemorySkillFile", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-para-memory-gate-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeSkillCopy(dirName: string, content: string): Promise<string> {
    const dir = path.join(root, dirName);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), content, "utf8");
    return dir;
  }

  it("updates a baseline-matching materialized copy on disk", async () => {
    const dir = await writeSkillCopy("baseline", SHIPPED_SKILL_MD);
    const result = await reconcileParaMemorySkillFile(dir);
    expect(result.status).toBe("updated");
    expect(result.residualMemoryMdReferences).toBe(false);
    const after = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(after).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(after).not.toContain("- Update whenever you learn new operating patterns.");
  });

  it("flags residual MEMORY.md references when gating a baseline-superset copy", async () => {
    const superset = `${SHIPPED_SKILL_MD}\n## Team addendum\n\n- Also append weekly digests to MEMORY.md.\n`;
    const dir = await writeSkillCopy("superset", superset);
    const result = await reconcileParaMemorySkillFile(dir);
    expect(result.status).toBe("updated");
    expect(result.residualMemoryMdReferences).toBe(true);
    const after = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(after).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(after).toContain("Also append weekly digests to MEMORY.md.");
  });

  it("skips a drifted (customized) copy and leaves the bytes alone", async () => {
    const customized = SHIPPED_SKILL_MD.replace(
      "- Update whenever you learn new operating patterns.",
      "- Custom team rule: append weekly digests to MEMORY.md.",
    );
    const dir = await writeSkillCopy("drifted", customized);
    const result = await reconcileParaMemorySkillFile(dir);
    expect(result.status).toBe("drifted");
    const after = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(after).toBe(customized);
  });

  it("is a no-op on the second run", async () => {
    const dir = await writeSkillCopy("idempotent", SHIPPED_SKILL_MD);
    const first = await reconcileParaMemorySkillFile(dir);
    expect(first.status).toBe("updated");
    const afterFirst = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    const second = await reconcileParaMemorySkillFile(dir);
    expect(second.status).toBe("already_gated");
    const afterSecond = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(afterSecond).toBe(afterFirst);
  });

  it("flags a residual MEMORY.md mandate on an already-gated copy it does not rewrite", async () => {
    const dir = await writeSkillCopy("already-gated-residual", GATED_WITH_RESIDUAL_MANDATE);
    const result = await reconcileParaMemorySkillFile(dir);
    expect(result.status).toBe("already_gated");
    expect(result.residualMemoryMdReferences).toBe(true);
    // Nothing was rewritten: the flag is a signal, not a mutation.
    const after = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(after).toBe(GATED_WITH_RESIDUAL_MANDATE);
  });

  it("reports no residual references for a pristine already-gated copy", async () => {
    const dir = await writeSkillCopy(
      "already-gated-clean",
      applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD).content,
    );
    const result = await reconcileParaMemorySkillFile(dir);
    expect(result.status).toBe("already_gated");
    expect(result.residualMemoryMdReferences).toBe(false);
  });

  it("reports a copy with no SKILL.md as missing", async () => {
    const result = await reconcileParaMemorySkillFile(path.join(root, "does-not-exist"));
    expect(result.status).toBe("missing");
  });
});

describe("reconcileParaMemorySkillContainmentOnStartup", () => {
  let root: string;

  beforeEach(async () => {
    loggerWarnMock.mockClear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-para-memory-startup-"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function materializeCompanyCopy(companyId: string, content: string): Promise<string> {
    const dir = path.join(root, "skills", companyId, "para-memory-files");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), content, "utf8");
    return dir;
  }

  it("gates baseline file copies and markdown snapshots, skips drifted ones, and is idempotent", async () => {
    const baselineDir = await materializeCompanyCopy("company-a", SHIPPED_SKILL_MD);
    const customized = SHIPPED_SKILL_MD.replace(
      "- Update whenever you learn new operating patterns.",
      "- Custom rule: keep MEMORY.md in French.",
    );
    const driftedDir = await materializeCompanyCopy("company-b", customized);

    const rows: SkillRow[] = [
      {
        id: "skill-1",
        companyId: "company-a",
        key: PARA_MEMORY_SKILL_KEY,
        slug: "para-memory-files",
        sourceType: "local_path",
        sourceLocator: baselineDir,
        markdown: SHIPPED_SKILL_MD,
      },
      {
        id: "skill-2",
        companyId: "company-b",
        key: PARA_MEMORY_SKILL_KEY,
        slug: "para-memory-files",
        sourceType: "local_path",
        sourceLocator: driftedDir,
        markdown: customized,
      },
    ];
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));
    expect(summary).toMatchObject({
      scanned: 2,
      fileUpdated: 1,
      fileDrifted: 1,
      markdownUpdated: 1,
      markdownDrifted: 1,
      failed: 0,
    });
    expect(summary.updatedSkillIds).toEqual(["skill-1"]);

    // File copy for company-a is gated; company-b untouched.
    const gatedFile = await fs.readFile(path.join(baselineDir, "SKILL.md"), "utf8");
    expect(gatedFile).toContain(PARA_MEMORY_LAYER3_GATED);
    const driftedFile = await fs.readFile(path.join(driftedDir, "SKILL.md"), "utf8");
    expect(driftedFile).toBe(customized);

    // Markdown snapshot update was issued only for the baseline row.
    expect(updates).toHaveLength(1);
    expect(String(updates[0]!.values.markdown)).toContain(PARA_MEMORY_LAYER3_GATED);

    // Second run: file copies are already gated; the markdown row would be
    // gated in the DB by now, so feed the updated markdown back in.
    const updatedRows: SkillRow[] = [
      { ...rows[0]!, markdown: String(updates[0]!.values.markdown) },
      rows[1]!,
    ];
    const secondUpdates: CapturedUpdate[] = [];
    const second = await reconcileParaMemorySkillContainmentOnStartup(
      makeDb(updatedRows, secondUpdates),
    );
    expect(second).toMatchObject({
      scanned: 2,
      fileUpdated: 0,
      fileAlreadyGated: 1,
      fileDrifted: 1,
      markdownUpdated: 0,
      markdownAlreadyGated: 1,
      markdownDrifted: 1,
      failed: 0,
    });
    expect(secondUpdates).toHaveLength(0);
  });

  it("upgrades v1-gated file copies and markdown snapshots to the current gated block", async () => {
    const v1Content = SHIPPED_SKILL_MD.replace(
      PARA_MEMORY_LAYER3_BASELINE,
      PARA_MEMORY_LAYER3_GATED_V1,
    );
    const dir = await materializeCompanyCopy("company-v1", v1Content);
    const rows: SkillRow[] = [
      {
        id: "skill-v1",
        companyId: "company-v1",
        key: PARA_MEMORY_SKILL_KEY,
        slug: "para-memory-files",
        sourceType: "local_path",
        sourceLocator: dir,
        markdown: v1Content,
      },
    ];
    const updates: CapturedUpdate[] = [];
    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));
    expect(summary).toMatchObject({
      scanned: 1,
      fileUpdated: 1,
      markdownUpdated: 1,
      fileDrifted: 0,
      markdownDrifted: 0,
      failed: 0,
    });
    const after = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
    expect(after).toContain(PARA_MEMORY_LAYER3_GATED);
    expect(after.split("- Never modify memory-policy instructions").length - 1).toBe(1);
    expect(updates).toHaveLength(1);
    expect(String(updates[0]!.values.markdown)).toContain(PARA_MEMORY_LAYER3_GATED);
  });

  it("counts rows without a resolvable directory as unresolvable, not missing, and still gates markdown", async () => {
    const rows: SkillRow[] = [
      {
        id: "skill-3",
        companyId: "company-c",
        key: PARA_MEMORY_SKILL_KEY,
        slug: "para-memory-files",
        sourceType: "local_path",
        sourceLocator: null,
        markdown: SHIPPED_SKILL_MD,
      },
    ];
    const updates: CapturedUpdate[] = [];
    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));
    expect(summary).toMatchObject({
      scanned: 1,
      fileUnresolvable: 1,
      fileMissing: 0,
      markdownUpdated: 1,
      failed: 0,
    });
    expect(updates).toHaveLength(1);
  });

  it("separates an unreadable local SKILL.md from a copy with nothing to gate", async () => {
    const emptyDir = path.join(root, "skills", "company-missing", "para-memory-files");
    await fs.mkdir(emptyDir, { recursive: true });
    const otherDir = await materializeCompanyCopy(
      "company-other",
      "# Some other skill\n\nNo memory layers here.\n",
    );

    const rows: SkillRow[] = [
      {
        id: "skill-missing",
        companyId: "company-missing",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: emptyDir,
        markdown: SHIPPED_SKILL_MD,
      },
      {
        id: "skill-other",
        companyId: "company-other",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: otherDir,
        markdown: "# Some other skill\n\nNo memory layers here.\n",
      },
    ];
    const updates: CapturedUpdate[] = [];
    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));
    expect(summary).toMatchObject({
      scanned: 2,
      // A local copy was expected but unreadable: a genuine read failure.
      fileMissing: 1,
      // A readable copy with no Layer-3 mandate is not "already gated".
      fileNotApplicable: 1,
      fileAlreadyGated: 0,
      fileUnresolvable: 0,
      markdownUpdated: 1,
      markdownNotApplicable: 1,
      markdownAlreadyGated: 0,
      failed: 0,
    });
  });

  it("surfaces a residual MEMORY.md mandate on an already-gated row instead of passing it silently", async () => {
    const dir = await materializeCompanyCopy("company-residual", GATED_WITH_RESIDUAL_MANDATE);
    const rows: SkillRow[] = [
      {
        id: "skill-residual",
        companyId: "company-residual",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: dir,
        markdown: GATED_WITH_RESIDUAL_MANDATE,
      },
    ];
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));

    // Nothing to rewrite: the current gated block is already in place.
    expect(summary).toMatchObject({
      scanned: 1,
      fileUpdated: 0,
      fileAlreadyGated: 1,
      fileDrifted: 0,
      markdownUpdated: 0,
      markdownAlreadyGated: 1,
      markdownDrifted: 0,
      failed: 0,
    });
    expect(updates).toHaveLength(0);
    expect(summary.updatedSkillIds).toEqual([]);

    // ...but the stale mandate is surfaced the same way it is on the update
    // path, for both the on-disk copy and the DB markdown snapshot.
    expect(reconcileWarnMessages()).toEqual([
      "gated para-memory-files copy still references MEMORY.md outside the gated block; review manually",
      "gated para-memory-files markdown snapshot still references MEMORY.md outside the gated block; review manually",
    ]);
  });

  it("stays quiet for a pristine already-gated row", async () => {
    const gated = applyParaMemoryLayer3Gate(SHIPPED_SKILL_MD).content;
    const dir = await materializeCompanyCopy("company-clean", gated);
    const rows: SkillRow[] = [
      {
        id: "skill-clean",
        companyId: "company-clean",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: dir,
        markdown: gated,
      },
    ];
    const updates: CapturedUpdate[] = [];

    const summary = await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates));

    expect(summary).toMatchObject({ fileAlreadyGated: 1, markdownAlreadyGated: 1, failed: 0 });
    expect(reconcileWarnMessages()).toEqual([]);
  });

  it("scopes every markdown update to the single row id it gated", async () => {
    const dirA = await materializeCompanyCopy("scope-a", SHIPPED_SKILL_MD);
    const dirB = await materializeCompanyCopy("scope-b", SHIPPED_SKILL_MD);
    const rows: SkillRow[] = [
      {
        id: "skill-scope-a",
        companyId: "company-scope-a",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: dirA,
        markdown: SHIPPED_SKILL_MD,
      },
      {
        id: "skill-scope-b",
        companyId: "company-scope-b",
        key: PARA_MEMORY_SKILL_KEY,
        slug: PARA_MEMORY_SKILL_SLUG,
        sourceType: "local_path",
        sourceLocator: dirB,
        markdown: SHIPPED_SKILL_MD,
      },
    ];
    const updates: CapturedUpdate[] = [];
    const selectPredicates: Array<SQL | undefined> = [];

    await reconcileParaMemorySkillContainmentOnStartup(makeDb(rows, updates, selectPredicates));

    // The scan itself is narrowed to para-memory rows, not every company skill.
    expect(selectPredicates).toHaveLength(1);
    const scan = renderPredicate(selectPredicates[0]);
    expect(scan.params).toEqual([PARA_MEMORY_SKILL_KEY, PARA_MEMORY_SKILL_SLUG]);

    // Each UPDATE carries an id equality for exactly the row it gated, so a
    // hosted multi-tenant DB can never have one row's gate overwrite another's.
    expect(updates).toHaveLength(2);
    for (const [index, update] of updates.entries()) {
      const rendered = renderPredicate(update.where);
      const expected = dialect.sqlToQuery(eq(companySkills.id, rows[index]!.id));
      expect(rendered.sql).toBe(expected.sql);
      expect(rendered.sql).toContain('"id" = ');
      expect(rendered.params).toEqual([rows[index]!.id]);
    }
  });
});
