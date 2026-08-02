import { describe, expect, it } from "vitest";
import {
  loadDefaultAgentInstructionsBundle,
  resolveDefaultAgentInstructionsBundleRole,
} from "../services/default-agent-instructions.js";

describe("resolveDefaultAgentInstructionsBundleRole", () => {
  it("resolves the ceo db role to the proxy bundle", () => {
    expect(resolveDefaultAgentInstructionsBundleRole("ceo")).toBe("proxy");
  });

  it("resolves any other role to the default bundle", () => {
    expect(resolveDefaultAgentInstructionsBundleRole("cto")).toBe("default");
  });
});

describe("loadDefaultAgentInstructionsBundle", () => {
  it("loads all 4 files for the proxy bundle, with the Proxy persona in SOUL.md", async () => {
    const bundle = await loadDefaultAgentInstructionsBundle("proxy");

    expect(Object.keys(bundle).sort()).toEqual(["AGENTS.md", "HEARTBEAT.md", "SOUL.md", "TOOLS.md"]);
    expect(bundle["SOUL.md"]).toContain("You are Proxy.");
    expect(bundle["SOUL.md"]).toContain("## Prime Directive");
    expect(bundle["SOUL.md"]).toContain("Access Browser");
    expect(bundle["SOUL.md"]).toContain("## Operating contracts");
    expect(bundle["SOUL.md"]).toContain("false completion destroys it");
    expect(bundle["SOUL.md"]).toContain("retrieval-to-task theater");
    expect(bundle["SOUL.md"]).toContain("I'll track it down and get back to you");
    expect(bundle["AGENTS.md"]).toContain("what did we decide?");
    expect(bundle["AGENTS.md"]).toContain("Founder escalation");
  });
});
