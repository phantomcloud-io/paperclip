import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../adapters/registry.js", () => ({
  findServerAdapter: vi.fn((type: string) =>
    ["cursor_phantom_agent", "hermes_phantom_agent", "codex_phantom_agent", "claude_code_phantom_agent"].includes(type)
      ? { type }
      : null,
  ),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => ({
    getByKey: vi.fn(async () => ({ id: "plugin-1" })),
    getConfig: vi.fn(async () => ({
      configJson: {
        phantomApiUrl: "https://api.phantomagent.io",
        applicationClientId: "client-1",
      },
    })),
  }),
}));

import {
  isLocalWorkerAdapter,
  phantomFacadeForLocalAdapter,
  resolvePhantomWorkerAdapter,
} from "../services/phantom-execution-policy.js";

describe("phantom-execution-policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("classifies local worker adapters", () => {
    expect(isLocalWorkerAdapter("cursor")).toBe(true);
    expect(isLocalWorkerAdapter("cursor_phantom_agent")).toBe(false);
  });

  it("maps cursor to cursor_phantom_agent when facade is registered", () => {
    expect(phantomFacadeForLocalAdapter("cursor")).toBe("cursor_phantom_agent");
  });

  it("maps hermes_local to hermes_phantom_agent by convention", () => {
    expect(phantomFacadeForLocalAdapter("hermes_local")).toBe("hermes_phantom_agent");
  });

  it("maps codex_local to codex_phantom_agent by convention", () => {
    expect(phantomFacadeForLocalAdapter("codex_local")).toBe("codex_phantom_agent");
  });

  it("maps claude_local to claude_code_phantom_agent when facade is registered", () => {
    expect(phantomFacadeForLocalAdapter("claude_local")).toBe("claude_code_phantom_agent");
  });

  it("allows CEO local adapters to remap like other workers when Phantom is ready", async () => {
    const result = await resolvePhantomWorkerAdapter({} as never, {
      adapterType: "cursor",
      role: "ceo",
    });
    expect(result).toEqual({
      ok: true,
      adapterType: "cursor_phantom_agent",
      remappedFrom: "cursor",
    });
  });

  it("remaps CEO claude_local to claude_code_phantom_agent when plugin is ready", async () => {
    const result = await resolvePhantomWorkerAdapter({} as never, {
      adapterType: "claude_local",
      role: "ceo",
    });
    expect(result).toEqual({
      ok: true,
      adapterType: "claude_code_phantom_agent",
      remappedFrom: "claude_local",
    });
  });

  it("remaps worker local cursor to phantom facade when plugin is ready", async () => {
    const result = await resolvePhantomWorkerAdapter({} as never, {
      adapterType: "cursor",
      role: "engineer",
    });
    expect(result).toEqual({
      ok: true,
      adapterType: "cursor_phantom_agent",
      remappedFrom: "cursor",
    });
  });
});
