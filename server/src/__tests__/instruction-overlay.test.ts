import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INSTRUCTION_OVERLAY_DIRECTORY,
  INSTRUCTION_OVERLAY_MAX_CHARS,
  appendInstructionOverlay,
  instructionOverlayPathFor,
  isInstructionOverlayPath,
  readInstructionOverlay,
} from "../services/instruction-overlay.js";
import {
  composeFacilitatorPersona,
  FACILITATOR_PERSONA_MAX_CHARS,
} from "../services/conference-room-facilitator-persona.js";
import { ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS } from "../services/conference-room-advisor-stream.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { classifyInstructionFile } from "../services/instruction-bundle-classifier.js";
import { canonicalAssetPathFor } from "../services/instruction-provenance.js";
import { loadDefaultAgentInstructionsBundle } from "../services/default-agent-instructions.js";
import { logger } from "../middleware/logger.js";

// Only the logging sink is faked. The overlay read, the budget and the compose
// path under test all stay real.
vi.mock("../middleware/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TRUNCATION_MARKER = "[truncated for instruction excerpt token budget]";

/**
 * The overlay is exercised through the real instructions service and a real
 * temporary instance root, and the persona test calls composeFacilitatorPersona
 * itself rather than the append helper, because the point being proved is that
 * the live compose path reaches the overlay.
 */
const AGENT = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: "22222222-2222-4222-8222-222222222222",
  name: "Proxy",
  adapterConfig: {} as Record<string, unknown>,
};

describe("instruction customization overlay", () => {
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const cleanup = new Set<string>();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalInstanceId;
    await Promise.all([...cleanup].map(async (dir) => {
      await fs.rm(dir, { recursive: true, force: true });
      cleanup.delete(dir);
    }));
  });

  async function seedAgent(): Promise<{ agent: typeof AGENT; root: string }> {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-overlay-home-"));
    cleanup.add(home);
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "test-instance";

    const files = await loadDefaultAgentInstructionsBundle("proxy");
    const materialized = await agentInstructionsService().materializeManagedBundle(AGENT, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
    });
    const agent = { ...AGENT, adapterConfig: materialized.adapterConfig };
    return { agent, root: materialized.bundle.managedRootPath };
  }

  it("recognises overlay paths and only overlay paths", () => {
    expect(instructionOverlayPathFor("SOUL.md")).toBe("overlay/SOUL.md");
    expect(isInstructionOverlayPath("overlay/SOUL.md")).toBe(true);
    expect(isInstructionOverlayPath("overlay/nested/NOTES.md")).toBe(true);
    expect(isInstructionOverlayPath("./overlay/SOUL.md")).toBe(true);
    expect(isInstructionOverlayPath(`${INSTRUCTION_OVERLAY_DIRECTORY}`)).toBe(true);
    expect(isInstructionOverlayPath("SOUL.md")).toBe(false);
    expect(isInstructionOverlayPath("overlays/SOUL.md")).toBe(false);
    expect(isInstructionOverlayPath("docs/overlay/SOUL.md")).toBe(false);
  });

  it("reaches the live facilitator persona through the real compose path", async () => {
    const { agent, root } = await seedAgent();
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "Always speak Dutch first.\n", "utf8");

    expect(await readInstructionOverlay(agent, "SOUL.md")).toBe("Always speak Dutch first.");

    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toContain("Always speak Dutch first.");
    expect(persona).toContain("## Company overlay");
  });

  it("survives the canonical persona's truncation budget", async () => {
    const { agent, root } = await seedAgent();
    // The claim under test is that the overlay outlives a CUT, so the
    // product-owned file has to actually exceed the budget. The shipped asset
    // no longer does (12.5k against the 16k facilitator budget), so oversize
    // the materialized file deliberately rather than assert on a truncation
    // that never happens.
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    expect(files["SOUL.md"]!.trim().length).toBeLessThan(FACILITATOR_PERSONA_MAX_CHARS);
    await fs.writeFile(
      path.join(root, "SOUL.md"),
      "P".repeat(FACILITATOR_PERSONA_MAX_CHARS + 500),
      "utf8",
    );

    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "TENANT_MARKER_KEPT", "utf8");

    const persona = await composeFacilitatorPersona(agent);
    const marker = "[truncated for instruction excerpt token budget]";
    expect(persona).toContain(marker);
    expect(persona).toContain("TENANT_MARKER_KEPT");
    // Outside the truncated region, not merely present somewhere in it.
    expect(persona!.indexOf("TENANT_MARKER_KEPT")).toBeGreaterThan(persona!.indexOf(marker));
  });

  it("keeps the tenant overlay even when the product-owned file is unreadable", async () => {
    const { agent, root } = await seedAgent();
    await fs.rm(path.join(root, "SOUL.md"), { force: true });
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "TENANT_MARKER_KEPT", "utf8");

    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toContain("TENANT_MARKER_KEPT");
  });

  it("changes nothing for an agent with no overlay", async () => {
    const { agent } = await seedAgent();
    const persona = await composeFacilitatorPersona(agent);
    expect(persona).not.toBeNull();
    expect(persona).not.toContain("## Company overlay");
    expect(await readInstructionOverlay(agent, "SOUL.md")).toBeNull();
  });

  it("treats an empty overlay file as no overlay", async () => {
    const { agent, root } = await seedAgent();
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "   \n\n", "utf8");
    expect(await readInstructionOverlay(agent, "SOUL.md")).toBeNull();
    expect(appendInstructionOverlay("product", null)).toBe("product");
  });

  // ── negative: the overlay must be unreachable by any canonical write ────────
  it("can never be classified as canonical, so no reconcile can target it", () => {
    expect(canonicalAssetPathFor("proxy", "overlay/SOUL.md")).toBeNull();
    const result = classifyInstructionFile({
      assetPath: canonicalAssetPathFor("proxy", "overlay/SOUL.md"),
      liveContent: "anything at all",
      record: null,
    });
    expect(result.classification).toBe("not_canonical");
    expect(result.upgradeTo).toBeNull();
  });

  // ── the overlay's budget is its own, and is never silent ───────────────────
  it("warns before truncating a tenant overlay, never silently", async () => {
    const { agent, root } = await seedAgent();
    const oversized = "O".repeat(INSTRUCTION_OVERLAY_MAX_CHARS + 500);
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), oversized, "utf8");

    const overlay = await readInstructionOverlay(agent, "SOUL.md");
    expect(overlay).toContain(TRUNCATION_MARKER);

    // Losing a tenant's own words must never be silent: this is the layer the
    // ownership doctrine names as their property, and the exact silence PR #232
    // removed from the product-owned layer.
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: agent.id,
        companyId: agent.companyId,
        filePath: "overlay/SOUL.md",
        overlayChars: oversized.length,
        maxChars: INSTRUCTION_OVERLAY_MAX_CHARS,
      }),
      "Tenant instruction overlay exceeds its budget and will be truncated; company customization may be lost",
    );
  });

  it("budgets the overlay independently of the facilitator persona", async () => {
    // Structural: three owners, three budgets. THESE are the asserts that catch
    // a constant swap, and they are not redundant with the behavioural half
    // below. Every size there is derived from INSTRUCTION_OVERLAY_MAX_CHARS, so
    // reverting the constant to the advisor default shrinks `between` with it
    // and the behavioural asserts keep passing. Verified empirically: delete
    // these four plus the three derived-size preconditions elsewhere in this
    // file and the advisor-default revert passes 13/13. Not duplication.
    expect(INSTRUCTION_OVERLAY_MAX_CHARS).not.toBe(FACILITATOR_PERSONA_MAX_CHARS);
    expect(INSTRUCTION_OVERLAY_MAX_CHARS).not.toBe(ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS);
    expect(INSTRUCTION_OVERLAY_MAX_CHARS).toBeLessThan(FACILITATOR_PERSONA_MAX_CHARS);
    expect(INSTRUCTION_OVERLAY_MAX_CHARS).toBeGreaterThan(ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS);

    // Behavioural: proves the two budgets are applied by genuinely different
    // code paths rather than merely holding different names. Sized between
    // them, so the SAME bytes are cut as an overlay and kept as a persona.
    const between = "M".repeat(INSTRUCTION_OVERLAY_MAX_CHARS + 500);
    expect(between.length).toBeLessThan(FACILITATOR_PERSONA_MAX_CHARS);

    const asOverlay = await seedAgent();
    await fs.mkdir(path.join(asOverlay.root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(asOverlay.root, "overlay", "SOUL.md"), between, "utf8");
    expect(await readInstructionOverlay(asOverlay.agent, "SOUL.md")).toContain(TRUNCATION_MARKER);

    const asPersona = await seedAgent();
    await fs.writeFile(path.join(asPersona.root, "SOUL.md"), between, "utf8");
    expect(await composeFacilitatorPersona(asPersona.agent)).toBe(between);
  });

  it("leaves an overlay inside its own budget completely untouched", async () => {
    const { agent, root } = await seedAgent();
    const within = "W".repeat(INSTRUCTION_OVERLAY_MAX_CHARS - 500);
    // Load bearing, not a sanity check: `within` is derived from the constant,
    // so without this precondition an advisor-default revert would shrink it
    // below 4,000 and the test would pass while proving nothing. This assert is
    // what makes the sizing meaningful, so it must not be pruned.
    expect(within.length).toBeGreaterThan(ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS);
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), within, "utf8");

    expect(await readInstructionOverlay(agent, "SOUL.md")).toBe(within);
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
  });

  it("emits a large under-budget overlay whole, all the way through compose", async () => {
    // The reader is not the last word: composeFacilitatorPersona hands the
    // overlay to appendInstructionOverlay, and every other over-budget
    // assertion in this file stops at readInstructionOverlay. Re-adding a
    // truncateInstructionExcerpt(overlayContent) call inside the formatter
    // therefore passed the whole suite, silently re-capping tenant content at
    // the advisor default in the actual prompt. That is this commit's own
    // defect one layer down, so it gets an assertion on what the model
    // receives rather than on what the reader returned.
    const { agent, root } = await seedAgent();
    const tail = "TENANT_TAIL_SURVIVED";
    const size = INSTRUCTION_OVERLAY_MAX_CHARS - 2_100;
    // Preconditions, load bearing: the overlay must be comfortably OVER the
    // advisor default (or the formatter's cut would not reach the tail and this
    // proves nothing) and UNDER its own budget (or the reader would cut it
    // first and the formatter would never be exercised).
    expect(size).toBeGreaterThan(ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS);
    expect(size).toBeLessThan(INSTRUCTION_OVERLAY_MAX_CHARS);
    const overlay = "O".repeat(size - tail.length) + tail;

    // The persona must not truncate either, or the marker assertion below could
    // pass or fail for a reason that has nothing to do with the overlay.
    const files = await loadDefaultAgentInstructionsBundle("proxy");
    expect(files["SOUL.md"]!.trim().length).toBeLessThan(FACILITATOR_PERSONA_MAX_CHARS);

    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), overlay, "utf8");

    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toContain(tail);
    expect(persona).not.toContain(TRUNCATION_MARKER);
    expect(persona).toContain(overlay);
  });

  it("does not tell the model to follow the overlay 'over the above' when there is no above", async () => {
    // Degraded path: SOUL.md unreadable, overlay present. The precedence line
    // referred to product content that is not in the prompt at all.
    const { agent, root } = await seedAgent();
    await fs.rm(path.join(root, "SOUL.md"), { force: true });
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "Always speak Dutch first.", "utf8");

    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toContain("Always speak Dutch first.");
    expect(persona).not.toContain("Where it conflicts with the above");
    expect(persona).toContain("the only persona guidance you have");

    // And the normal path still states precedence, because there IS an above.
    const normal = await seedAgent();
    await fs.mkdir(path.join(normal.root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(normal.root, "overlay", "SOUL.md"), "Always speak Dutch first.", "utf8");
    expect(await composeFacilitatorPersona(normal.agent)).toContain("Where it conflicts with the above");
  });

  it("is not touched when the canonical bundle is re-materialized in place", async () => {
    const { agent, root } = await seedAgent();
    await fs.mkdir(path.join(root, "overlay"), { recursive: true });
    await fs.writeFile(path.join(root, "overlay", "SOUL.md"), "TENANT_MARKER_KEPT", "utf8");

    const files = await loadDefaultAgentInstructionsBundle("proxy");
    await agentInstructionsService().materializeManagedBundle(agent, files, {
      entryFile: "AGENTS.md",
      replaceExisting: false,
    });

    expect(await fs.readFile(path.join(root, "overlay", "SOUL.md"), "utf8")).toBe("TENANT_MARKER_KEPT");
  });
});
