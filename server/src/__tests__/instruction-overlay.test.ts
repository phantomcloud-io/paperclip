import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INSTRUCTION_OVERLAY_DIRECTORY,
  appendInstructionOverlay,
  instructionOverlayPathFor,
  isInstructionOverlayPath,
  readInstructionOverlay,
} from "../services/instruction-overlay.js";
import {
  composeFacilitatorPersona,
  FACILITATOR_PERSONA_MAX_CHARS,
} from "../services/conference-room-facilitator-persona.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { classifyInstructionFile } from "../services/instruction-bundle-classifier.js";
import { canonicalAssetPathFor } from "../services/instruction-provenance.js";
import { loadDefaultAgentInstructionsBundle } from "../services/default-agent-instructions.js";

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
