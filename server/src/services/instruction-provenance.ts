import {
  currentCanonicalVersion,
  lookupCanonicalVersion,
  sha256OfContent,
} from "./instruction-canonical-versions.js";

/**
 * Provenance store for materialized instruction bundles.
 *
 * A bundle is written once, at agent creation, from the canonical onboarding
 * assets, and then never refreshed. Nothing records WHICH canonical version was
 * written, so "is this agent behind?" has no answer short of hashing every file
 * on every host. This module is that record: a small json document kept on
 * `agents.instructions_provenance`, one entry per bundle file.
 *
 * 🔒 The record is a CLAIM, never the truth. Agents write into their own bundle
 * directories outside the API (heartbeat flows do exactly this), and a board
 * actor can edit a file through the API at any time, so a record saying
 * "pristine v14" can be stale the moment after it is written. Every consumer
 * MUST recompute the live file hash and compare, which is what separates
 * "still the version we wrote" from "edited since we wrote it". The classifier
 * in `instruction-bundle-classifier.ts` is built on exactly that comparison,
 * and the reconcile re-reads and re-hashes again immediately before it writes.
 *
 * This module is deliberately pure plus one scoped writer: it computes records
 * from the bytes that were actually written (never from a caller-supplied hash,
 * so a record cannot claim a version whose content was not the content on
 * disk), and it merges them into the existing document while retaining the
 * immediately previous entry per file so a refresh stays reversible.
 */

/** How a bundle file came to hold its current bytes. */
export type InstructionProvenanceOrigin =
  /** Written by a day-0 materialize from the canonical assets. */
  | "seed"
  /** Rewritten by the instruction bundle reconcile. */
  | "reconcile"
  /** Written by a board actor through the instructions-bundle file PUT. */
  | "user_edit"
  /** Written by an explicit operator "adopt canonical" action. */
  | "adopt"
  /** Written by a company-portability import. */
  | "import";

export const INSTRUCTION_PROVENANCE_ORIGINS: readonly InstructionProvenanceOrigin[] = [
  "seed",
  "reconcile",
  "user_edit",
  "adopt",
  "import",
] as const;

/**
 * Origin of a RETAINED entry, which is the write origins plus `unknown`.
 *
 * Deliberately not a write origin: nothing may stamp `unknown` as the reason a
 * file holds its current bytes. It exists because the bytes an adopt replaces
 * often predate this record entirely (hosted Proxy was materialized long before
 * provenance existed and has no record at all), and calling those bytes a seed
 * or a user edit would record a guess as fact. The retained entry still carries
 * the exact pre-adopt sha256, which is what makes the pre-adopt state
 * answerable afterwards.
 */
export type InstructionProvenancePriorOrigin = InstructionProvenanceOrigin | "unknown";

export const INSTRUCTION_PROVENANCE_PRIOR_ORIGINS: readonly InstructionProvenancePriorOrigin[] = [
  ...INSTRUCTION_PROVENANCE_ORIGINS,
  "unknown",
] as const;

/** The record retained for the bytes a file held before the most recent write. */
export type InstructionProvenancePriorEntry = {
  canonicalVersion: string | null;
  sha256: string;
  origin: InstructionProvenancePriorOrigin;
  at: string;
};

export type InstructionProvenanceFileRecord = {
  /**
   * Canonical lineage this file tracks, relative to `onboarding-assets/`
   * (for example `proxy/SOUL.md`). Null when the file was not written from a
   * canonical asset, which makes it permanently tenant property.
   */
  assetPath: string | null;
  /** Canonical version whose bytes were written, or null when they match none. */
  canonicalVersion: string | null;
  /** sha256 of the exact bytes written. Derived from content, never supplied. */
  sha256: string;
  bytes: number;
  origin: InstructionProvenanceOrigin;
  /** ISO timestamp of the write. */
  at: string;
  /** The entry this one replaced, retained so a refresh is reversible. */
  previous?: InstructionProvenancePriorEntry;
};

export type InstructionProvenance = {
  version: 1;
  /** Keyed by bundle-relative path, for example `SOUL.md`. */
  files: Record<string, InstructionProvenanceFileRecord>;
};

/** What a caller knows at write time: the path, the bytes, and why. */
export type InstructionProvenanceStamp = {
  /** Bundle-relative path, for example `SOUL.md`. */
  filePath: string;
  /** Canonical lineage, for example `proxy/SOUL.md`. Null for bespoke content. */
  assetPath: string | null;
  /** The exact bytes written. The recorded hash is computed from these. */
  content: string;
  origin: InstructionProvenanceOrigin;
  /**
   * The entry to retain as `previous`, overriding whatever the stored record
   * would have produced. Only adopt supplies it, because adopt is the one write
   * whose prior bytes are known from the LIVE file rather than from a record:
   * an unknown-provenance file has no record to retain, and that is precisely
   * the file adopt exists to replace.
   */
  previous?: InstructionProvenancePriorEntry;
};

export const EMPTY_INSTRUCTION_PROVENANCE: InstructionProvenance = { version: 1, files: {} };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOrigin(value: unknown): InstructionProvenanceOrigin | null {
  return typeof value === "string" && (INSTRUCTION_PROVENANCE_ORIGINS as readonly string[]).includes(value)
    ? (value as InstructionProvenanceOrigin)
    : null;
}

function asPriorOrigin(value: unknown): InstructionProvenancePriorOrigin | null {
  return typeof value === "string" && (INSTRUCTION_PROVENANCE_PRIOR_ORIGINS as readonly string[]).includes(value)
    ? (value as InstructionProvenancePriorOrigin)
    : null;
}

function parsePriorEntry(value: unknown): InstructionProvenancePriorEntry | undefined {
  if (!isRecord(value)) return undefined;
  const sha256 = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
  const origin = asPriorOrigin(value.origin);
  if (!sha256 || !origin) return undefined;
  return {
    canonicalVersion: typeof value.canonicalVersion === "string" ? value.canonicalVersion : null,
    sha256,
    origin,
    at: typeof value.at === "string" ? value.at : "",
  };
}

/**
 * Read a stored provenance document. Tolerant by design: a null column, a
 * hand-edited row, or a document written by a future shape all degrade to
 * "no record for this file", which every consumer treats as fail-closed rather
 * than throwing on a boot path.
 */
export function parseInstructionProvenance(raw: unknown): InstructionProvenance {
  if (!isRecord(raw) || !isRecord(raw.files)) return EMPTY_INSTRUCTION_PROVENANCE;
  const files: Record<string, InstructionProvenanceFileRecord> = {};
  for (const [filePath, value] of Object.entries(raw.files)) {
    if (!isRecord(value)) continue;
    const sha256 = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
    const origin = asOrigin(value.origin);
    if (!sha256 || !origin) continue;
    const previous = parsePriorEntry(value.previous);
    files[filePath] = {
      assetPath: typeof value.assetPath === "string" ? value.assetPath : null,
      canonicalVersion: typeof value.canonicalVersion === "string" ? value.canonicalVersion : null,
      sha256,
      bytes: typeof value.bytes === "number" && Number.isFinite(value.bytes) ? value.bytes : 0,
      origin,
      at: typeof value.at === "string" ? value.at : "",
      ...(previous ? { previous } : {}),
    };
  }
  return { version: 1, files };
}

/** The record for one bundle file, or null when nothing was ever recorded. */
export function instructionProvenanceForFile(
  raw: unknown,
  filePath: string,
): InstructionProvenanceFileRecord | null {
  return parseInstructionProvenance(raw).files[filePath] ?? null;
}

/**
 * Build the record for one write. The canonical version is looked up from the
 * bytes themselves, so a stamp can never claim a version the content does not
 * actually match: if a board actor pastes content that happens to equal a
 * shipped version, that is genuinely what the file now holds.
 */
export function buildInstructionProvenanceRecord(
  stamp: InstructionProvenanceStamp,
  previousRecord: InstructionProvenanceFileRecord | null,
  now: Date = new Date(),
): InstructionProvenanceFileRecord {
  const sha256 = sha256OfContent(stamp.content);
  const matched = stamp.assetPath ? lookupCanonicalVersion(stamp.assetPath, sha256) : null;
  const previous: InstructionProvenancePriorEntry | undefined = stamp.previous
    ?? (previousRecord && previousRecord.sha256 !== sha256
      ? {
        canonicalVersion: previousRecord.canonicalVersion,
        sha256: previousRecord.sha256,
        origin: previousRecord.origin,
        at: previousRecord.at,
      }
      : previousRecord?.previous);
  return {
    assetPath: stamp.assetPath,
    canonicalVersion: matched?.version ?? null,
    sha256,
    bytes: Buffer.byteLength(stamp.content, "utf8"),
    origin: stamp.origin,
    at: now.toISOString(),
    ...(previous ? { previous } : {}),
  };
}

/**
 * Merge stamps into an existing provenance document. Pure: callers fold the
 * result into whatever `agents` UPDATE they were already issuing rather than
 * spending a second write, and a stamp for one file never disturbs another.
 */
export function applyInstructionProvenanceStamps(
  raw: unknown,
  stamps: readonly InstructionProvenanceStamp[],
  now: Date = new Date(),
): InstructionProvenance {
  const existing = parseInstructionProvenance(raw);
  if (stamps.length === 0) return existing;
  const files = { ...existing.files };
  for (const stamp of stamps) {
    files[stamp.filePath] = buildInstructionProvenanceRecord(stamp, files[stamp.filePath] ?? null, now);
  }
  return { version: 1, files };
}

/**
 * The canonical lineage a bundle file tracks, or null when the manifest ships
 * nothing at that path. Null is what permanently marks a file tenant property:
 * a bespoke hire bundle, an agent-authored file, or an overlay file can never
 * be matched against a shipped version and so can never be reconciled.
 */
export function canonicalAssetPathFor(assetRole: string, filePath: string): string | null {
  const assetPath = `${assetRole}/${filePath}`;
  return currentCanonicalVersion(assetPath) ? assetPath : null;
}

/** Stamps for a bundle materialized from the canonical assets of `assetRole`. */
export function buildCanonicalMaterializeStamps(
  assetRole: string,
  files: Record<string, string>,
  origin: InstructionProvenanceOrigin,
): InstructionProvenanceStamp[] {
  return Object.entries(files).map(([filePath, content]) => ({
    filePath,
    assetPath: canonicalAssetPathFor(assetRole, filePath),
    content,
    origin,
  }));
}
