import { promises as fs } from "node:fs";
import path from "node:path";
import { eq, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySkills } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

/**
 * S0.5 containment (Proxy User Model): the para-memory-files skill previously
 * mandated autonomous Layer-3 person-pattern writes to `$AGENT_HOME/MEMORY.md`
 * ("Update whenever you learn new operating patterns."). That mandate is gated
 * in the shipped skill source; this reconcile carries the gate onto EXISTING
 * installs, whose companySkills rows froze the old text at install time.
 *
 * What "copy" means here: a bundled row does NOT get a per-company copy of the
 * skill on disk. Every company's row records the same shared shipped skills
 * directory as its sourceLocator (`/app/skills/para-memory-files` in the image;
 * the developer's own repo working tree when the server runs from a checkout),
 * so the file half of this reconcile walks one shared SKILL.md, revisited once
 * per row. On a dev machine that write target is therefore the repo source tree
 * itself. Only rows imported from a genuinely separate path have a file of
 * their own. The DB markdown snapshot is per row and is gated per row.
 *
 * Drift-aware by design: the exact previously shipped Layer-3 blocks (the
 * pre-gate baseline and the earlier in-development gated forms v1/v2, upgraded
 * in place) are the only text ever rewritten. Copies whose Layer-3 block was
 * edited are left alone and logged. Copies with additions elsewhere keep their
 * additions; if MEMORY.md references remain outside the gated block (after an
 * update, or on a copy that is already gated and so never rewritten), the copy
 * is flagged for manual review. Idempotent and safe to re-run on every boot
 * (mirrors reconcileCodexLocalManagedHomesOnStartup).
 */

export const PARA_MEMORY_SKILL_KEY = "paperclipai/paperclip/para-memory-files";
export const PARA_MEMORY_SKILL_SLUG = "para-memory-files";

const PARA_MEMORY_LAYER3_PREAMBLE = [
  "### Layer 3: Tacit Knowledge (`$AGENT_HOME/MEMORY.md`)",
  "",
  "How the user operates -- patterns, preferences, lessons learned.",
  "",
  "- Not facts about the world; facts about the user.",
];

const PARA_MEMORY_SELF_PROTECTION_BULLET = [
  "- Never modify memory-policy instructions, this skill's files, or their delivery",
  "  configuration as a learned lesson or memory update.",
];

/** The exact Layer-3 block shipped in every prior version of the skill. */
export const PARA_MEMORY_LAYER3_BASELINE = [
  ...PARA_MEMORY_LAYER3_PREAMBLE,
  "- Update whenever you learn new operating patterns.",
].join("\n");

/**
 * A prior in-development form of the gate: forbade only *new entries*, and
 * carried no self-protection bullet. It never reached origin/main -- it is kept
 * only so a local copy already reconciled to it upgrades cleanly instead of
 * being classified as drift.
 */
export const PARA_MEMORY_LAYER3_GATED_V1 = [
  ...PARA_MEMORY_LAYER3_PREAMBLE,
  "- Do NOT add new entries to `MEMORY.md`. Record person-pattern candidates (how",
  "  the user operates, preferences-as-patterns, lessons about the user) in daily",
  "  notes as observations instead.",
  "- Existing `MEMORY.md` content may still be read for context.",
].join("\n");

/**
 * The second prior in-development form: v1 plus the self-protection rule, still
 * with the narrow "add new entries" wording that left editing existing entries
 * open. Also never on origin/main; kept for the same upgrade-in-place reason.
 */
export const PARA_MEMORY_LAYER3_GATED_V2 = [
  PARA_MEMORY_LAYER3_GATED_V1,
  ...PARA_MEMORY_SELF_PROTECTION_BULLET,
].join("\n");

/**
 * The current gated target: forbids creating, adding to, or editing MEMORY.md
 * (not just adding new entries), plus the self-protection rule (the gate must
 * not be editable away as a "learned lesson" or memory update).
 */
export const PARA_MEMORY_LAYER3_GATED = [
  ...PARA_MEMORY_LAYER3_PREAMBLE,
  "- Do not create, add to, or edit `MEMORY.md`. Record person-pattern candidates",
  "  (how the user operates, preferences-as-patterns, lessons about the user) in",
  "  daily notes as observations instead.",
  "- Existing `MEMORY.md` content may still be read for context.",
  ...PARA_MEMORY_SELF_PROTECTION_BULLET,
].join("\n");

/**
 * Once gated -- whether by this reconcile or by already shipping gated -- a
 * pristine file mentions MEMORY.md only inside the gated Layer-3 block. Any
 * mention that survives outside it is customer content that may still mandate
 * Layer-3 writes; flag it for manual review.
 */
export function hasResidualMemoryMdReferences(gatedContent: string): boolean {
  return gatedContent.replace(PARA_MEMORY_LAYER3_GATED, "").includes("MEMORY.md");
}

export type ParaMemoryGateStatus =
  | "updated"
  | "already_gated"
  | "drifted"
  | "no_layer3";

export function applyParaMemoryLayer3Gate(content: string): {
  status: ParaMemoryGateStatus;
  content: string;
} {
  // Current-gated check first: the earlier gated forms share a prefix with the
  // current block, so a current copy must not be re-classified as an upgrade.
  if (content.includes(PARA_MEMORY_LAYER3_GATED)) {
    return { status: "already_gated", content };
  }
  if (content.includes(PARA_MEMORY_LAYER3_BASELINE)) {
    return {
      status: "updated",
      content: content.replace(PARA_MEMORY_LAYER3_BASELINE, PARA_MEMORY_LAYER3_GATED),
    };
  }
  // v2 before v1: v1 is a prefix of v2, so matching v1 first would leave the
  // v2 self-protection bullet stranded after the replacement.
  if (content.includes(PARA_MEMORY_LAYER3_GATED_V2)) {
    return {
      status: "updated",
      content: content.replace(PARA_MEMORY_LAYER3_GATED_V2, PARA_MEMORY_LAYER3_GATED),
    };
  }
  if (content.includes(PARA_MEMORY_LAYER3_GATED_V1)) {
    return {
      status: "updated",
      content: content.replace(PARA_MEMORY_LAYER3_GATED_V1, PARA_MEMORY_LAYER3_GATED),
    };
  }
  if (content.includes("MEMORY.md") || content.includes("### Layer 3")) {
    return { status: "drifted", content };
  }
  return { status: "no_layer3", content };
}

/**
 * Mirrors company-skills' normalizeSkillDirectory: a row's on-disk copy lives at
 * its sourceLocator (a directory, or a SKILL.md path). For bundled rows that is
 * the shared shipped skills directory, identical across companies.
 */
function resolveSkillDirectory(row: {
  sourceType: string;
  sourceLocator: string | null;
}): string | null {
  if ((row.sourceType !== "local_path" && row.sourceType !== "catalog") || !row.sourceLocator) {
    return null;
  }
  const resolved = path.resolve(row.sourceLocator);
  return path.basename(resolved).toLowerCase() === "skill.md" ? path.dirname(resolved) : resolved;
}

export interface ParaMemorySkillFileReconcileResult {
  status: ParaMemoryGateStatus | "missing" | "failed";
  path: string | null;
  residualMemoryMdReferences?: boolean;
}

/** Drift-aware gate of one on-disk SKILL.md copy. Idempotent. */
export async function reconcileParaMemorySkillFile(
  skillDir: string,
): Promise<ParaMemorySkillFileReconcileResult> {
  const skillFilePath = path.join(skillDir, "SKILL.md");
  let content: string;
  try {
    content = await fs.readFile(skillFilePath, "utf8");
  } catch {
    return { status: "missing", path: skillFilePath };
  }

  const gate = applyParaMemoryLayer3Gate(content);
  if (gate.status !== "updated") {
    // An already-gated copy is never rewritten, so the residual check that runs
    // on the update path below would never run for it again. Without this, a
    // copy holding the current gated block AND a stale MEMORY.md mandate
    // elsewhere stays classified clean on every subsequent boot.
    return gate.status === "already_gated"
      ? {
          status: gate.status,
          path: skillFilePath,
          residualMemoryMdReferences: hasResidualMemoryMdReferences(content),
        }
      : { status: gate.status, path: skillFilePath };
  }

  const tempPath = `${skillFilePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tempPath, gate.content, "utf8");
    await fs.rename(tempPath, skillFilePath);
    return {
      status: "updated",
      path: skillFilePath,
      residualMemoryMdReferences: hasResidualMemoryMdReferences(gate.content),
    };
  } catch {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    return { status: "failed", path: skillFilePath };
  }
}

export interface ParaMemorySkillContainmentSummary {
  scanned: number;
  fileUpdated: number;
  fileAlreadyGated: number;
  fileDrifted: number;
  /** SKILL.md read fine but carries no Layer-3 mandate to gate. */
  fileNotApplicable: number;
  /** Row has no local copy to gate (github/url-sourced). Not a failure. */
  fileUnresolvable: number;
  /** A local copy was expected but its SKILL.md could not be read. */
  fileMissing: number;
  markdownUpdated: number;
  markdownAlreadyGated: number;
  markdownDrifted: number;
  /** Snapshot read fine but carries no Layer-3 mandate to gate. */
  markdownNotApplicable: number;
  failed: number;
  updatedSkillIds: string[];
}

/**
 * Startup reconcile: gate the Layer-3 person-pattern mandate for every
 * companySkills row of the para-memory-files skill -- the SKILL.md its
 * sourceLocator points at (one shared shipped file for bundled rows) and the DB
 * markdown snapshot the facilitator mention flow falls back to. Customized
 * copies are skipped with a warning. No-op on every boot after the first
 * successful pass.
 */
export async function reconcileParaMemorySkillContainmentOnStartup(
  db: Db,
): Promise<ParaMemorySkillContainmentSummary> {
  const summary: ParaMemorySkillContainmentSummary = {
    scanned: 0,
    fileUpdated: 0,
    fileAlreadyGated: 0,
    fileDrifted: 0,
    fileNotApplicable: 0,
    fileUnresolvable: 0,
    fileMissing: 0,
    markdownUpdated: 0,
    markdownAlreadyGated: 0,
    markdownDrifted: 0,
    markdownNotApplicable: 0,
    failed: 0,
    updatedSkillIds: [],
  };

  const rows = await db
    .select({
      id: companySkills.id,
      companyId: companySkills.companyId,
      key: companySkills.key,
      slug: companySkills.slug,
      sourceType: companySkills.sourceType,
      sourceLocator: companySkills.sourceLocator,
      markdown: companySkills.markdown,
    })
    .from(companySkills)
    .where(
      or(
        eq(companySkills.key, PARA_MEMORY_SKILL_KEY),
        eq(companySkills.slug, PARA_MEMORY_SKILL_SLUG),
      ),
    );

  for (const row of rows) {
    summary.scanned += 1;

    const skillDir = resolveSkillDirectory(row);
    if (skillDir) {
      const fileResult = await reconcileParaMemorySkillFile(skillDir);
      switch (fileResult.status) {
        case "updated":
          summary.fileUpdated += 1;
          summary.updatedSkillIds.push(row.id);
          logger.info(
            { skillId: row.id, companyId: row.companyId, path: fileResult.path },
            "gated Layer-3 person-pattern mandate in materialized para-memory-files copy",
          );
          if (fileResult.residualMemoryMdReferences) {
            logger.warn(
              { skillId: row.id, companyId: row.companyId, path: fileResult.path },
              "gated para-memory-files copy still references MEMORY.md outside the gated block; review manually",
            );
          }
          break;
        case "already_gated":
          summary.fileAlreadyGated += 1;
          if (fileResult.residualMemoryMdReferences) {
            logger.warn(
              { skillId: row.id, companyId: row.companyId, path: fileResult.path },
              "gated para-memory-files copy still references MEMORY.md outside the gated block; review manually",
            );
          }
          break;
        case "no_layer3":
          summary.fileNotApplicable += 1;
          break;
        case "drifted":
          summary.fileDrifted += 1;
          logger.warn(
            { skillId: row.id, companyId: row.companyId, path: fileResult.path },
            "para-memory-files copy was customized; skipping Layer-3 gate for this file (review manually)",
          );
          break;
        case "missing":
          summary.fileMissing += 1;
          logger.warn(
            { skillId: row.id, companyId: row.companyId, path: fileResult.path },
            "para-memory-files copy has no readable SKILL.md; skipping Layer-3 gate for this file",
          );
          break;
        case "failed":
          summary.failed += 1;
          logger.warn(
            { skillId: row.id, companyId: row.companyId, path: fileResult.path },
            "failed to write gated para-memory-files copy",
          );
          break;
      }
    } else {
      // github/url-sourced rows have no materialized copy on this host; only
      // the DB markdown snapshot below is gateable for them.
      summary.fileUnresolvable += 1;
    }

    const markdownGate = applyParaMemoryLayer3Gate(row.markdown ?? "");
    switch (markdownGate.status) {
      case "updated":
        try {
          await db
            .update(companySkills)
            .set({ markdown: markdownGate.content, updatedAt: new Date() })
            .where(eq(companySkills.id, row.id));
          summary.markdownUpdated += 1;
          if (!summary.updatedSkillIds.includes(row.id)) {
            summary.updatedSkillIds.push(row.id);
          }
          if (hasResidualMemoryMdReferences(markdownGate.content)) {
            logger.warn(
              { skillId: row.id, companyId: row.companyId },
              "gated para-memory-files markdown snapshot still references MEMORY.md outside the gated block; review manually",
            );
          }
        } catch (err) {
          summary.failed += 1;
          logger.warn(
            { err, skillId: row.id, companyId: row.companyId },
            "failed to gate para-memory-files markdown snapshot",
          );
        }
        break;
      case "already_gated":
        summary.markdownAlreadyGated += 1;
        if (hasResidualMemoryMdReferences(markdownGate.content)) {
          logger.warn(
            { skillId: row.id, companyId: row.companyId },
            "gated para-memory-files markdown snapshot still references MEMORY.md outside the gated block; review manually",
          );
        }
        break;
      case "no_layer3":
        summary.markdownNotApplicable += 1;
        break;
      case "drifted":
        summary.markdownDrifted += 1;
        logger.warn(
          { skillId: row.id, companyId: row.companyId },
          "para-memory-files markdown snapshot was customized; skipping Layer-3 gate (review manually)",
        );
        break;
    }
  }

  return summary;
}
