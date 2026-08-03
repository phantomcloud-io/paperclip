import { describe, expect, it, vi } from "vitest";
import {
  appendProjectMajorDecision,
  buildInitialProjectMemory,
  buildKnowledgeDecisionSummary,
  formatProjectMemoryForFounder,
  formatProjectMemoryForPrompt,
  mergeMajorDecisions,
  parseProjectMemory,
  PROJECT_MAJOR_DECISIONS_MAX,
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

describe("mergeMajorDecisions", () => {
  it("appends a decision with decidedAt and sourceMessageId", () => {
    const merged = mergeMajorDecisions(undefined, {
      summary: "Start with iOS",
      decidedAt: "2026-08-02T12:00:00.000Z",
      sourceMessageId: "msg-1",
    });
    expect(merged).toEqual([
      {
        summary: "Start with iOS",
        decidedAt: "2026-08-02T12:00:00.000Z",
        sourceMessageId: "msg-1",
      },
    ]);
  });

  it("dedupes near-identical summaries", () => {
    const existing = [{ summary: "Start with iOS", decidedAt: "2026-08-01" }];
    const merged = mergeMajorDecisions(existing, {
      summary: "  start   with ios ",
      decidedAt: "2026-08-02T12:00:00.000Z",
    });
    expect(merged).toBe(existing);
    expect(merged).toEqual([{ summary: "Start with iOS", decidedAt: "2026-08-01" }]);
  });

  it("caps the list and drops oldest entries", () => {
    const existing = Array.from({ length: PROJECT_MAJOR_DECISIONS_MAX }, (_, index) => ({
      summary: `Decision ${index + 1}`,
      decidedAt: `2026-08-${String(index + 1).padStart(2, "0")}`,
    }));
    const merged = mergeMajorDecisions(existing, {
      summary: "Decision 26",
      decidedAt: "2026-08-26",
    });
    expect(merged).toHaveLength(PROJECT_MAJOR_DECISIONS_MAX);
    expect(merged?.[0]?.summary).toBe("Decision 2");
    expect(merged?.at(-1)?.summary).toBe("Decision 26");
  });
});

describe("buildKnowledgeDecisionSummary", () => {
  it("prefers source excerpt over description and title", () => {
    expect(
      buildKnowledgeDecisionSummary({
        title: "Capture decision: Path B",
        description: "Record credential resolver choice",
        sourceExcerpt: "We chose Path B for hosted.",
      }),
    ).toBe("We chose Path B for hosted.");
  });

  it("falls back to description then title", () => {
    expect(
      buildKnowledgeDecisionSummary({
        title: "Capture decision: Path B",
        description: "Record credential resolver choice",
      }),
    ).toBe("Record credential resolver choice");
  });
});

describe("appendProjectMajorDecision", () => {
  it("persists appended decisions on the project memory jsonb", async () => {
    const projectRow = {
      id: "proj-1",
      companyId: "co-1",
      memory: { purpose: "Ship mobile" },
      description: null,
    };
    const updateSet = vi.fn(() => ({
      where: vi.fn(async () => undefined),
    }));

    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            then: (resolve: (rows: typeof projectRow[]) => unknown) =>
              Promise.resolve(resolve([projectRow])),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: updateSet,
      })),
    };

    const merged = await appendProjectMajorDecision(db as never, {
      companyId: "co-1",
      projectId: "proj-1",
      summary: "Start with iOS",
      sourceMessageId: "msg-accept",
      decidedAt: "2026-08-02T12:00:00.000Z",
    });

    expect(merged?.majorDecisions).toEqual([
      {
        summary: "Start with iOS",
        decidedAt: "2026-08-02T12:00:00.000Z",
        sourceMessageId: "msg-accept",
      },
    ]);
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        memory: expect.objectContaining({
          purpose: "Ship mobile",
          majorDecisions: [
            {
              summary: "Start with iOS",
              decidedAt: "2026-08-02T12:00:00.000Z",
              sourceMessageId: "msg-accept",
            },
          ],
        }),
      }),
    );
  });

  it("returns null when project is missing", async () => {
    const db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([])),
          })),
        })),
      })),
    };

    await expect(
      appendProjectMajorDecision(db as never, {
        companyId: "co-1",
        projectId: "missing",
        summary: "Start with iOS",
      }),
    ).resolves.toBeNull();
  });
});
