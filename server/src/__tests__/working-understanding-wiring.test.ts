/**
 * Wiring proofs for the Gate 1 integration: the assembler feeds the seam the
 * same inputs the inline call sites did, the posture block lands in the live
 * prompt, and a scoping verdict suppresses the owned-work enqueue.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyStateSnapshot } from "../services/company-state.js";

const {
  snapshotWithMarkdownMock,
  retrieveKnowledgeMock,
  skillsMock,
  projectBlocksMock,
  personaMock,
  deriveRoomKindMock,
  loadUserModelMock,
  loggerInfoMock,
} = vi.hoisted(() => ({
  snapshotWithMarkdownMock: vi.fn(),
  retrieveKnowledgeMock: vi.fn(),
  skillsMock: vi.fn(),
  projectBlocksMock: vi.fn(),
  personaMock: vi.fn(),
  deriveRoomKindMock: vi.fn(),
  loadUserModelMock: vi.fn(),
  loggerInfoMock: vi.fn(),
}));

vi.mock("../services/company-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/company-state.js")>();
  return {
    ...actual,
    companyStateService: () => ({ snapshotWithMarkdown: snapshotWithMarkdownMock }),
  };
});
vi.mock("../services/conference-room-knowledge-context.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/conference-room-knowledge-context.js")>();
  return { ...actual, retrieveFacilitatorKnowledge: retrieveKnowledgeMock };
});
vi.mock("../services/conference-room-facilitator-skills.js", () => ({
  resolveFacilitatorMentionedSkillsMarkdown: skillsMock,
}));
vi.mock("../services/project-memory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/project-memory.js")>();
  return { ...actual, loadFacilitatorProjectPromptBlocks: projectBlocksMock };
});
vi.mock("../services/conference-room-facilitator-persona.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/conference-room-facilitator-persona.js")>();
  return { ...actual, composeFacilitatorPersona: personaMock };
});
vi.mock("../services/conference-room-user-model-context.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/conference-room-user-model-context.js")>();
  return {
    ...actual,
    deriveFacilitatorRoomKind: deriveRoomKindMock,
    loadUserModelMarkdownForFacilitatorTurn: loadUserModelMock,
  };
});
vi.mock("../middleware/logger.js", () => ({
  logger: { debug: vi.fn(), info: loggerInfoMock, warn: vi.fn(), error: vi.fn() },
}));

import {
  assembleWorkingUnderstanding,
  buildFacilitatorPromptInputsFromBundle,
} from "../services/working-understanding.js";
import { applyOwnedWorkInvestigationEnqueue } from "../services/owned-work-investigation.js";
import { buildFacilitatorSystemPrompt } from "../services/conference-room-facilitator-stream.js";

const SNAPSHOT: CompanyStateSnapshot = {
  companyId: "company-1",
  generatedAt: "2026-08-07T00:00:00.000Z",
  initiatives: [],
  activeIssues: [],
  blockedIssues: [],
  recentlyDoneIssues: [],
  agents: [],
  integrations: [],
  runHealthToday: { date: "2026-08-07", succeeded: 0, failed: 0, total: 0, successRatePercent: null },
  pendingApprovals: [],
  taskCounts: { open: 0, inProgress: 0, blocked: 0, inReview: 0 },
};

function knowledgeResultWith(score: number) {
  return {
    companyId: "company-1",
    wikiId: "wiki-1",
    indexVersion: 7,
    query: "q",
    chunks: [
      {
        chunkId: "chunk-1",
        path: "wiki/a.md",
        title: null,
        text: "text",
        score,
        sourceType: "wiki",
      },
    ],
    citations: [{ path: "wiki/a.md", chunkId: "chunk-1" }],
  };
}

const db = {} as Parameters<typeof assembleWorkingUnderstanding>[0];

function baseInput() {
  return {
    surface: "facilitator_stream" as const,
    companyId: "company-1",
    roomId: "room-1",
    roomTitle: "HQ",
    roomProjectId: null,
    roomMetadata: null,
    knowledgeUtterance: "KNOWLEDGE_BASIS where are we with the launch?",
    skillsUtterance: "SKILLS_BASIS @paperclip-board",
    actorUserId: "user-1",
    ceoAgentRow: { id: "agent-1", companyId: "company-1", name: "Proxy", adapterConfig: null },
    actOnBehalfEnabled: true,
    historyMetadata: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  snapshotWithMarkdownMock.mockResolvedValue({ snapshot: SNAPSHOT, markdown: "### Task counts" });
  retrieveKnowledgeMock.mockResolvedValue(knowledgeResultWith(0.7));
  skillsMock.mockResolvedValue("SKILLS_MD");
  projectBlocksMock.mockResolvedValue({ turnHome: null });
  personaMock.mockResolvedValue("PERSONA_MD");
  deriveRoomKindMock.mockResolvedValue("multi_human");
  loadUserModelMock.mockResolvedValue(undefined);
});

describe("assembleWorkingUnderstanding — seam wiring", () => {
  it("keeps the two utterance bases distinct: knowledge query from knowledgeUtterance, skills from skillsUtterance", async () => {
    await assembleWorkingUnderstanding(db, baseInput());
    const retrievedQuery = retrieveKnowledgeMock.mock.calls[0]?.[2] as string;
    expect(retrievedQuery).toContain("KNOWLEDGE_BASIS");
    expect(retrievedQuery).not.toContain("SKILLS_BASIS");
    expect(skillsMock).toHaveBeenCalledWith(db, "company-1", "SKILLS_BASIS @paperclip-board");
  });

  it("passes the resolved act-on-behalf compile boundary to the seam (multi_human + enabled → true)", async () => {
    await assembleWorkingUnderstanding(db, baseInput());
    expect(loadUserModelMock).toHaveBeenCalledTimes(1);
    expect(loadUserModelMock).toHaveBeenCalledWith(db, {
      companyId: "company-1",
      roomId: "room-1",
      userId: "user-1",
      roomKind: "multi_human",
      actOnBehalf: true,
    });
  });

  it("a private room compiles with actOnBehalf false even when the capability is on", async () => {
    deriveRoomKindMock.mockResolvedValue("private");
    await assembleWorkingUnderstanding(db, baseInput());
    expect(loadUserModelMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ roomKind: "private", actOnBehalf: false }),
    );
  });

  it("handoff surface: skills are skipped and the resolver is never called", async () => {
    const bundle = await assembleWorkingUnderstanding(db, {
      ...baseInput(),
      surface: "advisor_handoff",
      skillsUtterance: undefined,
      actOnBehalfEnabled: false,
    });
    expect(skillsMock).not.toHaveBeenCalled();
    expect(bundle.skills).toEqual({ status: "skipped" });
    expect(loadUserModelMock).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ actOnBehalf: false }),
    );
  });

  it("statuses reflect what loaded; person markdown comes only from the seam's return", async () => {
    loadUserModelMock.mockResolvedValue("## About this person");
    const bundle = await assembleWorkingUnderstanding(db, baseInput());
    expect(bundle.company.status).toBe("loaded");
    expect(bundle.company.snapshot).toBe(SNAPSHOT);
    expect(bundle.knowledge.status).toBe("loaded");
    expect(bundle.knowledge.adequacy.adequate).toBe(true);
    expect(bundle.person).toEqual({ status: "loaded", markdown: "## About this person" });
    expect(bundle.persona.instructionExcerpt).toBe("PERSONA_MD");
    expect(bundle.workReceipts.status).toBe("empty");
  });

  it("seam returning undefined maps to an empty person source, never a guess", async () => {
    const bundle = await assembleWorkingUnderstanding(db, baseInput());
    expect(bundle.person).toEqual({ status: "empty" });
  });

  it("emits the knowledge retrieval log with the exact pre-extraction field set", async () => {
    await assembleWorkingUnderstanding(db, baseInput());
    const call = loggerInfoMock.mock.calls.find(
      (args) => args[1] === "conference room CEO knowledge retrieval",
    );
    expect(call).toBeDefined();
    expect(Object.keys(call![0]).sort()).toEqual([
      "adequate",
      "chunkCount",
      "chunkIds",
      "companyId",
      "indexVersion",
      "queryHash",
      "roomId",
      "topScore",
      "turnHomeProjectId",
      "turnHomeSource",
    ]);
  });

  it("a loader failure rethrows — the turn fails exactly as the inline fan-out did", async () => {
    retrieveKnowledgeMock.mockRejectedValue(new Error("wiki down"));
    await expect(assembleWorkingUnderstanding(db, baseInput())).rejects.toThrow("wiki down");
  });

  it("prompt-input mapping preserves the inline call sites' exact bytes semantics", async () => {
    const bundle = await assembleWorkingUnderstanding(db, {
      ...baseInput(),
      surface: "advisor_handoff",
      skillsUtterance: undefined,
    });
    const inputs = buildFacilitatorPromptInputsFromBundle(bundle);
    expect(inputs.companyStateMarkdown).toBe("### Task counts");
    expect(inputs.promptOptions.mentionedSkillsMarkdown).toBeUndefined();
    expect(inputs.promptOptions.recentWorkReceiptsMarkdown).toBeUndefined();
    expect(inputs.promptOptions.instructionExcerpt).toBe("PERSONA_MD");
  });
});

describe("understanding posture in the live prompt", () => {
  it("inserts the posture block between act-on-behalf and the responsibility footer", () => {
    const prompt = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {
      actOnBehalfEnabled: true,
      accessibleRooms: [],
      understandingPostureMarkdown: "POSTURE_BLOCK — ask exactly ONE targeted question",
    });
    const actIdx = prompt.indexOf("Act on behalf (private Proxy thread only):");
    const postureIdx = prompt.indexOf("POSTURE_BLOCK");
    const footerIdx = prompt.indexOf("%%RESPONSIBILITY%%");
    expect(actIdx).toBeGreaterThan(-1);
    expect(postureIdx).toBeGreaterThan(actIdx);
    expect(footerIdx).toBeGreaterThan(postureIdx);
  });

  it("absent posture leaves the prompt without the section (pre-verdict bytes)", () => {
    const prompt = buildFacilitatorSystemPrompt("HQ", undefined, undefined, {});
    expect(prompt).not.toContain("Understanding posture");
    expect(prompt).not.toContain("POSTURE_BLOCK");
  });
});

describe("scoping suppresses the owned-work enqueue", () => {
  const WOULD_ENQUEUE = {
    companyId: "co-1",
    roomId: "room-1",
    triggerMessageId: "msg-1",
    humanText: "Look into why so many of our open tasks are blocked. Get back to me when you know.",
    knowledgeAdequacy: {
      adequate: false,
      reason: "no_chunks" as const,
      topScore: null,
      chunkCount: 0,
    },
    assistantText: "I'll dig into the blocked tasks and report back.",
    recommendation: null,
  };

  function insertSpyDb() {
    const values = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: "job-1" }]),
      }),
    });
    const insert = vi.fn().mockReturnValue({ values });
    return {
      db: { insert } as unknown as Parameters<typeof applyOwnedWorkInvestigationEnqueue>[0],
      insert,
    };
  }

  it("control: without a verdict the miss enqueues an owned investigation", async () => {
    const { db: fakeDb, insert } = insertSpyDb();
    const result = await applyOwnedWorkInvestigationEnqueue(fakeDb, WOULD_ENQUEUE);
    expect(insert).toHaveBeenCalled();
    expect(result.ownedWorkJobId).toBe("job-1");
    expect(result.knowledgeOutcome).toBe("enqueued");
  });

  it("a scoping_conversation verdict suppresses the enqueue entirely", async () => {
    const { db: fakeDb, insert } = insertSpyDb();
    const result = await applyOwnedWorkInvestigationEnqueue(fakeDb, {
      ...WOULD_ENQUEUE,
      understandingVerdict: "scoping_conversation",
    });
    expect(insert).not.toHaveBeenCalled();
    expect(result.ownedWorkJobId).toBeNull();
  });

  it("proceed and ask_targeted verdicts leave the enqueue decision untouched", async () => {
    for (const verdict of ["proceed", "ask_targeted"] as const) {
      const { db: fakeDb, insert } = insertSpyDb();
      const result = await applyOwnedWorkInvestigationEnqueue(fakeDb, {
        ...WOULD_ENQUEUE,
        understandingVerdict: verdict,
      });
      expect(insert, `verdict ${verdict} must not change enqueue`).toHaveBeenCalled();
      expect(result.ownedWorkJobId).toBe("job-1");
    }
  });
});
