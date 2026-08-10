import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendUserModelTurnDirective,
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
  buildUserModelTurnDirective,
  ceoOfferedToSummarizeCompletedWork,
  detectCompletedIssueSummaryAffirmation,
  detectPendingRecommendationAffirmation,
  formatRoomPresenceForPrompt,
  isAffirmativeUserReply,
  isSoftAckUserReply,
  USER_MODEL_TURN_DIRECTIVE_PREFIX,
} from "../services/conference-room-facilitator-stream.js";
import { renderUserModelForPrompt } from "../services/user-model.js";
import {
  composeFacilitatorPersona,
  FACILITATOR_PERSONA_MAX_CHARS,
} from "../services/conference-room-facilitator-persona.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS,
  truncateInstructionExcerpt,
} from "../services/conference-room-advisor-stream.js";
import { logger } from "../middleware/logger.js";

// composeFacilitatorPersona's own dependencies are faked (the instruction
// bundle read and the logging sink); the composition under test stays real.
const { readFileMock } = vi.hoisted(() => ({ readFileMock: vi.fn() }));
vi.mock("../services/agent-instructions.js", () => ({
  agentInstructionsService: () => ({ readFile: readFileMock }),
}));
vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe("conference-room-facilitator-stream", () => {
  it("maps CEO agent messages to assistant turns", () => {
    expect(
      buildFacilitatorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "status?" },
          {
            authorType: "agent",
            authorUserId: null,
            authorAgentId: "ceo-1",
            body: "All clear.",
          },
        ],
        "ceo-1",
      ),
    ).toEqual([
      { role: "user", content: "[user-1]: status?" },
      { role: "assistant", content: "All clear." },
    ]);
  });

  it("uses human-readable speaker labels when provided", () => {
    expect(
      buildFacilitatorLlmMessages(
        [
          { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "yes, accept" },
        ],
        "ceo-1",
        new Map([["user-1", "Ben"]]),
      ),
    ).toEqual([{ role: "user", content: "[Ben]: yes, accept" }]);
  });

  it("includes conference room context in the system prompt", () => {
    expect(buildFacilitatorSystemPrompt("Proxy")).toContain("Room context");
    expect(buildFacilitatorSystemPrompt("Proxy")).toContain("Never tell humans to use Board Chat");
    expect(buildFacilitatorSystemPrompt("Proxy")).toContain("existingIssueIdentifier");
    expect(buildFacilitatorSystemPrompt("Proxy")).toContain("You are Proxy, the default facilitator");
    expect(buildFacilitatorSystemPrompt("Proxy")).not.toContain("CEO facilitator");
    expect(buildFacilitatorSystemPrompt("Proxy")).not.toContain(
      "Live company state (authoritative snapshot",
    );
  });

  it("requires a structured responsibility block on every reply", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy");
    expect(prompt).toContain("%%RESPONSIBILITY%%");
    expect(prompt).toContain("answered");
    expect(prompt).toContain("grounded");
    expect(prompt).toContain("knowledge_retrieval");
    expect(prompt).toContain("produce_work");
    expect(prompt).toContain("organization_judgment");
    expect(prompt).toContain("capability_gap");
    expect(prompt).toContain("NEVER emit a create-task recommendation");
    expect(prompt).toContain("Without it the host treats recall questions as ungrounded retrieval");
  });

  it("always injects Proxy operating principles (even without SOUL excerpt)", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy");
    expect(prompt).toContain("Operating contracts (authoritative");
    expect(prompt).toContain("retrieval-to-task theater");
    expect(prompt).toContain("A question creates an investigation, NOT a task");
    expect(prompt).toContain("Retrieval precedes delegation");
    expect(prompt).toContain("questions create ownership");
    expect(prompt).toContain("never promise follow-up the platform is not tracking");
    expect(prompt).toContain("durable background job is enqueued");
    expect(prompt).toContain("report OUTCOMES by default");
    expect(prompt).toContain("Approval ends discussion about execution");
    expect(prompt).toContain("just let me know how you'd like to proceed");
    expect(prompt).toContain("here's the task I'll be creating");
    expect(prompt).toContain("False completion destroys trust");
    expect(prompt).toContain("Delegate before you escalate");
    expect(prompt).toContain("Ask permission ONLY for");
    expect(prompt).toContain("Mid-meeting conduct");
    expect(prompt).toContain("exactly ONE forward question");
    expect(prompt).toContain("Q→A→silence");
    expect(prompt).toContain("Fail closed when signals are thin");
    expect(prompt).toContain("Founder override wins");
    expect(prompt).toContain("Founder intent → Company state");
    expect(prompt).toContain("Optimize for progress, not demonstrating intelligence");
    expect(prompt).toContain("Organizational structure");
    expect(prompt).toContain("organization_change");
    expect(prompt).toContain("Minimum useful structure");
    expect(prompt).toContain("Would you like me to create/rename/archive a project?");
    expect(prompt).toContain("rename_project");
    expect(prompt).toContain("archive_project");
    expect(prompt).toContain("Capability refuse");
    expect(prompt).toContain("never turn the founder into ops");
    expect(prompt).toContain("Never give terminal, shell, bash, PowerShell, curl, npm, or CLI tutorials");
    expect(prompt).toContain("Access Browser (login/session only — not a curl substitute)");
    expect(prompt).toContain("Conversational prosody");
    expect(prompt).toContain("Never hesitate on actions, approvals, confirmations");
    expect(prompt).not.toContain("Paperclip");
  });

  it("mid-meeting follow-up rules stay fail-closed and single-ask", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy");
    expect(prompt).toContain("At most one clarifying or forward ask per turn");
    expect(prompt).toContain("Soft acks and \"on it\" lines after Accept are not substantive answers");
    expect(prompt).toContain("do not re-raise the same beat");
    expect(prompt).toContain("never invent");
    // Week 2 redirect engine stays out of this always-on block
    expect(prompt).not.toContain("once per topic / session");
    expect(prompt).not.toContain("priority-mismatch redirect");
  });

  it("keeps operating principles when a SOUL excerpt is present", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      instructionExcerpt: "# Proxy\n\nYou are Proxy.\n",
    });
    expect(prompt).toContain("You are Proxy.");
    expect(prompt).toContain("Operating contracts (authoritative");
    expect(prompt.indexOf("You are Proxy.")).toBeLessThan(
      prompt.indexOf("Operating contracts (authoritative"),
    );
  });

  it("injects recent work receipts into the system prompt", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      recentWorkReceiptsMarkdown:
        "Recent work receipts (authoritative — you created or accepted this work; summarize from here, never say you lack details):\n\nReceipt 1:\n- title: Hire\n- reference: PHA-1",
    });
    expect(prompt).toContain("Recent work receipts");
    expect(prompt).toContain("PHA-1");
    expect(prompt).toContain("never say you lack details");
  });

  it("injects company state markdown into the system prompt", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", "### Integrations\n- github: connected");
    expect(prompt).toContain("Live company state (authoritative snapshot");
    expect(prompt).toContain("github: connected");
    expect(prompt).toContain("Do not ask humans to run curl");
  });

  it("injects relevant company knowledge into the system prompt", () => {
    const knowledge = [
      "Relevant Company Knowledge (indexed wiki — cite `path` when using facts below):",
      "- path: wiki/concepts/knowledge-base.md",
      "  heading: Knowledge Base",
      "  excerpt: Hosted migration uses wiki_chunks.",
    ].join("\n");
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, knowledge);
    expect(prompt).toContain("Relevant Company Knowledge");
    expect(prompt).toContain("wiki/concepts/knowledge-base.md");
    expect(prompt).toContain("cite the `path`");
  });

  it("uses brainstorm policy and suppresses task recommendation instructions", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      conversationMode: "brainstorm",
      modeObjective: "Design the knowledge layer",
    });
    expect(prompt).toContain("Conversation mode: Brainstorm");
    expect(prompt).toContain("Design the knowledge layer");
    expect(prompt).not.toContain('"assigneeAgentName":"Repository Engineer"');
    expect(prompt).toContain("brainstorm_summary");
  });

  it("adds end-brainstorm summary instructions", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      conversationMode: "brainstorm",
      endingBrainstorm: true,
    });
    expect(prompt).toContain("Brainstorm Summary");
    expect(prompt).toContain("session start and end markers");
    expect(prompt).toContain("do not reply");
    expect(prompt).toContain("brainstorm_summary");
  });

  it("scopes brainstorm mode to session bookends", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      conversationMode: "brainstorm",
    });
    expect(prompt).toContain("bookended by start/end markers");
    expect(prompt).toContain("Only messages between");
  });

  it("includes authoritative live presence and absence rules", () => {
    const empty = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      presentHumanParticipants: [],
    });
    expect(empty).toContain("Humans presently in this room");
    expect(empty).toContain("No humans are connected");
    expect(empty).toContain("Do not mention absent people at all");

    const withBen = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      presentHumanParticipants: [{ userId: "user-1", name: "Ben" }],
    });
    expect(withBen).toContain("- Ben");
    expect(withBen).toContain("ignore them entirely");
  });

  it("formats room presence for the prompt", () => {
    expect(formatRoomPresenceForPrompt([])).toContain("No humans are connected");
    expect(formatRoomPresenceForPrompt([{ userId: "u1", name: "Tim" }])).toContain("- Tim");
  });

  it("injects mentioned skill instructions into the system prompt", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      mentionedSkillsMarkdown: [
        "Active skills for this turn (from the human message — follow these instructions):",
        "--- /paperclip ---",
        "Use the Paperclip API for task coordination.",
      ].join("\n\n"),
    });
    expect(prompt).toContain("Active skills for this turn");
    expect(prompt).toContain("/paperclip");
    expect(prompt).toContain("Paperclip API");
  });

  it("detects affirmative replies to CEO summarize offers", async () => {
    expect(isAffirmativeUserReply("yes")).toBe(true);
    expect(isAffirmativeUserReply("Yes, do it.")).toBe(true);
    expect(isAffirmativeUserReply("Yes, do it")).toBe(true);
    expect(isAffirmativeUserReply("yes please")).toBe(true);
    expect(isAffirmativeUserReply("Yes — please do")).toBe(true);
    expect(isAffirmativeUserReply("maybe later")).toBe(false);
    expect(isSoftAckUserReply("Okay, thank you.")).toBe(true);
    expect(isSoftAckUserReply("thanks")).toBe(true);
    expect(isSoftAckUserReply("Yes, do it.")).toBe(false);
    expect(
      ceoOfferedToSummarizeCompletedWork(
        "Do you want me to pull the findings from PHA-1105 and surface them here?",
      ),
    ).toBe(true);

    const detection = await detectCompletedIssueSummaryAffirmation({
      history: [
        {
          id: "ceo-1",
          authorType: "agent",
          authorUserId: null,
          authorAgentId: "ceo-1",
          body: "Do you want me to pull the findings from PHA-1105 and surface them here?",
          metadata: null,
        },
        {
          id: "user-1",
          authorType: "user",
          authorUserId: "user-1",
          authorAgentId: null,
          body: "yes",
          metadata: null,
        },
      ],
      userMessageBody: "yes",
      ceoAgentId: "ceo-1",
      resolveIssueByIdentifier: async (identifier) =>
        identifier === "PHA-1105"
          ? { id: "issue-1105", status: "done", identifier: "PHA-1105" }
          : null,
    });

    expect(detection).toEqual({
      issueId: "issue-1105",
      completionSummaryMessageId: "ceo-1",
    });
  });

  it("forbids founder terminal/curl tutorials and offers owned refuse paths (Pass C)", () => {
    const prompt = buildFacilitatorSystemPrompt("Conference Room", undefined, undefined, {
      completedIssueContext: "Identifier: PHA-1105\nTitle: Investigate orphaned instance",
    });
    expect(prompt).toContain("Never tell humans to run curl");
    expect(prompt).toContain("shell/terminal commands");
    expect(prompt).toContain("bash, PowerShell");
    expect(prompt).toContain("npm/CLI");
    expect(prompt).toContain("refuse calmly");
    expect(prompt).toContain("no terminal tutorials");
    expect(prompt).toContain("investigate / Access Browser / recommend Accept");
    expect(prompt).toContain("When asked to run curl, shell, terminal");
    expect(prompt).toContain("Do not suggest curl, terminal/CLI steps");
    expect(prompt).toContain("The human affirmed your offer");
    expect(prompt).not.toContain("Paperclip");
  });

  it("detects verbal yes against a pending recommendation", () => {
    const detection = detectPendingRecommendationAffirmation({
      history: [
        {
          id: "ceo-rec",
          authorType: "agent",
          authorUserId: null,
          authorAgentId: "ceo-1",
          body: "I can look into the CI/CD worker pool decision.",
          metadata: {
            recommendation: {
              title: "Find CI/CD worker pool decision",
              description: "Locate the chosen vendor",
              status: "pending",
            },
          },
        },
        {
          id: "user-1",
          authorType: "user",
          authorUserId: "user-1",
          authorAgentId: null,
          body: "yes",
          metadata: null,
        },
      ],
      userMessageBody: "yes",
      ceoAgentId: "ceo-1",
    });
    expect(detection).toEqual({ messageId: "ceo-rec" });

    expect(
      detectPendingRecommendationAffirmation({
        history: [
          {
            id: "ceo-rec",
            authorType: "agent",
            authorUserId: null,
            authorAgentId: "ceo-1",
            body: "I can look into the CI/CD worker pool decision.",
            metadata: {
              recommendation: {
                title: "Find CI/CD worker pool decision",
                description: "Locate the chosen vendor",
                status: "pending",
              },
            },
          },
          {
            id: "user-1",
            authorType: "user",
            authorUserId: "user-1",
            authorAgentId: null,
            body: "Yes, do it.",
            metadata: null,
          },
        ],
        userMessageBody: "Yes, do it.",
        ceoAgentId: "ceo-1",
      }),
    ).toEqual({ messageId: "ceo-rec" });
  });

  it("does not invent a recommendation accept when none is pending", () => {
    expect(
      detectPendingRecommendationAffirmation({
        history: [
          {
            id: "ceo-1",
            authorType: "agent",
            authorUserId: null,
            authorAgentId: "ceo-1",
            body: "Want me to create a task?",
            metadata: null,
          },
          {
            id: "user-1",
            authorType: "user",
            authorUserId: "user-1",
            authorAgentId: null,
            body: "yes",
            metadata: null,
          },
        ],
        userMessageBody: "yes",
        ceoAgentId: "ceo-1",
      }),
    ).toBeNull();
  });

  it("injects the approved user model block with the imperative salience header", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      userModelMarkdown: [
        "## What is known about this user (approved)",
        "",
        "- Commits fastest against hard external deadlines. How to act: Propose a concrete date when planning work",
      ].join("\n"),
    });
    // New imperative header: instructs the model to APPLY it this turn.
    expect(prompt).toContain(
      "Apply the following about this person to how you respond this turn",
    );
    expect(prompt).toContain("overrides generic helpfulness");
    // Old descriptive label is gone (salience reframe, not just a reposition).
    expect(prompt).not.toContain("Approved user context (person-scoped");
    // The render body (renderUserModelForPrompt doctrine) is passed through untouched.
    expect(prompt).toContain("What is known about this user (approved)");
    expect(prompt).toContain("Commits fastest against hard external deadlines");
  });

  it("positions the user model block after company state and act-on-behalf and immediately before the responsibility block", () => {
    const userModelMarkdown = [
      "## What is known about this user (approved)",
      "",
      "- Commits fastest against hard external deadlines.",
    ].join("\n");
    const prompt = buildFacilitatorSystemPrompt(
      "Proxy",
      "### Integrations\n- github: connected",
      undefined,
      {
        userModelMarkdown,
        actOnBehalfEnabled: true,
        understandingPostureMarkdown: "Understanding posture: ask before assuming.",
      },
    );

    const userModelHeader = prompt.indexOf(
      "Apply the following about this person to how you respond this turn",
    );
    const companyState = prompt.indexOf(
      "Live company state (authoritative snapshot",
    );
    const actOnBehalf = prompt.indexOf(
      "Act on behalf (private Proxy thread only):",
    );
    const understandingPosture = prompt.indexOf(
      "Understanding posture: ask before assuming.",
    );
    const responsibilityBlock = prompt.indexOf(
      "Structured responsibility (required on every reply",
    );

    // Every section is actually present in the assembled prompt.
    expect(userModelHeader).toBeGreaterThan(-1);
    expect(companyState).toBeGreaterThan(-1);
    expect(actOnBehalf).toBeGreaterThan(-1);
    expect(understandingPosture).toBeGreaterThan(-1);
    expect(responsibilityBlock).toBeGreaterThan(-1);

    // Salience contract: user model sits AFTER company state / act-on-behalf...
    expect(userModelHeader).toBeGreaterThan(companyState);
    expect(userModelHeader).toBeGreaterThan(actOnBehalf);
    expect(userModelHeader).toBeGreaterThan(understandingPosture);
    // ...and BEFORE the responsibility block.
    expect(userModelHeader).toBeLessThan(responsibilityBlock);

    // Immediacy: nothing sits between the user model body and the responsibility
    // block; the responsibility block remains the final section.
    expect(prompt).toContain(
      `${userModelMarkdown}\n\nStructured responsibility (required on every reply`,
    );
    expect(prompt.trimEnd().endsWith("- general: everything else.")).toBe(true);
  });

  it("omits the user model block cleanly when absent or empty", () => {
    const withoutOption = buildFacilitatorSystemPrompt("Proxy");
    expect(withoutOption).not.toContain(
      "Apply the following about this person to how you respond this turn",
    );
    expect(withoutOption).not.toContain("What is known about this user");

    const withEmpty = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      userModelMarkdown: "",
    });
    expect(withEmpty).not.toContain(
      "Apply the following about this person to how you respond this turn",
    );

    const withWhitespace = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      userModelMarkdown: "   \n  ",
    });
    expect(withWhitespace).not.toContain(
      "Apply the following about this person to how you respond this turn",
    );
  });

  it("instructs a short on-it reply after verbal recommendation accept", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      recommendationJustAccepted: true,
    });
    expect(prompt).toContain("it was accepted and filed this turn");
    expect(prompt).toContain("Do NOT summarize the task");
    expect(prompt).toContain("here's a task summary");
  });
});

describe("composeFacilitatorPersona", () => {
  const agent = {
    id: "agent-1",
    companyId: "company-1",
    name: "Proxy",
    adapterConfig: {},
  };

  /**
   * Path-aware bundle stub. compose reads two paths now (the product-owned
   * SOUL.md and the tenant overlay at overlay/SOUL.md), so a path-blind
   * mockResolvedValue would hand the same bytes back for both and invent an
   * overlay every agent in these cases does not have.
   */
  function mockBundleFiles(files: Record<string, string>) {
    readFileMock.mockImplementation(async (_agent: unknown, relativePath: string) => {
      const content = files[relativePath];
      if (content === undefined) throw new Error(`ENOENT ${relativePath}`);
      return { content };
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes a short SOUL.md through trimmed and untouched", async () => {
    mockBundleFiles({ "SOUL.md": "  You are Proxy. Warm, direct.  \n" });
    await expect(composeFacilitatorPersona(agent)).resolves.toBe(
      "You are Proxy. Warm, direct.",
    );
    expect(readFileMock).toHaveBeenCalledWith(agent, "SOUL.md");
  });

  // Was: "truncates oversized personas identically to the replaced inline
  // blocks", which pinned parity with the ADVISOR budget. That parity WAS the
  // defect: it discarded 68% of the shipped 12,540 char Proxy persona, so Voice
  // and Tone, Taste, Boundaries, Quiet competence and Mid-meeting conduct never
  // reached the model. The contract is now an explicit facilitator budget.
  it("does NOT truncate a persona that only exceeds the advisor budget", async () => {
    const content = "P".repeat(ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS + 500);
    mockBundleFiles({ "SOUL.md": content });
    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toBe(content);
    expect(persona).not.toContain("[truncated");
    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
  });

  it("keeps the real shipped Proxy persona whole", async () => {
    // The regression test that would have caught this: the ACTUAL onboarding
    // asset, not a synthetic string, so growing the real file past the budget
    // fails here instead of silently degrading Proxy in production.
    const soulPath = fileURLToPath(
      new URL("../onboarding-assets/proxy/SOUL.md", import.meta.url),
    );
    const content = await readFile(soulPath, "utf8");
    expect(content.trim().length).toBeGreaterThan(
      ADVISOR_INSTRUCTION_EXCERPT_MAX_CHARS,
    );
    mockBundleFiles({ "SOUL.md": content });
    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toBe(content.trim());
    expect(persona).not.toContain("[truncated");
    // Sections that live in the back half and were previously discarded.
    for (const heading of [
      "## Voice and Tone",
      "## Boundaries",
      "### Quiet competence",
      "### Mid-meeting conduct",
      "## Other rooms (act on behalf)",
    ]) {
      expect(persona).toContain(heading);
    }
  });

  it("truncates and WARNS when a persona exceeds the facilitator budget", async () => {
    const content = "P".repeat(FACILITATOR_PERSONA_MAX_CHARS + 500);
    mockBundleFiles({ "SOUL.md": content });
    const persona = await composeFacilitatorPersona(agent);
    expect(persona).toBe(
      `${content.slice(0, FACILITATOR_PERSONA_MAX_CHARS)}\n\n[truncated for instruction excerpt token budget]`,
    );
    expect(persona).toBe(
      truncateInstructionExcerpt(content, FACILITATOR_PERSONA_MAX_CHARS),
    );
    // Losing behavioral doctrine must never be silent again.
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        companyId: "company-1",
        personaChars: content.length,
        maxChars: FACILITATOR_PERSONA_MAX_CHARS,
      }),
      "Facilitator persona exceeds its budget and will be truncated; behavioral doctrine may be lost",
    );
  });

  it("returns null for a missing agent row without reading", async () => {
    await expect(composeFacilitatorPersona(null)).resolves.toBeNull();
    expect(readFileMock).not.toHaveBeenCalled();
  });

  // Sized against the FACILITATOR budget, not the advisor one: at 4,500 chars
  // nothing truncates any more, so the old sizing proved only that append works,
  // not that it survives a cut.
  it("appends a tenant overlay after the persona budget, not inside it", async () => {
    const content = "P".repeat(FACILITATOR_PERSONA_MAX_CHARS + 500);
    mockBundleFiles({ "SOUL.md": content, "overlay/SOUL.md": "TENANT_MARKER_KEPT" });
    const persona = await composeFacilitatorPersona(agent);
    const marker = "[truncated for instruction excerpt token budget]";
    expect(persona).toContain(marker);
    expect(persona).toContain("TENANT_MARKER_KEPT");
    expect(readFileMock).toHaveBeenCalledWith(agent, "overlay/SOUL.md");
    // The overlay lands AFTER the truncation marker, i.e. outside the region the
    // budget cut, which is the whole point of the ordering.
    expect(persona!.indexOf("TENANT_MARKER_KEPT")).toBeGreaterThan(persona!.indexOf(marker));
  });

  it("warns and returns null persona when the persona file cannot be read", async () => {
    readFileMock.mockRejectedValue(new Error("ENOENT"));
    await expect(composeFacilitatorPersona(agent)).resolves.toBeNull();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "agent-1", companyId: "company-1" }),
      "Unable to load facilitator SOUL.md; continuing without agent persona",
    );
  });

  it("emits userModelMarkdown OUTSIDE the persona excerpt truncation", async () => {
    // Oversized persona: composed excerpt ends in the truncation marker. The
    // user model block must still land intact in its own prompt region.
    mockBundleFiles({ "SOUL.md": "p".repeat(FACILITATOR_PERSONA_MAX_CHARS + 1) });
    const instructionExcerpt = await composeFacilitatorPersona(agent);
    const truncationMarker = "[truncated for instruction excerpt token budget]";
    expect(instructionExcerpt).toContain(truncationMarker);

    const userModelMarkdown = [
      "## What is known about this user (approved)",
      "",
      "- Commits fastest against hard external deadlines. How to act: Propose a concrete date when planning work",
    ].join("\n");
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      instructionExcerpt,
      userModelMarkdown,
    });

    // The whole block survives verbatim: the persona budget never cuts it.
    expect(prompt).toContain(userModelMarkdown);
    // And it sits after the truncated persona region, in its own section.
    expect(prompt.indexOf(userModelMarkdown)).toBeGreaterThan(
      prompt.indexOf(truncationMarker),
    );
    expect(prompt).toContain(
      "Apply the following about this person to how you respond this turn",
    );
  });
});


// ---------------------------------------------------------------------------
// User Model post-history turn-directive (diagnostic). Exercises the REAL
// assembly seam the facilitator route uses: base payload built by the real
// buildFacilitatorLlmMessages, then the real appendUserModelTurnDirective. No
// mocking of the seam under test.
// ---------------------------------------------------------------------------
describe("user-model post-history turn-directive assembly", () => {
  const HISTORY = [
    { authorType: "agent", authorUserId: null, authorAgentId: "ceo-1", body: "Hi." },
    { authorType: "user", authorUserId: "user-1", authorAgentId: null, body: "Plan the launch." },
  ];
  const approvedMarkdown = [
    "## What is known about this user (approved)",
    "",
    "- Commits fastest against hard external deadlines. How to act: Propose a concrete date",
  ].join("\n");

  function basePayload() {
    return buildFacilitatorLlmMessages(HISTORY, "ceo-1", new Map([["user-1", "Ben"]]));
  }

  it("appends the directive as the LAST message with role system, after the current user message", () => {
    const base = basePayload();
    const out = appendUserModelTurnDirective(base, approvedMarkdown);

    expect(out).toHaveLength(base.length + 1);
    const last = out[out.length - 1]!;
    expect(last.role).toBe("system");
    expect(last.content.startsWith(USER_MODEL_TURN_DIRECTIVE_PREFIX)).toBe(true);
    expect(last.content).toContain(approvedMarkdown);

    // Strictly after the current user message in the assembled payload.
    const userIdx = out.findIndex((m) => m.content === "[Ben]: Plan the launch.");
    const directiveIdx = out.length - 1;
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(directiveIdx).toBeGreaterThan(userIdx);
  });

  it("no-impersonation guard: the directive role is never \"user\" and its text is not attributed to the human", () => {
    const directive = buildUserModelTurnDirective(approvedMarkdown)!;
    expect(directive.role).toBe("system");
    expect(directive.role).not.toBe("user");
    // The directive is not shaped like a transcribed human turn ("[label]: ...").
    expect(directive.content.startsWith("[")).toBe(false);
  });

  it("does not append and does not mutate the base payload when no approved insight is present", () => {
    for (const empty of [undefined, null, "", "   \n  "]) {
      const base = basePayload();
      const snapshot = JSON.parse(JSON.stringify(base));
      const out = appendUserModelTurnDirective(base, empty as string | undefined | null);
      expect(out).toBe(base); // same reference, nothing appended
      expect(base).toEqual(snapshot); // input untouched
      expect(out.some((m) => m.role === "system")).toBe(false);
    }
  });

  it("is non-mutating: the history-derived array (which feeds persistence and act-on-behalf) is never modified", () => {
    const base = basePayload();
    const snapshot = JSON.parse(JSON.stringify(base));
    const out = appendUserModelTurnDirective(base, approvedMarkdown);
    expect(out).not.toBe(base);
    expect(base).toEqual(snapshot);
    expect(base.some((m) => m.role === "system")).toBe(false);
  });

  it("preserves the tentative tier hedge verbatim from the real renderer (does not restate it as fact)", () => {
    const tentativeMarkdown = renderUserModelForPrompt({
      included: [
        {
          id: "insight-1",
          statement: "Commits fastest against hard external deadlines",
          category: "work_style",
          implication: "Propose a concrete date when planning work",
          tier: "tentative",
        },
      ],
      omissions: [],
      surface: "facilitator",
      compiledAt: new Date().toISOString(),
    });
    expect(tentativeMarkdown).toContain("Based on what you have shared so far:");

    const directive = buildUserModelTurnDirective(tentativeMarkdown)!;
    // The hedge survives verbatim into the directive; nothing rewrites it to a
    // factual claim.
    expect(directive.content).toContain("Based on what you have shared so far:");
    expect(directive.content).toContain(tentativeMarkdown);
  });

  it("frames the block as approved behavioral guidance for THIS turn, not background knowledge", () => {
    const directive = buildUserModelTurnDirective(approvedMarkdown)!;
    expect(directive.content).toContain("approved behavioral guidance");
    expect(directive.content).toContain("THIS");
    expect(directive.content).toContain("not background knowledge");
    expect(directive.content).toContain("keep its stated confidence level");
    // No em dashes (workspace policy).
    expect(directive.content.includes("\u2014")).toBe(false);
  });
});
