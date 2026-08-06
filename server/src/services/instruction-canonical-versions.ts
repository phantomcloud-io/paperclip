import { createHash } from "node:crypto";
import canonicalVersionsManifest from "../onboarding-assets/CANONICAL_VERSIONS.json" with { type: "json" };

/**
 * Canonical version registry for the shipped onboarding assets
 * (`server/src/onboarding-assets/<role>/*.md`).
 *
 * Why this exists: a materialized instruction bundle is written once, at agent
 * creation, and is never refreshed, so an agent's SOUL.md can be many versions
 * behind the asset the product currently ships. Any refresh has to answer one
 * question before it may touch a file: "is this exact content something we
 * shipped, or did a human edit it?". A content hash registry answers that
 * exactly instead of heuristically, which is what makes an unattended refresh
 * safe to build later.
 *
 * `CANONICAL_VERSIONS.json` is append only and checked in. Every distinct blob
 * that ever existed at an asset path is listed, including blobs that only ever
 * existed on a branch, because agents materialized by a server running from
 * that branch carry those exact bytes on disk.
 *
 * This module is lookup only. It reads no agent state, writes nothing, and has
 * no runtime consumers yet: the classifier, the provenance store and the
 * reconcile are later slices. Its one active consumer today is the build guard
 * in `__tests__/instruction-canonical-versions.test.ts`, which fails if a
 * shipped asset is edited without appending a manifest entry.
 */

export type CanonicalVersionEntry = {
  /** Stable identifier, `<role>-<file>@v<n>`, assigned in first-shipped order. */
  version: string;
  /** sha256 of the exact bytes shipped at this version. */
  sha256: string;
  bytes: number;
  /** Author date (YYYY-MM-DD) of the earliest commit carrying these bytes. */
  shipped: string;
  /** Short sha of that commit. */
  commit: string;
  /** Where that commit is reachable: `origin/main`, or the branch that carries it. */
  ref: string;
  note: string;
  /** Present and true on the one entry matching the asset shipped today. */
  current?: boolean;
};

const manifest = canonicalVersionsManifest as Record<string, CanonicalVersionEntry[]>;

/** Asset paths covered by the manifest, relative to `onboarding-assets/`. */
export function canonicalAssetPaths(): string[] {
  return Object.keys(manifest).sort();
}

/** Every recorded version of one asset, oldest first. Empty for an unknown path. */
export function canonicalVersionsFor(assetPath: string): readonly CanonicalVersionEntry[] {
  return manifest[assetPath] ?? [];
}

/**
 * sha256 of exact content. Strings are hashed as utf8, matching how the asset
 * loader and the instructions service read and write these files.
 */
export function sha256OfContent(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The canonical version whose bytes hash to `sha256`, or null when the content
 * matches nothing the product ever shipped at that path. Null is the signal
 * that a file must be treated as tenant property.
 */
export function lookupCanonicalVersion(assetPath: string, sha256: string): CanonicalVersionEntry | null {
  const normalized = sha256.trim().toLowerCase();
  return canonicalVersionsFor(assetPath).find((entry) => entry.sha256 === normalized) ?? null;
}

/** The version this build ships for `assetPath`, or null for an unknown path. */
export function currentCanonicalVersion(assetPath: string): CanonicalVersionEntry | null {
  return canonicalVersionsFor(assetPath).find((entry) => entry.current === true) ?? null;
}
