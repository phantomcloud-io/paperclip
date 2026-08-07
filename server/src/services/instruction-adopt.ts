import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  defaultAgentBundleFileNames,
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "./default-agent-instructions.js";
import {
  type InstructionFileClassification,
  type InstructionFileClassificationResult,
  classifyInstructionFile,
} from "./instruction-bundle-classifier.js";
import { INSTRUCTION_BACKUP_DIRECTORY } from "./agent-instructions.js";
import { type ReconcilableAgent, resolveWritableManagedRoot } from "./instruction-bundle-reconcile.js";
import { type CanonicalVersionEntry, sha256OfContent } from "./instruction-canonical-versions.js";
import { instructionOverlayPathFor, isInstructionOverlayPath } from "./instruction-overlay.js";
import {
  type InstructionProvenance,
  type InstructionProvenancePriorEntry,
  type InstructionProvenanceStamp,
  applyInstructionProvenanceStamps,
  canonicalAssetPathFor,
  instructionProvenanceForFile,
} from "./instruction-provenance.js";

/**
 * Operator adopt: move ONE agent's ONE product-owned instruction file onto the
 * managed canonical lifecycle, after preserving its exact current bytes.
 *
 * Why this exists at all. The reconcile may only rewrite a file whose bytes are
 * provably an earlier version the product shipped. That is the correct default,
 * and it is also why the reconcile declines to fix the exact agent that
 * motivated the whole program: the hosted founder Proxy runs a SOUL.md matching
 * no shipped version (sha256 `488dc2e5…`, 2,802 bytes, which is
 * `proxy-soul@v2` plus three hand-added lines), so it classifies
 * `unknown_provenance` and is quarantined forever. Adopt is the explicit,
 * evidenced, one-agent-at-a-time escape hatch out of that quarantine.
 *
 * 🔒 FOUNDER DECISION 1, verbatim, which is the authorization for this module
 * and also its boundary:
 *
 *   "APPROVED: explicitly adopt the known hosted Proxy into the managed
 *   canonical persona lifecycle. Preserve its pre-adoption state, never
 *   downgrade, and do not generalize this into automatic adoption of
 *   unknown-provenance agents."
 *
 * 🔒 FOUNDER DECISION 2, verbatim, which is why adopt may also write an
 * overlay:
 *
 *   "Proxy may propose/write tenant-owned persona overlay changes through the
 *   governed User Model/reflection path. It may never modify canonical
 *   product-owned SOUL content. Overlay mutations must retain
 *   provenance/history and remain independently removable/resettable.
 *   Reconciliation must never overwrite the overlay."
 *
 * ❌ THIS IS NOT A FLEET OPERATION, and must not become one by accident.
 *
 * There is no "adopt all unknown", no batching, no agent list, no mode flag
 * that adopts implicitly, and nothing here is reachable from the startup sweep,
 * from `ensureFacilitatorInstructionBundle`, or from any request path other
 * than the operator's own explicit POST. The founder's reasoning is the second
 * half of decision 1: adopt is the one write in this program that can destroy
 * content the product cannot reproduce, so the blast radius has to stay at one
 * agent and one file that a human looked at. A file whose bytes match nothing
 * the product shipped is tenant property by default; the ONLY thing that makes
 * this specific one safe to replace is that a human read the diff and decided.
 * Generalizing that decision to files nobody has read discards the entire
 * evidence basis for it. If fleet adoption is ever wanted, it is a separate,
 * separately-approved change, not a flag on this one.
 *
 * Order of operations, and why it is that order:
 *
 *   1. classify, and refuse unless the bytes are genuinely adoptable
 *   2. back up the live bytes, and abort the whole operation if that fails
 *   3. write the tenant overlay (only when absent, never over an existing one)
 *   4. replace the product-owned file with the current canonical, atomically
 *   5. record provenance with origin "adopt", retaining the pre-adopt entry
 *
 * The backup is first because it is the only copy of bytes that exist nowhere
 * else. The overlay is written before the canonical replacement so the failure
 * direction is safe: if step 4 fails after step 3, the tenant line exists twice
 * (in the old file and in the overlay) rather than zero times.
 */

/**
 * Directory inside the managed bundle root holding pre-adopt backups. Declared
 * in `agent-instructions.ts` because that module is the file surface that has
 * to enforce read-only on it, and re-exported here because this is the module
 * that writes them.
 */
export { INSTRUCTION_BACKUP_DIRECTORY };

/** Activity-log action recorded for a real adopt. */
export const INSTRUCTION_ADOPT_ACTIVITY_ACTION = "agent.instructions_file_adopted";

/** Agent shape adopt needs. Identical to the reconcile's, deliberately. */
export type AdoptableAgent = ReconcilableAgent;

export type InstructionAdoptRefusalCode =
  /** The agent has no managed bundle this action may write into. */
  | "no_managed_bundle"
  /** The requested path is not a product-owned file of this agent's bundle. */
  | "unknown_bundle_file"
  /** The manifest ships nothing at that path, so there is no canonical to adopt. */
  | "not_canonical"
  /** No file on disk. Seeding an absent file is the materialize path's job. */
  | "file_absent"
  /** Already byte-identical to the version this build ships. */
  | "already_current"
  /** Recognised bytes that the current canonical does not supersede. */
  | "would_downgrade"
  /** The shipped asset does not hash to the version the manifest calls current. */
  | "canonical_mismatch"
  /** Backstop: a classification this action has no rule for. Never adoptable. */
  | "not_adoptable"
  /** An overlay already exists at that path, and adopt never overwrites one. */
  | "overlay_exists";

export type InstructionAdoptRefusal = {
  code: InstructionAdoptRefusalCode;
  message: string;
};

export type InstructionAdoptVersionSummary = {
  version: string | null;
  sha256: string;
  bytes: number;
};

export type InstructionAdoptPlan = {
  agentId: string;
  companyId: string;
  /**
   * The instant this plan was computed, and the instant the backup path is
   * derived from. Echo it back as `at` on the real run to make the previewed
   * backup path literally the path the run writes; omit it and the run picks
   * its own instant, so the previewed path is only illustrative. It names the
   * backup and nothing else: provenance is stamped at write time, never from
   * this value.
   */
  at: string;
  /** Bundle-relative path of the product-owned file, for example `SOUL.md`. */
  filePath: string;
  /** Canonical lineage, for example `proxy/SOUL.md`. Null when it tracks none. */
  assetPath: string | null;
  adoptable: boolean;
  refusal: InstructionAdoptRefusal | null;
  classification: InstructionFileClassification | null;
  /** What is on disk now, and would be backed up then overwritten. */
  from: InstructionAdoptVersionSummary | null;
  /** The canonical version that would be written. */
  to: InstructionAdoptVersionSummary | null;
  /** Where the pre-adopt bytes would be preserved. */
  backup: { path: string; bytes: number } | null;
  /** The tenant overlay this operation would write, when one was supplied. */
  overlay: { path: string; bytes: number; exists: boolean } | null;
  /** Every bundle-relative path this operation would write, in write order. */
  writes: string[];
};

export type InstructionAdoptOutcome =
  /** Dry run. The plan is what would happen; nothing was written. */
  | "planned"
  /** The canonical file was replaced. */
  | "adopted"
  /** A guard declined. Nothing was written. */
  | "refused"
  /** The file changed between classification and write. Nothing was replaced. */
  | "raced";

export type InstructionAdoptResult = {
  outcome: InstructionAdoptOutcome;
  dryRun: boolean;
  plan: InstructionAdoptPlan;
  /** Bundle-relative path of the backup actually written. */
  backupPath: string | null;
  /** Bundle-relative overlay path actually written. */
  overlayPath: string | null;
  /** The provenance document persisted, or null when nothing was written. */
  provenance: InstructionProvenance | null;
  /**
   * False when the files are correct on disk but the record could not be
   * saved. The next reconcile recomputes from the bytes, so this is a
   * reporting gap rather than a correctness one, but the operator is told.
   */
  provenanceRecorded: boolean;
};

/** `SOUL.md` -> `.backup/SOUL.md.2026-08-07T09-15-00-000Z`. */
export function instructionBackupPathFor(filePath: string, at: Date): string {
  return `${INSTRUCTION_BACKUP_DIRECTORY}/${filePath}.${at.toISOString().replace(/[:.]/g, "-")}`;
}

/**
 * The single adoptability predicate, so "may we overwrite these bytes?" is
 * decided in exactly one place.
 *
 * ✅ Unrecognised bytes (`customized`, `unknown_provenance`) are adoptable
 *    BECAUSE a human is deciding about them right now and their exact bytes are
 *    about to be preserved. That is the whole purpose of this action.
 * ✅ An earlier shipped version is adoptable: the reconcile would do the same
 *    thing unattended, and an operator should not have to wait for a sweep.
 *    It carries the reconcile's own extra condition, `upgradeTo !== null`
 *    (compare `isReconcilable`), so the two paths cannot end up disagreeing
 *    about what supersedes what.
 * ❌ `pristine_divergent` is refused. Those bytes are a version the product
 *    shipped that the current one does not supersede (newer, or branch-only),
 *    so writing the current version over them is a DOWNGRADE. This is the
 *    "never downgrade" half of the founder decision.
 * ❌ `pristine_current` is refused rather than treated as a no-op: see
 *    `adoptInstructionFile` for why a second adopt is an error and not a
 *    silent success.
 */
export function isAdoptableClassification(
  result: InstructionFileClassificationResult,
): boolean {
  return (result.classification === "pristine_stale" && result.upgradeTo !== null)
    || result.classification === "customized"
    || result.classification === "unknown_provenance";
}

function refusalForClassification(
  result: InstructionFileClassificationResult,
): InstructionAdoptRefusal | null {
  switch (result.classification) {
    case "absent":
      return {
        code: "file_absent",
        message: "no file on disk to adopt; seeding a missing bundle file is the materialize path's job",
      };
    case "not_canonical":
      return { code: "not_canonical", message: result.reason };
    case "pristine_current":
      return {
        code: "already_current",
        message: `already ${result.currentVersion?.version ?? "the current canonical version"}, so there is nothing to adopt`,
      };
    case "pristine_divergent":
      return { code: "would_downgrade", message: result.reason };
    // Listed rather than defaulted: a new classification must be a compile
    // error here, not silently inherit whichever refusal happens to be last.
    case "pristine_stale":
    case "customized":
    case "unknown_provenance":
      return null;
  }
}

function versionSummary(content: string, version: CanonicalVersionEntry | null): InstructionAdoptVersionSummary {
  return {
    version: version?.version ?? null,
    sha256: sha256OfContent(content),
    bytes: Buffer.byteLength(content, "utf8"),
  };
}

function refusedPlan(
  base: Omit<InstructionAdoptPlan, "adoptable" | "refusal">,
  refusal: InstructionAdoptRefusal,
): InstructionAdoptPlan {
  return { ...base, adoptable: false, refusal, backup: null, writes: [] };
}

/**
 * Everything the operator should see before authorizing a real run: what would
 * be backed up, what would be overwritten with which version, and what would be
 * written to the overlay. Reads the filesystem, writes nothing.
 */
export async function planInstructionFileAdoption(input: {
  agent: AdoptableAgent;
  filePath: string;
  overlayContent?: string | null;
  now?: Date;
}): Promise<InstructionAdoptPlan> {
  const now = input.now ?? new Date();
  const filePath = input.filePath.trim();
  const overlayContent = input.overlayContent?.trim() ? input.overlayContent : null;
  const assetRole = resolveDefaultAgentInstructionsBundleRole(input.agent.role);

  const base: Omit<InstructionAdoptPlan, "adoptable" | "refusal"> = {
    agentId: input.agent.id,
    companyId: input.agent.companyId,
    at: now.toISOString(),
    filePath,
    assetPath: null,
    classification: null,
    from: null,
    to: null,
    backup: null,
    overlay: null,
    writes: [],
  };

  // The path is operator-supplied, so it is checked against the shipped file
  // list rather than sanitized: adopt can only ever name a product-owned file
  // of this agent's own bundle, which makes traversal and overlay targeting
  // unrepresentable rather than merely rejected.
  if (isInstructionOverlayPath(filePath)) {
    return refusedPlan(base, {
      code: "not_canonical",
      message: "overlay content is tenant property and is never replaced with a canonical version",
    });
  }
  if (!defaultAgentBundleFileNames(assetRole).includes(filePath)) {
    return refusedPlan(base, {
      code: "unknown_bundle_file",
      message: `${filePath} is not a product-owned file of the ${assetRole} bundle`,
    });
  }

  const managedRoot = await resolveWritableManagedRoot(input.agent).catch(() => null);
  if (!managedRoot) {
    return refusedPlan(base, {
      code: "no_managed_bundle",
      message: "agent has no managed instructions bundle this action may write",
    });
  }

  const assetPath = canonicalAssetPathFor(assetRole, filePath);
  const absolutePath = path.join(managedRoot, filePath);
  const liveContent = await fs.readFile(absolutePath, "utf8").catch(() => null);
  const classification = classifyInstructionFile({
    assetPath,
    liveContent,
    record: instructionProvenanceForFile(input.agent.instructionsProvenance, filePath),
  });

  const classified: Omit<InstructionAdoptPlan, "adoptable" | "refusal"> = {
    ...base,
    assetPath,
    classification: classification.classification,
    from: liveContent === null ? null : versionSummary(liveContent, classification.matchedVersion),
  };

  const classificationRefusal = refusalForClassification(classification);
  if (classificationRefusal) return refusedPlan(classified, classificationRefusal);
  if (!isAdoptableClassification(classification) || !classification.currentVersion) {
    // Backstop for the states `refusalForClassification` returns null on but
    // the predicate still rejects, today only a `pristine_stale` verdict with
    // no authorized upgrade target. Never labelled a downgrade, because it may
    // not be one.
    return refusedPlan(classified, { code: "not_adoptable", message: classification.reason });
  }

  const canonicalContent = (await loadDefaultAgentInstructionsBundle(assetRole))[filePath];
  if (canonicalContent === undefined) {
    return refusedPlan(classified, {
      code: "canonical_mismatch",
      message: "the shipped bundle has no content at this path",
    });
  }
  const to = versionSummary(canonicalContent, classification.currentVersion);
  // The manifest is the oracle for "which version is this", so shipped bytes
  // that do not hash to the entry marked current mean the build is carrying a
  // stale asset copy. Adopting from it would write a version nobody can name.
  if (to.sha256 !== classification.currentVersion.sha256) {
    return refusedPlan({ ...classified, to }, {
      code: "canonical_mismatch",
      message: `the shipped ${filePath} does not hash to ${classification.currentVersion.version}`,
    });
  }

  const overlayPath = instructionOverlayPathFor(filePath);
  const overlayExists = Boolean(await fs.stat(path.join(managedRoot, overlayPath)).catch(() => null));
  const overlay = overlayContent === null
    ? null
    : { path: overlayPath, bytes: Buffer.byteLength(overlayContent, "utf8"), exists: overlayExists };
  if (overlay && overlayExists) {
    return refusedPlan({ ...classified, to, overlay }, {
      code: "overlay_exists",
      message: `${overlayPath} already exists; edit it through the instructions file PUT rather than adopting over it`,
    });
  }

  const backup = {
    path: instructionBackupPathFor(filePath, now),
    bytes: classified.from?.bytes ?? 0,
  };
  return {
    ...classified,
    to,
    adoptable: true,
    refusal: null,
    backup,
    overlay,
    writes: [backup.path, ...(overlay ? [overlay.path] : []), filePath],
  };
}

/**
 * Create a file that must not already exist, and throw if it does.
 *
 * `wx` is the guard, not a nicety. Both callers checked for the file during
 * planning, and nothing stops another writer creating it in the window between
 * that check and this write, so the write itself has to refuse. Both files it
 * creates hold content that cannot be reproduced: a backup is the only copy of
 * the pre-adopt bytes, and an overlay is tenant property that, unlike a
 * product-owned file, has no backup of its own.
 */
async function createFileExclusively(
  absolutePath: string,
  content: string,
  onCollision: string,
): Promise<void> {
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  try {
    await fs.writeFile(absolutePath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    // A collision is a refusal, not a crash. It is reachable in the supervised
    // flow: a `raced` abort can leave a backup behind, and re-posting the same
    // request (same `at`, so the same filename) lands here. Rethrowing the raw
    // EEXIST would surface as an opaque 500 with no message, in the middle of
    // an irreversible operation, which is the worst possible moment to tell an
    // operator nothing.
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw conflict(onCollision);
    throw error;
  }
}

/**
 * Preserve the exact live bytes, and prove they landed.
 *
 * Fails closed by design: every caller treats a throw here as "abort the whole
 * adopt", because a replacement whose backup did not survive is exactly the
 * irreversible write this action exists to avoid. The read-back compares hashes
 * so a short or partial write cannot pass as a successful preservation.
 */
async function writeInstructionBackup(input: {
  managedRoot: string;
  backupPath: string;
  content: string;
}): Promise<void> {
  const absolutePath = path.join(input.managedRoot, input.backupPath);
  await createFileExclusively(
    absolutePath,
    input.content,
    `${input.backupPath} already exists, so this adopt would overwrite a preserved copy. `
    + "Re-run without `at`, or with a different one, to write a new backup.",
  );
  try {
    const readBack = await fs.readFile(absolutePath, "utf8");
    if (sha256OfContent(readBack) !== sha256OfContent(input.content)) {
      throw new Error(`backup at ${input.backupPath} does not match the bytes it was meant to preserve`);
    }
  } catch (error) {
    // Remove what we just created. A half-written backup is indistinguishable
    // by filename from a good one, so leaving it behind would hand a later
    // restore a truncated persona while looking like preservation worked. Safe
    // to delete unconditionally here: the exclusive create above proves this
    // file did not exist a moment ago, so it is ours and nobody else's.
    await fs.rm(absolutePath, { force: true }).catch(() => {});
    throw error;
  }
}

/** Write via a temporary file and rename, so no reader ever sees a partial file. */
async function writeFileAtomically(absolutePath: string, content: string): Promise<void> {
  const tempPath = `${absolutePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(tempPath, content, "utf8");
    await fs.rename(tempPath, absolutePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** True when the file on disk still hashes to what the plan classified. */
async function stillMatches(absolutePath: string, expectedSha256: string): Promise<boolean> {
  const content = await fs.readFile(absolutePath, "utf8").catch(() => null);
  return content !== null && sha256OfContent(content) === expectedSha256;
}

/**
 * Adopt one file for one agent. Explicit, operator-authorized, never automatic.
 *
 * A second adopt of the same file is REFUSED (`already_current`) rather than
 * being idempotent, and that refusal is load bearing rather than tidiness.
 * Adopt always supplies `previous` from the LIVE bytes, so a second run would
 * retain the bytes it finds, which by then are the canonical ones: the entry
 * holding the pre-adoption sha would be overwritten and the only durable record
 * of what the agent ran before adoption would be gone. It would also deposit a
 * second backup containing nothing but canonical content. An operator clicking
 * twice should be told the agent is already adopted, not handed a second
 * successful-looking write that quietly erases the audit trail the first one
 * created. Nothing is lost by refusing: once the file is current the reconcile
 * keeps it current, and overlay edits go through the ordinary board-actor PUT.
 */
export async function adoptInstructionFile(
  db: Db,
  agent: AdoptableAgent,
  input: { filePath: string; overlayContent?: string | null; dryRun?: boolean; now?: Date },
): Promise<InstructionAdoptResult> {
  // 🔒 Two distinct instants, and collapsing them is a defect rather than a
  // simplification. `planInstant` is caller-supplied so a preview and the run
  // it authorizes agree on ONE thing, the backup filename. It must never reach
  // the provenance record: those stamps are the durable audit of when this
  // agent was adopted, so they are taken at write time, from this process. Fed
  // the caller's value they would record the preview's clock even in intended
  // use, and any clock at all in unintended use.
  const planInstant = input.now ?? new Date();
  const plan = await planInstructionFileAdoption({
    agent,
    filePath: input.filePath,
    overlayContent: input.overlayContent,
    now: planInstant,
  });
  const inert: InstructionAdoptResult = {
    outcome: input.dryRun === true ? "planned" : "refused",
    dryRun: input.dryRun === true,
    plan,
    backupPath: null,
    overlayPath: null,
    provenance: null,
    provenanceRecorded: false,
  };
  if (!plan.adoptable) return { ...inert, outcome: "refused" };
  if (input.dryRun === true) return inert;

  // Re-resolved rather than carried on the plan: a preview may have been
  // rendered minutes ago, and the root is the one thing that decides where
  // every byte below lands.
  const managedRoot = await resolveWritableManagedRoot(agent);
  if (!managedRoot) {
    return {
      ...inert,
      outcome: "refused",
      plan: {
        ...plan,
        adoptable: false,
        refusal: {
          code: "no_managed_bundle",
          message: "agent has no managed instructions bundle this action may write",
        },
      },
    };
  }

  // An adoptable plan always carries all three: the classifier cannot reach an
  // adoptable verdict without a file on disk and a current canonical version.
  const from = plan.from!;
  const to = plan.to!;
  const backup = plan.backup!;

  const absolutePath = path.join(managedRoot, plan.filePath);
  const liveContent = await fs.readFile(absolutePath, "utf8").catch(() => null);
  if (liveContent === null || sha256OfContent(liveContent) !== from.sha256) {
    return { ...inert, outcome: "raced" };
  }
  // Read here, before anything is replaced. This is the only moment the
  // pre-adopt file's own mtime exists, and for an agent with no provenance
  // record it is the only evidence of when those bytes appeared. Reading it
  // after the write would silently record the adopt instant instead.
  const liveMtime = await fs.stat(absolutePath).then((stat) => stat.mtime.toISOString()).catch(() => "");

  // Step 2: preserve, and abort everything if preservation fails.
  await writeInstructionBackup({ managedRoot, backupPath: backup.path, content: liveContent });

  // Step 3: the tenant's own words, written before the product's, so a failure
  // after this point duplicates them rather than dropping them.
  const stamps: InstructionProvenanceStamp[] = [];
  if (plan.overlay && input.overlayContent) {
    await createFileExclusively(
      path.join(managedRoot, plan.overlay.path),
      input.overlayContent,
      `${plan.overlay.path} was created after this operation started, and adopt never overwrites `
      + "tenant overlay content. Edit it through the instructions file PUT instead.",
    );
    stamps.push({
      filePath: plan.overlay.path,
      // Null: the manifest ships nothing under `overlay/`, so this content can
      // never be matched to a shipped version and is permanently tenant
      // property that no reconcile may touch.
      assetPath: null,
      content: input.overlayContent,
      origin: "adopt",
    });
  }

  // Step 4: the product-owned replacement, with the same race check the
  // reconcile uses. A board actor saving an edit between the preview and here
  // must win, because their bytes cannot be reproduced and ours are in the repo.
  if (!(await stillMatches(absolutePath, from.sha256))) {
    return { ...inert, outcome: "raced", backupPath: backup.path };
  }
  const canonicalContent = (await loadDefaultAgentInstructionsBundle(
    resolveDefaultAgentInstructionsBundleRole(agent.role),
  ))[plan.filePath];
  if (canonicalContent === undefined || sha256OfContent(canonicalContent) !== to.sha256) {
    throw new Error(`refusing to adopt ${plan.filePath}: the shipped asset changed since the plan was built`);
  }
  await writeFileAtomically(absolutePath, canonicalContent);

  // Step 5: the pre-adopt entry is built from the LIVE bytes, not from the
  // stored record. The file adopt exists for has no record at all, so deriving
  // `previous` from the record would answer "what was this before?" with
  // nothing on exactly the agent the founder approved this for.
  const existingRecord = instructionProvenanceForFile(agent.instructionsProvenance, plan.filePath);
  const previous: InstructionProvenancePriorEntry = {
    canonicalVersion: from.version,
    sha256: from.sha256,
    origin: existingRecord?.origin ?? "unknown",
    at: existingRecord?.at || liveMtime,
  };
  stamps.push({
    filePath: plan.filePath,
    assetPath: plan.assetPath,
    content: canonicalContent,
    origin: "adopt",
    previous,
  });

  const provenance = applyInstructionProvenanceStamps(agent.instructionsProvenance, stamps, new Date());
  let provenanceRecorded = true;
  try {
    await db
      .update(agents)
      .set({ instructionsProvenance: provenance, updatedAt: new Date() })
      .where(eq(agents.id, agent.id));
  } catch (error) {
    provenanceRecorded = false;
    logger.warn(
      { err: error, agentId: agent.id, filePath: plan.filePath },
      "adopted an instruction file but failed to record provenance",
    );
  }

  logger.info(
    {
      agentId: agent.id,
      companyId: agent.companyId,
      filePath: plan.filePath,
      fromVersion: from.version,
      fromSha256: from.sha256,
      toVersion: to.version,
      backupPath: backup.path,
      overlayPath: plan.overlay?.path ?? null,
      provenanceRecorded,
    },
    "adopted a materialized instruction file into the canonical lifecycle",
  );

  return {
    outcome: "adopted",
    dryRun: false,
    plan,
    backupPath: backup.path,
    overlayPath: plan.overlay?.path ?? null,
    provenance,
    provenanceRecorded,
  };
}
