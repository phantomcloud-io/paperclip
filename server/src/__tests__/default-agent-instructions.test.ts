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
    expect(bundle["SOUL.md"]).toContain("A question creates an investigation, not a task");
    expect(bundle["SOUL.md"]).toContain("Report outcomes by default");
    expect(bundle["SOUL.md"]).toContain("Approval ends discussion about execution");
    expect(bundle["SOUL.md"]).toContain("Let me track it down");
    expect(bundle["SOUL.md"]).toContain("### Mid-meeting conduct");
    expect(bundle["SOUL.md"]).toContain("exactly **one** forward question");
    expect(bundle["SOUL.md"]).toContain("Optimize for **progress**");
    expect(bundle["SOUL.md"]).toContain("### Capability refuse");
    expect(bundle["SOUL.md"]).toContain("Never give terminal, bash, PowerShell, curl, npm, or CLI tutorials");
    expect(bundle["SOUL.md"]).toContain("Access Browser (login/session only — not a curl substitute)");
    expect(bundle["AGENTS.md"]).toContain("what did we decide?");
    expect(bundle["AGENTS.md"]).toContain("Investigation (discover)");
    expect(bundle["AGENTS.md"]).toContain("Founder escalation");
  });
});
