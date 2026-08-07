import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  canonicalAssetPaths,
  canonicalVersionsFor,
  currentCanonicalVersion,
  lookupCanonicalVersion,
  sha256OfContent,
} from "../services/instruction-canonical-versions.js";

const ONBOARDING_ASSETS_ROOT = fileURLToPath(new URL("../onboarding-assets/", import.meta.url));

const MANIFEST_FILE_NAME = "CANONICAL_VERSIONS.json";

const FIX_INSTRUCTIONS = [
  "Editing a shipped onboarding asset requires appending a matching entry to",
  `server/src/onboarding-assets/${MANIFEST_FILE_NAME}:`,
  '  1. add { version, sha256, bytes, shipped, commit, ref, note, "current": true }',
  "     using the next unused version number, kept in `shipped` order",
  "  2. remove the `current` flag from the entry it supersedes",
  "  3. never edit, renumber or delete an existing entry: the history is the",
  "     safety oracle that lets a later reconcile tell a shipped file from a",
  "     human edit, and provenance records persist these version ids.",
].join("\n");

type AssetCoverage =
  | { status: "current"; version: string }
  | { status: "not_current"; version: string }
  | { status: "unregistered" };

/**
 * The guard, composed from the real module exports and the real manifest.
 * Nothing here is stubbed: a shipped asset is covered only when its exact bytes
 * hash to a manifest entry that is marked current.
 */
function classifyAssetHash(assetPath: string, sha256: string): AssetCoverage {
  const entry = lookupCanonicalVersion(assetPath, sha256);
  if (!entry) return { status: "unregistered" };
  return { status: entry.current === true ? "current" : "not_current", version: entry.version };
}

function classifyAssetContent(assetPath: string, content: string | Uint8Array): AssetCoverage {
  return classifyAssetHash(assetPath, sha256OfContent(content));
}

async function listShippedAssetPaths(): Promise<string[]> {
  const found: string[] = [];

  async function walk(relativeDir: string) {
    const absoluteDir = path.join(ONBOARDING_ASSETS_ROOT, relativeDir);
    for (const entry of await fs.readdir(absoluteDir, { withFileTypes: true })) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (entry.isFile() && entry.name !== MANIFEST_FILE_NAME) {
        found.push(relativePath);
      }
    }
  }

  await walk("");
  return found.sort();
}

async function readShippedAsset(assetPath: string): Promise<Buffer> {
  return fs.readFile(path.join(ONBOARDING_ASSETS_ROOT, assetPath));
}

describe("canonical onboarding asset versions", () => {
  it("registers every shipped onboarding asset as the current canonical version", async () => {
    const assetPaths = await listShippedAssetPaths();
    expect(assetPaths.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const assetPath of assetPaths) {
      const content = await readShippedAsset(assetPath);
      const coverage = classifyAssetContent(assetPath, content);
      if (coverage.status === "current") continue;
      offenders.push(
        coverage.status === "not_current"
          ? `${assetPath}: matches ${coverage.version}, which is not marked current`
          : `${assetPath}: sha256 ${sha256OfContent(content)} (${content.byteLength} bytes) is in no manifest entry`,
      );
    }

    expect(offenders.join("\n") || "", `Unregistered onboarding assets.\n${FIX_INSTRUCTIONS}`).toBe("");
  });

  it("exposes the shipped asset content as the current version through the module API", async () => {
    for (const assetPath of await listShippedAssetPaths()) {
      const current = currentCanonicalVersion(assetPath);
      expect(current, `no current canonical version recorded for ${assetPath}`).not.toBeNull();

      const content = await readShippedAsset(assetPath);
      expect(current?.sha256).toBe(sha256OfContent(content));
      expect(current?.bytes).toBe(content.byteLength);
    }
  });

  it("keeps the manifest internally consistent", () => {
    const assetPaths = canonicalAssetPaths();
    expect(assetPaths.length).toBeGreaterThan(0);

    for (const assetPath of assetPaths) {
      const entries = canonicalVersionsFor(assetPath);
      expect(entries.length, `${assetPath} has no recorded versions`).toBeGreaterThan(0);

      const currentEntries = entries.filter((entry) => entry.current === true);
      expect(currentEntries.map((entry) => entry.version), `${assetPath} must have exactly one current version`).toHaveLength(1);

      expect(new Set(entries.map((entry) => entry.version)).size).toBe(entries.length);
      expect(new Set(entries.map((entry) => entry.sha256)).size).toBe(entries.length);
      expect(currentEntries[0]?.ref, `the current version of ${assetPath} must ship from origin/main`).toBe(
        "origin/main",
      );

      const [role, fileName] = assetPath.split("/");
      const versionPattern = new RegExp(`^${role}-${fileName.replace(/\.[^.]+$/, "").toLowerCase()}@v\\d+$`);

      const shippedDates = entries.map((entry) => entry.shipped);
      expect(shippedDates, `${assetPath} entries must be ordered oldest first`).toEqual([...shippedDates].sort());

      entries.forEach((entry) => {
        expect(entry.sha256, `${entry.version} sha256 must be lowercase hex`).toMatch(/^[0-9a-f]{64}$/);
        expect(entry.bytes, `${entry.version} bytes must be positive`).toBeGreaterThan(0);
        expect(entry.shipped, `${entry.version} shipped must be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(entry.commit, `${entry.version} commit must be a short sha`).toMatch(/^[0-9a-f]{7,40}$/);
        expect(entry.ref.length, `${entry.version} must record where it shipped from`).toBeGreaterThan(0);
        expect(entry.note.length, `${entry.version} must carry a note`).toBeGreaterThan(0);
        // Version ids are permanent, not ordinal: a blob discovered after the
        // fact is appended with the next unused number and stays in `shipped`
        // order, so its number need not match its position.
        expect(entry.version, `${assetPath} versions must be <role>-<file>@v<n>`).toMatch(versionPattern);
      });
    }
  });

  it("reports an edited asset as unregistered rather than silently passing", async () => {
    const assetPath = "proxy/SOUL.md";
    const shipped = await readShippedAsset(assetPath);
    expect(classifyAssetContent(assetPath, shipped).status).toBe("current");

    const edited = `${shipped.toString("utf8")}\n\nLocal edit that was never shipped.\n`;
    expect(classifyAssetContent(assetPath, edited)).toEqual({ status: "unregistered" });
    expect(lookupCanonicalVersion(assetPath, sha256OfContent(edited))).toBeNull();
  });

  it("reports every other shipped version as known but not current", () => {
    const entries = canonicalVersionsFor("proxy/SOUL.md");
    const superseded = entries.filter((entry) => entry.current !== true);
    expect(superseded.length).toBeGreaterThan(0);

    for (const entry of superseded) {
      expect(classifyAssetHash("proxy/SOUL.md", entry.sha256)).toEqual({
        status: "not_current",
        version: entry.version,
      });
    }
  });

  it("keeps branch-only versions distinguishable from older shipped versions", () => {
    // "not current" is not the same as "older". A later reconcile that treated
    // every non-current entry as upgradeable would overwrite the agents
    // carrying a branch variant with a smaller origin/main file, and would log
    // it as a successful upgrade.
    for (const assetPath of canonicalAssetPaths()) {
      const entries = canonicalVersionsFor(assetPath);
      const currentIndex = entries.findIndex((entry) => entry.current === true);
      expect(currentIndex).toBeGreaterThanOrEqual(0);

      for (const entry of entries.slice(currentIndex + 1)) {
        expect(entry.ref, `${entry.version} sorts after current, so it must be branch only`).not.toBe("origin/main");
      }
    }

    const branchOnly = canonicalVersionsFor("proxy/SOUL.md").filter((entry) => entry.ref !== "origin/main");
    expect(branchOnly.length).toBeGreaterThan(0);
    expect(branchOnly.some((entry) => entry.current === true)).toBe(false);
  });

  it("keeps the fleet variants observed on disk resolvable to a named version", () => {
    // Seeded from the 2026-08-06 fleet census: these exact bytes are materialized
    // on real agents, so losing them from the manifest would reclassify those
    // agents as human-edited and make them permanently unupgradeable.
    const observedFleetHashes = [
      "c26d2c6086753cafdc1d357f05315289976899698eab4465b781bbf744d05685",
      "db1e9fa470a086c02119c3e13e2dfd495d67f4369b0112f2970557254fadcfbb",
      "d5526cf1d713cc7f2148437060f6454c80c7c21428de84a6585f18e9828e7312",
    ];

    const resolved = observedFleetHashes.map((hash) => lookupCanonicalVersion("proxy/SOUL.md", hash));
    expect(resolved.every((entry) => entry !== null)).toBe(true);
    expect(new Set(resolved.map((entry) => entry?.version)).size).toBe(observedFleetHashes.length);

    // The 2,802 byte hosted persona matches nothing the product ever shipped.
    expect(lookupCanonicalVersion("proxy/SOUL.md", sha256OfContent("not a shipped persona"))).toBeNull();
  });

  it("keeps every asset it claims to ship present on disk", async () => {
    const shipped = new Set(await listShippedAssetPaths());
    const orphans = canonicalAssetPaths().filter(
      (assetPath) => currentCanonicalVersion(assetPath) !== null && !shipped.has(assetPath),
    );

    expect(
      orphans,
      "a manifest path is still marked current but has no file on disk. Deleting a shipped asset must clear its current flag.",
    ).toEqual([]);
  });

  it("returns null for unknown asset paths and unknown hashes", () => {
    expect(canonicalVersionsFor("proxy/NOT_A_FILE.md")).toEqual([]);
    expect(currentCanonicalVersion("proxy/NOT_A_FILE.md")).toBeNull();
    expect(lookupCanonicalVersion("proxy/NOT_A_FILE.md", sha256OfContent("anything"))).toBeNull();
    expect(lookupCanonicalVersion("proxy/SOUL.md", "0".repeat(64))).toBeNull();
  });

  it("matches hashes case insensitively and byte exactly", async () => {
    const content = await readShippedAsset("proxy/SOUL.md");
    const hash = sha256OfContent(content);

    expect(lookupCanonicalVersion("proxy/SOUL.md", hash.toUpperCase())?.sha256).toBe(hash);
    expect(sha256OfContent(content.toString("utf8"))).toBe(hash);
    expect(sha256OfContent(`${content.toString("utf8")} `)).not.toBe(hash);
  });
});
