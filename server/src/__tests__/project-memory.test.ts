import { describe, expect, it } from "vitest";
import {
  buildInitialProjectMemory,
  formatProjectMemoryForFounder,
  formatProjectMemoryForPrompt,
  parseProjectMemory,
  readProjectMemory,
} from "../services/project-memory.js";

describe("parseProjectMemory", () => {
  it("normalizes known fields and drops empty values", () => {
    expect(
      parseProjectMemory({
        purpose: "  Ship mobile app  ",
        goals: [" MVP ", "", "Polish UX"],
        openQuestions: ["Which platform first?"],
        majorDecisions: [{ summary: " Start with iOS ", decidedAt: "2026-08-01" }],
        updatedAt: "2026-08-01T12:00:00.000Z",
        extra: "ignored",
      }),
    ).toEqual({
      purpose: "Ship mobile app",
      goals: ["MVP", "Polish UX"],
      openQuestions: ["Which platform first?"],
      majorDecisions: [{ summary: "Start with iOS", decidedAt: "2026-08-01" }],
      updatedAt: "2026-08-01T12:00:00.000Z",
    });
  });

  it("returns empty object for invalid input", () => {
    expect(parseProjectMemory(null)).toEqual({});
    expect(parseProjectMemory("nope")).toEqual({});
  });
});

describe("readProjectMemory", () => {
  it("prefers jsonb memory over description", () => {
    expect(
      readProjectMemory({
        memory: { purpose: "From memory" },
        description: "Purpose: From description",
      }),
    ).toEqual({ purpose: "From memory" });
  });

  it("falls back to Purpose line in description", () => {
    expect(
      readProjectMemory({
        description: "Purpose: Keep agent work grouped\nStatus: active\nCreated From: msg-1",
      }),
    ).toEqual({ purpose: "Keep agent work grouped" });
  });

  it("returns empty when neither memory nor description purpose exists", () => {
    expect(readProjectMemory({ description: "Status: active" })).toEqual({});
  });
});

describe("buildInitialProjectMemory", () => {
  it("seeds purpose and updatedAt", () => {
    const memory = buildInitialProjectMemory({
      purpose: "Repeated agent work deserves its own home",
      sourceMessageId: "msg-abc",
    });
    expect(memory.purpose).toBe("Repeated agent work deserves its own home");
    expect(memory.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("formatProjectMemoryForPrompt", () => {
  it("renders compact markdown sections", () => {
    const formatted = formatProjectMemoryForPrompt(
      {
        purpose: "Own ongoing agent development",
        goals: ["Ship facilitator improvements"],
        openQuestions: ["Which repo hosts memory?"],
        majorDecisions: [{ summary: "Use jsonb column", decidedAt: "2026-08-02" }],
      },
      "Phantom Agent",
    );
    expect(formatted).toContain("Project Memory");
    expect(formatted).toContain("## Phantom Agent");
    expect(formatted).toContain("**Purpose:** Own ongoing agent development");
    expect(formatted).toContain("- Ship facilitator improvements");
    expect(formatted).toContain("- Which repo hosts memory?");
    expect(formatted).toContain("- Use jsonb column (2026-08-02)");
  });

  it("returns null for empty memory", () => {
    expect(formatProjectMemoryForPrompt({}, "Phantom Agent")).toBeNull();
    expect(formatProjectMemoryForPrompt({ updatedAt: "2026-08-02" })).toBeNull();
  });
});

describe("formatProjectMemoryForFounder", () => {
  it("uses plain language for investigation answers", () => {
    const formatted = formatProjectMemoryForFounder(
      { purpose: "Keep related work together", goals: ["Reduce inbox noise"] },
      "Phantom Agent",
    );
    expect(formatted).toBe(
      "For this project (Phantom Agent):\nPurpose: Keep related work together\nGoals: Reduce inbox noise",
    );
  });

  it("returns null for empty memory", () => {
    expect(formatProjectMemoryForFounder({})).toBeNull();
  });
});
