import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { agentInstructionsService } from "./agent-instructions.js";
import {
  type DefaultAgentBundleRole,
  defaultAgentBundleFileNames,
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "./default-agent-instructions.js";
import {
  type InstructionFileClassificationResult,
  classifyInstructionFile,
  isReconcilable,
} from "./instruction-bundle-classifier.js";
import { sha256OfContent } from "./instruction-canonical-versions.js";
import { isInstructionOverlayPath } from "./instruction-overlay.js";
import {
  applyInstructionProvenanceStamps,
  canonicalAssetPathFor,
  instructionProvenanceForFile,
} from "./instruction-provenance.js";

/**
 * Refresh materialized instruction bundles toward the canonical version this
 * build ships.
 *
 * The defect this closes: a bundle is written once, at agent creation, with
 * `replaceExisting: false`, and `ensureFacilitatorInstructionBundle` only ever
 * checked that SOUL.md was READABLE, not that it was current. A persona was
 * therefore frozen for the life of the agent, and hosted Proxy has been running
 * a file from 2026-07-31 against a canonical that has moved on many versions.
 *
 * What this may do, stated as narrowly as it is implemented:
 *
 * ✅ Replace a file whose exact bytes are a version the product shipped EARLIER
 *    on the shipped lineage, with the version this build ships.
 * ❌ Everything else. Unrecognised bytes are never written, in any mode, ever.
 *    Bytes matching a version that is newer or branch-only are never written,
 *    because that would be a downgrade. Tenant overlay files are never written.
 *    Missing files are never created here: seeding is the existing
 *    materialize paths' job, and creating files across the fleet is a different
 *    risk that this slice does not take.
 *
 * Three properties the implementation depends on:
 *
 * 🔒 The provenance record is never trusted. Every verdict is computed from the
 *    live bytes on disk, because agents write into their own bundle
 *    directories outside the API and a record can be stale.
 * 🔒 The file is re-read and re-hashed immediately before the rename, and the
 *    write is abandoned if it changed since classification. That closes the
 *    window where a board actor saves an edit mid-sweep.
 * 🔒 `materializeManagedBundle({ replaceExisting: true })` is never reachable
 *    from here. It removes the whole managed root, including files the agent
 *    itself wrote and the tenant overlay.
 *
 * Off by default. This changes the identity of every facilitator agent in every
 * tenant on the next boot, which is the highest blast radius change in this
 * program, so it ships inert and is opted into per environment after an observe
 * census has been read.
 */

export const INSTRUCTION_RECONCILE_MODE_ENV = "PAPERCLIP_INSTRUCTION_RECONCILE_MODE";

export type InstructionReconcileMode =
  /** Default. Scans nothing, writes nothing. */
  | "off"
  /** Classifies and logs the whole fleet. Writes nothing at all, on disk or in the database. */
  | "observe"
  /** Additionally upgrades files that are provably an earlier shipped version. */
  | "enforce";

/**
 * Read at call time, not at import time, so flipping the environment variable
 * takes effect on the next boot without a code change, and so the kill switch
 * is a restart rather than a deploy.
 *
 * Anything unrecognised resolves to `off`. A typo must not silently enable a
 * fleet-wide write.
 */
export function resolveInstructionReconcileMode(
  raw: string | undefined = process.env[INSTRUCTION_RECONCILE_MODE_ENV],
): InstructionReconcileMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "observe") return "observe";
  if (normalized === "enforce") return "enforce";
  return "off";
}

export type InstructionFileOutcome =
  /** Already the version this build ships. */
  | "up_to_date"
  /** Rewritten to the current canonical version. */
  | "upgraded"
  /** Reconcilable, but the mode does not permit writing. */
  | "would_upgrade"
  /** Recognised bytes that are not an ancestor of current. Left alone. */
  | "preserved_divergent"
  /** Unrecognised bytes with a record of a different write. Left alone. */
  | "preserved_customized"
  /** Unrecognised bytes with no record. Left alone. */
  | "preserved_unknown"
  /** No file on disk. Left alone: seeding is not this reconcile's job. */
  | "absent"
  /** The manifest ships nothing at this path. */
  | "not_canonical"
  /** The file changed between classification and write. Left alone. */
  | "raced"
  /** The read or the write failed. */
  | "failed";

export type InstructionFileDecision = {
  filePath: string;
  outcome: InstructionFileOutcome;
  classification: InstructionFileClassificationResult["classification"];
  fromVersion: string | null;
  toVersion: string | null;
  reason: string;
};

export type InstructionAgentReconcileResult = {
  agentId: string;
  companyId: string;
  /** Set when the agent has no managed bundle this reconcile may operate on. */
  unresolvableReason?: string;
  decisions: InstructionFileDecision[];
};

export type InstructionBundleReconcileSummary = {
  mode: InstructionReconcileMode;
  scanned: number;
  unresolvable: number;
  upToDate: number;
  upgraded: number;
  wouldUpgrade: number;
  preservedDivergent: number;
  preservedCustomized: number;
  preservedUnknown: number;
  absent: number;
  notCanonical: number;
  raced: number;
  failed: number;
  upgradedAgentIds: string[];
  /** Agents holding at least one file a human must decide about. */
  needsAttentionAgentIds: string[];
};

/**
 * The single write-authorization point. Every guard that protects tenant
 * content is evaluated here, in this order, so there is one place to read and
 * one place to review rather than a condition repeated at each call site.
 */
export function planInstructionFileWrite(input: {
  mode: InstructionReconcileMode;
  filePath: string;
  result: InstructionFileClassificationResult;
}): { write: boolean; reason: string } {
  if (isInstructionOverlayPath(input.filePath)) {
    return { write: false, reason: "tenant overlay content is never written by the product" };
  }
  if (!isReconcilable(input.result)) {
    return { write: false, reason: input.result.reason };
  }
  if (input.mode !== "enforce") {
    return { write: false, reason: `reconcile mode is ${input.mode}, so nothing is written` };
  }
  return { write: true, reason: input.result.reason };
}

function outcomeForSkip(result: InstructionFileClassificationResult): InstructionFileOutcome {
  switch (result.classification) {
    case "pristine_current": return "up_to_date";
    case "pristine_stale": return "would_upgrade";
    case "pristine_divergent": return "preserved_divergent";
    case "customized": return "preserved_customized";
    case "unknown_provenance": return "preserved_unknown";
    case "absent": return "absent";
    case "not_canonical": return "not_canonical";
  }
}

/**
 * Atomic, race-checked replacement of one materialized file.
 *
 * Re-asserts its own preconditions rather than trusting the caller: this
 * function is the last thing standing between a classification bug and a
 * destroyed tenant file, so it refuses outright rather than logging.
 */
export async function upgradeInstructionFile(input: {
  mode: InstructionReconcileMode;
  absolutePath: string;
  filePath: string;
  result: InstructionFileClassificationResult;
  canonicalContent: string;
}): Promise<"upgraded" | "raced" | "failed"> {
  const plan = planInstructionFileWrite(input);
  if (!plan.write || input.result.liveSha256 === null) {
    throw new Error(
      `refusing to write ${input.filePath}: ${plan.reason}`,
    );
  }
  if (sha256OfContent(input.canonicalContent) !== input.result.upgradeTo?.sha256) {
    throw new Error(
      `refusing to write ${input.filePath}: content does not hash to ${input.result.upgradeTo?.version}`,
    );
  }

  // Re-read and re-hash immediately before the rename. A board actor saving an
  // edit, or the agent writing its own file, between classification and here
  // must win: their bytes are content we cannot reproduce, ours are in the repo.
  const currentContent = await fs.readFile(input.absolutePath, "utf8").catch(() => null);
  if (currentContent === null || sha256OfContent(currentContent) !== input.result.liveSha256) {
    return "raced";
  }

  const tempPath = `${input.absolutePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, input.canonicalContent, "utf8");
    await fs.rename(tempPath, input.absolutePath);
    return "upgraded";
  } catch {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    return "failed";
  }
}

export type ReconcilableAgent = {
  id: string;
  companyId: string;
  name: string;
  role: string;
  adapterConfig: unknown;
  instructionsProvenance: unknown;
};

/**
 * Resolve the managed root the product is allowed to write into. Null when the
 * agent has no managed bundle, or when its configured root is somewhere other
 * than the managed root (an externally-owned directory), which is never ours to
 * rewrite. Shared with the operator adopt action so both writers answer "may we
 * write here at all?" the same way.
 */
export async function resolveWritableManagedRoot(agent: ReconcilableAgent): Promise<string | null> {
  const bundle = await agentInstructionsService().getBundle(agent);
  if (bundle.mode !== "managed") return null;
  if (!bundle.rootPath || bundle.rootPath !== bundle.managedRootPath) return null;
  return bundle.managedRootPath;
}

/** Classify, and if the mode permits it upgrade, one agent's canonical files. */
export async function reconcileAgentInstructionBundle(
  db: Db,
  agent: ReconcilableAgent,
  mode: InstructionReconcileMode = resolveInstructionReconcileMode(),
): Promise<InstructionAgentReconcileResult> {
  const result: InstructionAgentReconcileResult = {
    agentId: agent.id,
    companyId: agent.companyId,
    decisions: [],
  };
  if (mode === "off") {
    result.unresolvableReason = "reconcile mode is off";
    return result;
  }

  const managedRoot = await resolveWritableManagedRoot(agent).catch(() => null);
  if (!managedRoot) {
    result.unresolvableReason = "agent has no managed instructions bundle this reconcile may write";
    return result;
  }

  const assetRole: DefaultAgentBundleRole = resolveDefaultAgentInstructionsBundleRole(agent.role);
  let canonicalFiles: Record<string, string> | null = null;
  const provenanceStamps: Array<{ filePath: string; assetPath: string | null; content: string; origin: "reconcile" }> = [];

  for (const filePath of defaultAgentBundleFileNames(assetRole)) {
    const assetPath = canonicalAssetPathFor(assetRole, filePath);
    const absolutePath = path.join(managedRoot, filePath);
    const liveContent = await fs.readFile(absolutePath, "utf8").catch(() => null);
    const classification = classifyInstructionFile({
      assetPath,
      liveContent,
      record: instructionProvenanceForFile(agent.instructionsProvenance, filePath),
    });

    const plan = planInstructionFileWrite({ mode, filePath, result: classification });
    if (!plan.write) {
      result.decisions.push({
        filePath,
        outcome: outcomeForSkip(classification),
        classification: classification.classification,
        fromVersion: classification.matchedVersion?.version ?? null,
        toVersion: classification.upgradeTo?.version ?? null,
        reason: plan.reason,
      });
      continue;
    }

    canonicalFiles ??= await loadDefaultAgentInstructionsBundle(assetRole);
    const canonicalContent = canonicalFiles[filePath];
    if (canonicalContent === undefined) {
      result.decisions.push({
        filePath,
        outcome: "failed",
        classification: classification.classification,
        fromVersion: classification.matchedVersion?.version ?? null,
        toVersion: classification.upgradeTo?.version ?? null,
        reason: "the shipped bundle has no content at this path",
      });
      continue;
    }

    const written = await upgradeInstructionFile({
      mode,
      absolutePath,
      filePath,
      result: classification,
      canonicalContent,
    }).catch((error: unknown) => {
      logger.warn({ err: error, agentId: agent.id, filePath }, "instruction bundle upgrade refused");
      return "failed" as const;
    });

    if (written === "upgraded") {
      provenanceStamps.push({ filePath, assetPath, content: canonicalContent, origin: "reconcile" });
    }
    result.decisions.push({
      filePath,
      outcome: written,
      classification: classification.classification,
      fromVersion: classification.matchedVersion?.version ?? null,
      toVersion: classification.upgradeTo?.version ?? null,
      reason: written === "raced"
        ? "the file changed between classification and write; the other writer wins"
        : plan.reason,
    });
  }

  if (provenanceStamps.length > 0) {
    try {
      await db
        .update(agents)
        .set({
          instructionsProvenance: applyInstructionProvenanceStamps(
            agent.instructionsProvenance,
            provenanceStamps,
          ),
          updatedAt: new Date(),
        })
        .where(eq(agents.id, agent.id));
    } catch (error) {
      // The files are already correct on disk. A failed record is a reporting
      // gap, not a correctness one: the next sweep recomputes from the bytes.
      logger.warn(
        { err: error, agentId: agent.id },
        "upgraded instruction bundle files but failed to record provenance",
      );
    }
  }

  return result;
}

function emptySummary(mode: InstructionReconcileMode): InstructionBundleReconcileSummary {
  return {
    mode,
    scanned: 0,
    unresolvable: 0,
    upToDate: 0,
    upgraded: 0,
    wouldUpgrade: 0,
    preservedDivergent: 0,
    preservedCustomized: 0,
    preservedUnknown: 0,
    absent: 0,
    notCanonical: 0,
    raced: 0,
    failed: 0,
    upgradedAgentIds: [],
    needsAttentionAgentIds: [],
  };
}

const OUTCOME_COUNTERS: Record<InstructionFileOutcome, keyof InstructionBundleReconcileSummary> = {
  up_to_date: "upToDate",
  upgraded: "upgraded",
  would_upgrade: "wouldUpgrade",
  preserved_divergent: "preservedDivergent",
  preserved_customized: "preservedCustomized",
  preserved_unknown: "preservedUnknown",
  absent: "absent",
  not_canonical: "notCanonical",
  raced: "raced",
  failed: "failed",
};

const NEEDS_ATTENTION_OUTCOMES: ReadonlySet<InstructionFileOutcome> = new Set([
  "preserved_divergent",
  "preserved_customized",
  "preserved_unknown",
]);

/** Fold one agent's decisions into the sweep summary, logging every one of them. */
export function recordInstructionReconcileDecisions(
  summary: InstructionBundleReconcileSummary,
  agentResult: InstructionAgentReconcileResult,
): void {
  summary.scanned += 1;
  if (agentResult.unresolvableReason) {
    summary.unresolvable += 1;
    logger.debug(
      { agentId: agentResult.agentId, companyId: agentResult.companyId, reason: agentResult.unresolvableReason },
      "instruction bundle reconcile skipped an agent",
    );
    return;
  }

  for (const decision of agentResult.decisions) {
    const counter = OUTCOME_COUNTERS[decision.outcome];
    (summary[counter] as number) += 1;

    const context = {
      agentId: agentResult.agentId,
      companyId: agentResult.companyId,
      filePath: decision.filePath,
      outcome: decision.outcome,
      classification: decision.classification,
      fromVersion: decision.fromVersion,
      toVersion: decision.toVersion,
      reason: decision.reason,
    };
    // Every decision is logged, no-ops included, so a sweep can be read back in
    // full rather than inferred from counters.
    logger.debug(context, "instruction bundle reconcile decision");

    if (decision.outcome === "upgraded") {
      if (!summary.upgradedAgentIds.includes(agentResult.agentId)) {
        summary.upgradedAgentIds.push(agentResult.agentId);
      }
      logger.info(context, "upgraded a materialized instruction file to the current canonical version");
    } else if (decision.outcome === "failed" || decision.outcome === "raced") {
      logger.warn(context, "instruction bundle reconcile did not write a file it had planned to write");
    } else if (NEEDS_ATTENTION_OUTCOMES.has(decision.outcome)) {
      if (!summary.needsAttentionAgentIds.includes(agentResult.agentId)) {
        summary.needsAttentionAgentIds.push(agentResult.agentId);
      }
      logger.info(context, "instruction bundle reconcile preserved a file it is not permitted to write");
    }
  }
}

/**
 * Fleet sweep, registered at startup alongside the other reconciles. Fire and
 * forget: it must never fail boot, and one unreadable bundle must never stop
 * the sweep.
 */
export async function reconcileInstructionBundlesOnStartup(
  db: Db,
  mode: InstructionReconcileMode = resolveInstructionReconcileMode(),
): Promise<InstructionBundleReconcileSummary> {
  const summary = emptySummary(mode);
  if (mode === "off") return summary;

  const rows = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      role: agents.role,
      adapterConfig: agents.adapterConfig,
      instructionsProvenance: agents.instructionsProvenance,
    })
    .from(agents);

  for (const row of rows) {
    try {
      recordInstructionReconcileDecisions(
        summary,
        await reconcileAgentInstructionBundle(db, row, mode),
      );
    } catch (error) {
      summary.scanned += 1;
      summary.failed += 1;
      logger.warn(
        { err: error, agentId: row.id, companyId: row.companyId },
        "instruction bundle reconcile failed for one agent; continuing the sweep",
      );
    }
  }

  return summary;
}
