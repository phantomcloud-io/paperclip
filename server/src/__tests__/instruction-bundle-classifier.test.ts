import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyInstructionFile,
  findSupersedingVersion,
  isReconcilable,
  resolveSupersedingVersion,
} from "../services/instruction-bundle-classifier.js";
import {
  canonicalAssetPaths,
  canonicalVersionsFor,
  currentCanonicalVersion,
  lookupCanonicalVersion,
  sha256OfContent,
} from "../services/instruction-canonical-versions.js";
import {
  type InstructionProvenanceFileRecord,
  applyInstructionProvenanceStamps,
  instructionProvenanceForFile,
} from "../services/instruction-provenance.js";
import { loadDefaultAgentInstructionsBundle } from "../services/default-agent-instructions.js";

/**
 * Nothing in this file stubs the manifest, the hash function or the lookup: the
 * classifier's whole job is to read the real manifest correctly, so a fake one
 * would prove only that the switch statement compiles.
 *
 * The two historical fixtures are the exact bytes of two real shipped versions,
 * extracted from the git object database and checked in so the trap case is
 * testable without a git dependency at run time:
 *   proxy-soul-v13.md  12,612 bytes, origin/main, genuinely older than current
 *   proxy-soul-v15.md  13,902 bytes, origin/fix/execution-integrity, LARGER and
 *                      NEWER than current, already materialized into dozens of
 *                      agents. This is the downgrade trap.
 */
const FIXTURES = fileURLToPath(new URL("./fixtures/instruction-canonical/", import.meta.url));

async function fixture(name: string): Promise<string> {
  return fs.readFile(path.join(FIXTURES, name), "utf8");
}

const SOUL = "proxy/SOUL.md";

function recordFor(content: string, origin: InstructionProvenanceFileRecord["origin"]): InstructionProvenanceFileRecord {
  return instructionProvenanceForFile(
    applyInstructionProvenanceStamps(null, [{
      filePath: "SOUL.md",
      assetPath: SOUL,
      content,
      origin,
    }]),
    "SOUL.md",
  )!;
}

describe("instruction bundle classifier", () => {
  it("classifies the bytes this build ships as pristine_current", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const result = classifyInstructionFile({
      assetPath: SOUL,
      liveContent: files["SOUL.md"]!,
      record: null,
    });

    expect(result.classification).toBe("pristine_current");
    expect(result.behind).toBe(false);
    expect(result.upgradeTo).toBeNull();
    expect(isReconcilable(result)).toBe(false);
  });

  it("classifies current bytes as pristine_current even when the record is stale", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const result = classifyInstructionFile({
      assetPath: SOUL,
      liveContent: files["SOUL.md"]!,
      // The record claims an older version. The live bytes are the truth.
      record: recordFor(await fixture("proxy-soul-v13.md"), "seed"),
    });

    expect(result.classification).toBe("pristine_current");
    expect(isReconcilable(result)).toBe(false);
  });

  it("classifies an earlier version on the shipped lineage as pristine_stale", async () => {
    const v13 = await fixture("proxy-soul-v13.md");
    const result = classifyInstructionFile({ assetPath: SOUL, liveContent: v13, record: null });

    expect(result.matchedVersion?.version).toBe("proxy-soul@v13");
    expect(result.classification).toBe("pristine_stale");
    expect(result.behind).toBe(true);
    expect(result.needsAttention).toBe(false);
    expect(result.upgradeTo?.version).toBe(currentCanonicalVersion(SOUL)!.version);
    expect(isReconcilable(result)).toBe(true);
  });

  // ── negative: the downgrade trap ────────────────────────────────────────────
  it("never marks the branch-only version reconcilable (downgrade trap)", async () => {
    const v15 = await fixture("proxy-soul-v15.md");
    const current = currentCanonicalVersion(SOUL)!;

    // The trap's preconditions, asserted rather than assumed: these bytes ARE a
    // version the product shipped, they are NOT current, and they are a
    // branch-only sibling of the lineage. (When this trap was written the
    // sibling was also LARGER than current; since proxy-soul@v16 absorbed the
    // Commitment honesty content onto the lineage it no longer is — but the
    // rule is ref-based, never size-based, so the classification must not
    // change: siblings are never auto-reconciled, whatever their size.)
    const v15Entry = lookupCanonicalVersion(SOUL, sha256OfContent(v15));
    expect(v15Entry?.version).toBe("proxy-soul@v15");
    expect(v15Entry?.ref).not.toBe("origin/main");
    expect(v15Entry?.current).not.toBe(true);
    expect(current.version).not.toBe("proxy-soul@v15");
    expect(v15).toContain("Commitment honesty");

    const result = classifyInstructionFile({ assetPath: SOUL, liveContent: v15, record: null });

    expect(result.classification).toBe("pristine_divergent");
    expect(result.upgradeTo).toBeNull();
    expect(isReconcilable(result)).toBe(false);
    expect(result.needsAttention).toBe(true);
  });

  it("never marks a branch sibling reconcilable even when it is older than current", () => {
    // proxy-soul@v3 predates the current version but only ever existed on
    // origin/feat/proxy-assertive-hire-resilience, so it is a sibling of the
    // lineage rather than an ancestor of it.
    const v3 = canonicalVersionsFor(SOUL).find((entry) => entry.version === "proxy-soul@v3")!;
    expect(v3.ref).not.toBe("origin/main");
    expect(resolveSupersedingVersion(SOUL, v3)).toBeNull();
  });

  it("agrees with the manifest about which versions are reconcilable", () => {
    const current = currentCanonicalVersion(SOUL)!;
    const versions = canonicalVersionsFor(SOUL);
    const currentIndex = versions.findIndex((entry) => entry.version === current.version);

    for (const [index, entry] of versions.entries()) {
      const superseding = resolveSupersedingVersion(SOUL, entry);
      const expectedReconcilable = entry.ref === "origin/main" && index < currentIndex;
      expect(
        superseding !== null,
        `${entry.version} (${entry.ref}, index ${index}) reconcilable`,
      ).toBe(expectedReconcilable);
      if (superseding) expect(superseding.bytes).toBeGreaterThanOrEqual(0);
    }
  });

  it("never upgrades from an entry that sorts after current, even on the lineage", () => {
    // The manifest ships no shipped-lineage entry after `current` today, so
    // this rule is exercised with a version list in that state instead. The
    // rule itself is the real one the classifier runs; only the input differs.
    const versions = canonicalVersionsFor(SOUL);
    const current = currentCanonicalVersion(SOUL)!;
    const appendedButNotFlagged = {
      ...current,
      version: "proxy-soul@v99",
      sha256: "9".repeat(64),
      bytes: current.bytes + 500,
      shipped: "2026-09-01",
      ref: "origin/main",
      current: undefined,
    };
    const drifted = [...versions, appendedButNotFlagged];

    // The new version must not be "upgraded" back to the stale current flag.
    expect(findSupersedingVersion(drifted, appendedButNotFlagged)).toBeNull();
    // And a genuinely older lineage entry still upgrades, so the rule is not
    // just refusing everything.
    const v13 = versions.find((entry) => entry.version === "proxy-soul@v13")!;
    expect(findSupersedingVersion(drifted, v13)?.version).toBe(current.version);
  });

  it("keeps the manifest in the shape the ordering guard assumes", () => {
    // resolveSupersedingVersion refuses to upgrade from an entry that sorts
    // AFTER current, which protects against a manifest where a new shipped
    // version was appended but the `current` flag was never moved: without it,
    // agents already on the new version would be pulled back to the old one.
    // No entry exercises that state today, so the invariant is pinned here,
    // where it fails at build time rather than at fleet-wide write time.
    for (const assetPath of canonicalAssetPaths()) {
      const versions = canonicalVersionsFor(assetPath);
      const current = currentCanonicalVersion(assetPath);
      expect(current, assetPath).not.toBeNull();
      const lastLineageIndex = versions.reduce(
        (last, entry, index) => (entry.ref === "origin/main" ? index : last),
        -1,
      );
      const currentIndex = versions.findIndex((entry) => entry.version === current!.version);
      if (lastLineageIndex >= 0) {
        expect(lastLineageIndex, `${assetPath}: a shipped-lineage entry sorts after current`)
          .toBeLessThanOrEqual(currentIndex);
      }
    }
  });

  // ── negative: unrecognised bytes ────────────────────────────────────────────
  it("classifies unrecognised bytes with no record as unknown_provenance", () => {
    const result = classifyInstructionFile({
      assetPath: SOUL,
      liveContent: "# Proxy\n\nA short hand-written persona.\n",
      record: null,
    });

    expect(result.classification).toBe("unknown_provenance");
    expect(result.upgradeTo).toBeNull();
    expect(isReconcilable(result)).toBe(false);
    expect(result.needsAttention).toBe(true);
  });

  it("classifies a truncated copy of the current canonical as unknown_provenance", async () => {
    // The shape the hosted facilitator is actually in: it LOOKS like the
    // canonical file, shares its opening bytes, and matches no shipped version.
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const truncated = files["SOUL.md"]!.slice(0, 2_802);

    const result = classifyInstructionFile({ assetPath: SOUL, liveContent: truncated, record: null });

    expect(result.classification).toBe("unknown_provenance");
    expect(isReconcilable(result)).toBe(false);
  });

  it("classifies an edit made after we wrote the file as customized", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const result = classifyInstructionFile({
      assetPath: SOUL,
      liveContent: `${files["SOUL.md"]!}\n\n## House rules\n\n- Always greet in French.\n`,
      record: recordFor(files["SOUL.md"]!, "seed"),
    });

    expect(result.classification).toBe("customized");
    expect(result.upgradeTo).toBeNull();
    expect(isReconcilable(result)).toBe(false);
    expect(result.needsAttention).toBe(true);
  });

  it("classifies a board actor's own edit as customized, never upgradeable", () => {
    const edited = "# Proxy\n\nOur company voice, written by us.\n";
    const result = classifyInstructionFile({
      assetPath: SOUL,
      liveContent: edited,
      record: recordFor(edited, "user_edit"),
    });

    expect(result.classification).toBe("customized");
    expect(isReconcilable(result)).toBe(false);
  });

  // ── everything else ────────────────────────────────────────────────────────
  it("classifies a missing file as absent and never reconcilable", () => {
    const result = classifyInstructionFile({ assetPath: SOUL, liveContent: null, record: null });
    expect(result.classification).toBe("absent");
    expect(result.liveSha256).toBeNull();
    expect(isReconcilable(result)).toBe(false);
  });

  it("classifies a path the manifest does not ship as not_canonical", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    for (const assetPath of [null, "proxy/overlay/SOUL.md", "default/SOUL.md"]) {
      const result = classifyInstructionFile({
        assetPath,
        liveContent: files["SOUL.md"]!,
        record: null,
      });
      expect(result.classification, `${assetPath}`).toBe("not_canonical");
      expect(isReconcilable(result)).toBe(false);
    }
  });

  it("classifies every other shipped asset of this build as pristine_current", async () => {
    for (const role of ["proxy", "default"] as const) {
      const files = await loadDefaultAgentInstructionsBundle(role);
      for (const [fileName, content] of Object.entries(files)) {
        const result = classifyInstructionFile({
          assetPath: `${role}/${fileName}`,
          liveContent: content,
          record: null,
        });
        expect(result.classification, `${role}/${fileName}`).toBe("pristine_current");
      }
    }
  });
});
