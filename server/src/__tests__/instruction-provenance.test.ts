import { describe, expect, it } from "vitest";
import {
  applyInstructionProvenanceStamps,
  buildCanonicalMaterializeStamps,
  buildInstructionProvenanceRecord,
  canonicalAssetPathFor,
  instructionProvenanceForFile,
  parseInstructionProvenance,
} from "../services/instruction-provenance.js";
import {
  currentCanonicalVersion,
  sha256OfContent,
} from "../services/instruction-canonical-versions.js";
import { loadDefaultAgentInstructionsBundle } from "../services/default-agent-instructions.js";

/**
 * The seam under test is the record derivation itself, so the real manifest and
 * the real shipped assets are the inputs. Nothing here stubs
 * lookupCanonicalVersion: a stamp that claims a version its bytes do not match
 * is exactly the defect this store exists to make impossible.
 */
describe("instruction provenance records", () => {
  it("derives the canonical version from the bytes actually written", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const stamps = buildCanonicalMaterializeStamps("proxy", files, "seed");
    const provenance = applyInstructionProvenanceStamps(null, stamps);

    const soul = provenance.files["SOUL.md"];
    expect(soul).toBeDefined();
    expect(soul!.assetPath).toBe("proxy/SOUL.md");
    expect(soul!.canonicalVersion).toBe(currentCanonicalVersion("proxy/SOUL.md")!.version);
    expect(soul!.sha256).toBe(sha256OfContent(files["SOUL.md"]!));
    expect(soul!.origin).toBe("seed");
    expect(soul!.bytes).toBe(Buffer.byteLength(files["SOUL.md"]!, "utf8"));
  });

  it("records a hand-edited file with no canonical version", () => {
    const provenance = applyInstructionProvenanceStamps(null, [{
      filePath: "SOUL.md",
      assetPath: "proxy/SOUL.md",
      content: "# Our own persona\n",
      origin: "user_edit",
    }]);
    expect(provenance.files["SOUL.md"]!.canonicalVersion).toBeNull();
    expect(provenance.files["SOUL.md"]!.origin).toBe("user_edit");
  });

  it("nulls the asset path for a file the manifest does not ship", () => {
    expect(canonicalAssetPathFor("proxy", "SOUL.md")).toBe("proxy/SOUL.md");
    expect(canonicalAssetPathFor("proxy", "overlay/SOUL.md")).toBeNull();
    expect(canonicalAssetPathFor("default", "SOUL.md")).toBeNull();

    const stamps = buildCanonicalMaterializeStamps("default", { "PLAYBOOK.md": "bespoke" }, "seed");
    expect(stamps[0]!.assetPath).toBeNull();
  });

  it("retains the immediately previous entry so a refresh stays reversible", async () => {
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const seeded = applyInstructionProvenanceStamps(null, [{
      filePath: "SOUL.md",
      assetPath: "proxy/SOUL.md",
      content: "older shipped bytes",
      origin: "seed",
    }]);
    const refreshed = applyInstructionProvenanceStamps(seeded, [{
      filePath: "SOUL.md",
      assetPath: "proxy/SOUL.md",
      content: files["SOUL.md"]!,
      origin: "reconcile",
    }]);

    const record = refreshed.files["SOUL.md"]!;
    expect(record.origin).toBe("reconcile");
    expect(record.previous).toBeDefined();
    expect(record.previous!.sha256).toBe(sha256OfContent("older shipped bytes"));
    expect(record.previous!.origin).toBe("seed");
  });

  it("does not lose the prior entry when the same bytes are re-stamped", () => {
    const first = applyInstructionProvenanceStamps(null, [{
      filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "v1", origin: "seed",
    }]);
    const second = applyInstructionProvenanceStamps(first, [{
      filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "v2", origin: "reconcile",
    }]);
    const idempotent = applyInstructionProvenanceStamps(second, [{
      filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "v2", origin: "reconcile",
    }]);
    expect(idempotent.files["SOUL.md"]!.previous!.sha256).toBe(sha256OfContent("v1"));
  });

  it("stamps one file without disturbing another", () => {
    const seeded = applyInstructionProvenanceStamps(null, [
      { filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "soul", origin: "seed" },
      { filePath: "AGENTS.md", assetPath: "proxy/AGENTS.md", content: "agents", origin: "seed" },
    ]);
    const edited = applyInstructionProvenanceStamps(seeded, [
      { filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "edited", origin: "user_edit" },
    ]);
    expect(edited.files["AGENTS.md"]!.sha256).toBe(sha256OfContent("agents"));
    expect(edited.files["AGENTS.md"]!.origin).toBe("seed");
  });
});

describe("instruction provenance parsing", () => {
  it("reads a null column as no record instead of throwing", () => {
    expect(parseInstructionProvenance(null)).toEqual({ version: 1, files: {} });
    expect(parseInstructionProvenance(undefined)).toEqual({ version: 1, files: {} });
    expect(instructionProvenanceForFile(null, "SOUL.md")).toBeNull();
  });

  it("drops malformed or future-shaped entries rather than trusting them", () => {
    const parsed = parseInstructionProvenance({
      version: 99,
      files: {
        "SOUL.md": { sha256: "ABC123", origin: "seed", assetPath: "proxy/SOUL.md", bytes: 4, at: "x" },
        "NO_ORIGIN.md": { sha256: "abc" },
        "BAD_ORIGIN.md": { sha256: "abc", origin: "sneaky_auto_adopt" },
        "NO_HASH.md": { origin: "seed" },
        "NOT_AN_OBJECT.md": "nope",
      },
    });
    expect(Object.keys(parsed.files)).toEqual(["SOUL.md"]);
    // Hashes normalize to lowercase so a hand-edited row still compares.
    expect(parsed.files["SOUL.md"]!.sha256).toBe("abc123");
  });

  it("treats a hand-written previous entry with a bogus origin as absent", () => {
    const record = buildInstructionProvenanceRecord(
      { filePath: "SOUL.md", assetPath: "proxy/SOUL.md", content: "next", origin: "reconcile" },
      instructionProvenanceForFile(
        { version: 1, files: { "SOUL.md": { sha256: "aa", origin: "seed", previous: { sha256: "bb", origin: "nope" } } } },
        "SOUL.md",
      ),
    );
    expect(record.previous).toEqual({
      canonicalVersion: null,
      sha256: "aa",
      origin: "seed",
      at: "",
    });
  });
});
