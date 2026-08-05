import { describe, expect, it } from "vitest";
import {
  buildFacilitatorLlmMessages,
  buildFacilitatorSystemPrompt,
  ceoOfferedToSummarizeCompletedWork,
  detectCompletedIssueSummaryAffirmation,
  detectPendingRecommendationAffirmation,
  formatRoomPresenceForPrompt,
  isAffirmativeUserReply,
  isSoftAckUserReply,
} from "../services/conference-room-facilitator-stream.js";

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
    expect(prompt).toContain("do NOT invent a free-form");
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

  it("instructs a short on-it reply after verbal recommendation accept", () => {
    const prompt = buildFacilitatorSystemPrompt("Proxy", undefined, undefined, {
      recommendationJustAccepted: true,
    });
    expect(prompt).toContain("it was accepted and filed this turn");
    expect(prompt).toContain("Do NOT summarize the task");
    expect(prompt).toContain("here's a task summary");
  });
});
