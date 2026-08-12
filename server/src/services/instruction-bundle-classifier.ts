import {
  type CanonicalVersionEntry,
  canonicalVersionsFor,
  currentCanonicalVersion,
  lookupCanonicalVersion,
  sha256OfContent,
} from "./instruction-canonical-versions.js";
import {
  type InstructionProvenanceFileRecord,
} from "./instruction-provenance.js";

/**
 * Classify one materialized instruction-bundle file against the canonical
 * version manifest. Pure: the live bytes and the provenance record go in, a
 * verdict comes out, and nothing on disk or in the database is touched.
 *
 * This is the safety oracle the reconcile is built on, so the two ways it can
 * be wrong are the two ways the reconcile can destroy content:
 *
 * 🔒 1. "Not current" is NOT "older". The manifest records every distinct blob
 *    that ever existed at an asset path, including blobs that only ever existed
 *    on a branch. Those are SIBLINGS of the shipped lineage, not ancestors of
 *    it, and several of them are newer and larger than the version this build
 *    ships: `proxy-soul@v15` is the 13,902 byte variant from
 *    `origin/fix/execution-integrity`, already materialized into dozens of
 *    agents, while the current `origin/main` version is 12,690 bytes. A
 *    classifier that read "not current" as "stale, upgrade it" would replace
 *    those agents' doctrine with a SMALLER file and log it as a successful
 *    upgrade. Only an entry on the shipped lineage that precedes the current
 *    entry is reconcilable; everything else that the manifest recognises is
 *    `pristine_divergent` and is left alone.
 *
 * 🔒 2. Unrecognised bytes are tenant property, always. Content that hashes to
 *    no manifest entry is `customized` (we have a record, so someone edited it
 *    after we wrote it) or `unknown_provenance` (we have no record at all).
 *    Both fail closed: they are never written, in any mode, and are surfaced
 *    for an explicit operator decision instead. The two labels differ only in
 *    what they tell an operator, never in what the reconcile is allowed to do.
 *
 * The provenance record is an input to the labelling, never to the safety
 * decision. Every verdict is computed from the live bytes, because a record
 * saying "pristine" can be stale the moment an agent writes into its own bundle
 * directory outside the API.
 */

/**
 * The shipped lineage. Deliberately just `origin/main`: the historical
 * `origin/master` commits recorded in the manifest are NOT ancestors of
 * `origin/main` (verified with `git merge-base --is-ancestor`), so that older
 * history is a divergent lineage too, not an earlier part of this one.
 */
const SHIPPED_LINEAGE_REFS: ReadonlySet<string> = new Set(["origin/main"]);

export type InstructionFileClassification =
  /** No file on disk at that path. */
  | "absent"
  /** Byte-identical to the version this build ships. Nothing to do. */
  | "pristine_current"
  /** Byte-identical to an EARLIER version on the shipped lineage. Reconcilable. */
  | "pristine_stale"
  /**
   * Byte-identical to a version the product shipped that is NOT an ancestor of
   * the current one: a newer version, or one that only ever existed on a
   * branch. Recognised, never written: writing it would be a downgrade.
   */
  | "pristine_divergent"
  /** Unrecognised bytes, and a provenance record says we wrote something else. */
  | "customized"
  /** Unrecognised bytes and no record. */
  | "unknown_provenance"
  /** The manifest ships nothing at this path (overlay, bespoke hire content). */
  | "not_canonical";

export type InstructionFileClassificationResult = {
  classification: InstructionFileClassification;
  /** sha256 of the live bytes, null when the file is absent. */
  liveSha256: string | null;
  /** The manifest entry the live bytes match, if any. */
  matchedVersion: CanonicalVersionEntry | null;
  /** The version this build ships at that asset path. */
  currentVersion: CanonicalVersionEntry | null;
  /**
   * The version a reconcile is permitted to write over these bytes. Non-null
   * ONLY for `pristine_stale`: this field is the write authorization.
   */
  upgradeTo: CanonicalVersionEntry | null;
  /** Not running the version this build ships. */
  behind: boolean;
  /** Recognised bytes that a human must decide about before anything changes. */
  needsAttention: boolean;
  /** Short machine-stable explanation, logged verbatim by the reconcile. */
  reason: string;
};

export type ClassifyInstructionFileInput = {
  /**
   * Canonical lineage this file tracks, relative to `onboarding-assets/`
   * (for example `proxy/SOUL.md`). Null when the file tracks none.
   */
  assetPath: string | null;
  /** The exact bytes on disk, or null when the file is absent. */
  liveContent: string | null;
  /** The stored provenance record for this file, or null when there is none. */
  record: InstructionProvenanceFileRecord | null;
};

/**
 * The version that genuinely supersedes `entry`, or null when nothing does.
 *
 * Superseding requires BOTH conditions, and dropping either one is the
 * downgrade defect: the entry must sit on the shipped lineage, and it must
 * precede the current entry in the version list (which is kept in `shipped`
 * order). A branch-only entry is a sibling of the lineage rather than an
 * ancestor, no matter how old it is, and an entry after the current one is
 * newer.
 *
 * Takes the version list rather than reading the manifest so the ordering half
 * of the rule is testable. The shipped manifest happens to contain no
 * shipped-lineage entry that sorts after `current`, so against real data today
 * the ordering check never fires and a test using only the real manifest cannot
 * tell whether it is there. The state it defends against is a manifest where a
 * new shipped version was appended but the `current` flag was never moved, at
 * which point every agent already on the new version would be pulled back to
 * the old one.
 */
export function findSupersedingVersion(
  versions: readonly CanonicalVersionEntry[],
  entry: CanonicalVersionEntry,
): CanonicalVersionEntry | null {
  const current = versions.find((candidate) => candidate.current === true) ?? null;
  if (!current || current.version === entry.version) return null;
  if (!SHIPPED_LINEAGE_REFS.has(entry.ref)) return null;

  const entryIndex = versions.findIndex((candidate) => candidate.version === entry.version);
  const currentIndex = versions.findIndex((candidate) => candidate.version === current.version);
  if (entryIndex < 0 || currentIndex < 0 || entryIndex >= currentIndex) return null;
  return current;
}

/** `findSupersedingVersion` against the shipped manifest for `assetPath`. */
export function resolveSupersedingVersion(
  assetPath: string,
  entry: CanonicalVersionEntry,
): CanonicalVersionEntry | null {
  return findSupersedingVersion(canonicalVersionsFor(assetPath), entry);
}

export function classifyInstructionFile(
  input: ClassifyInstructionFileInput,
): InstructionFileClassificationResult {
  const { assetPath, liveContent, record } = input;
  const currentVersion = assetPath ? currentCanonicalVersion(assetPath) : null;

  const base = {
    liveSha256: liveContent === null ? null : sha256OfContent(liveContent),
    matchedVersion: null as CanonicalVersionEntry | null,
    currentVersion,
    upgradeTo: null as CanonicalVersionEntry | null,
    behind: false,
    needsAttention: false,
  };

  if (!assetPath || !currentVersion) {
    return {
      ...base,
      classification: "not_canonical",
      reason: "the manifest ships nothing at this path, so the file is tenant property",
    };
  }

  if (liveContent === null || base.liveSha256 === null) {
    return { ...base, classification: "absent", behind: true, reason: "no file on disk" };
  }

  const matchedVersion = lookupCanonicalVersion(assetPath, base.liveSha256);

  if (!matchedVersion) {
    return record
      ? {
        ...base,
        classification: "customized",
        behind: true,
        needsAttention: true,
        reason: `content differs from the ${record.canonicalVersion ?? "unversioned"} bytes recorded for this file`,
      }
      : {
        ...base,
        classification: "unknown_provenance",
        behind: true,
        needsAttention: true,
        reason: "content matches no version the product ever shipped and there is no record of writing it",
      };
  }

  if (matchedVersion.current === true) {
    return {
      ...base,
      matchedVersion,
      classification: "pristine_current",
      reason: `already ${matchedVersion.version}`,
    };
  }

  const upgradeTo = resolveSupersedingVersion(assetPath, matchedVersion);
  if (!upgradeTo) {
    return {
      ...base,
      matchedVersion,
      classification: "pristine_divergent",
      behind: true,
      needsAttention: true,
      reason:
        `${matchedVersion.version} (${matchedVersion.ref}) is not an ancestor of ${currentVersion.version}; `
        + "writing the current version over it would be a downgrade",
    };
  }

  return {
    ...base,
    matchedVersion,
    classification: "pristine_stale",
    upgradeTo,
    behind: true,
    reason: `${matchedVersion.version} is superseded by ${upgradeTo.version} on the shipped lineage`,
  };
}

/**
 * The single authorization predicate for writing over a materialized file.
 * A reconcile must call this rather than testing the classification inline, so
 * there is exactly one place where "may we overwrite these bytes?" is decided.
 */
export function isReconcilable(result: InstructionFileClassificationResult): boolean {
  return result.classification === "pristine_stale" && result.upgradeTo !== null;
}
