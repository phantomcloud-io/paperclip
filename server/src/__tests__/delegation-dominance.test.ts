/**
 * Delegation dominance (founder GO 2026-08-09, replay-7 trace).
 *
 * Invariant: delegation recognized -> Proxy self-execution prohibited ->
 * the governed delegation object either materializes or explicitly fails
 * with the unresolved requirement. No third state where Proxy says it will
 * delegate and creates nothing, and no path where the delegation-blind
 * owned-work machinery hijacks the turn into self-investigation.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyOwnedWorkInvestigationEnqueue,
  INVESTIGATION_ENQUEUE_GAP_STRING,
  shouldEnqueueOwnedWorkInvestigation,
} from "../services/owned-work-investigation.js";

const h = vi.hoisted(() => ({
  llmOutput: "" as string,
  llmCalls: [] as Array<{ systemPrompt?: string; messages: Array<{ role: string; content: string }> }>,
  llmError: null as Error | null,
}));

vi.mock("../services/board-chat-llm-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/board-chat-llm-stream.js")>()),
  streamBoardChatLlm: vi.fn(async (input: { systemPrompt?: string; messages: Array<{ role: string; content: string }> }) => {
    h.llmCalls.push({ systemPrompt: input.systemPrompt, messages: input.messages });
    if (h.llmError) throw h.llmError;
    return h.llmOutput;
  }),
}));

const { materializeDelegationRecommendation } = await import(
  "../services/delegation-materialization.js"
);

const ROSTER = [
  { name: "MichaelDavis", role: "engineer", status: "idle" },
  { name: "ShirleyNguyen", role: "engineer", status: "idle" },
  { name: "SophiaGarcia", role: "engineer", status: "working" },
  { name: "OldTimer", role: "engineer", status: "terminated" },
];

const REQUEST =
  "Have the engineering team look into why the organization view doesn't refresh after new agents are created";

const baseInput = () => ({
  llm: { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-test" },
  actorPhrase: "the engineering team",
  userMessageBody: REQUEST,
  roster: ROSTER,
  projectNames: ["Phantom Agent"],
});

beforeEach(() => {
  h.llmOutput = "";
  h.llmError = null;
  h.llmCalls.length = 0;
});

describe("materializeDelegationRecommendation: governed recovery contract", () => {
  it("materializes a task card from valid constrained output", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "Investigate stale Organization view after agent creation",
      description: "Find out why the Organization view does not refresh after new agents are created.",
      assigneeAgentName: "MichaelDavis",
      projectName: "Phantom Agent",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("materialized");
    if (result.outcome !== "materialized") throw new Error("unreachable");
    expect(result.recommendation.kind).toBe("task");
    expect(result.recommendation.title).toContain("Organization view");
    expect(result.recommendation.assigneeAgentName).toBe("MichaelDavis");
    expect(result.recommendation.projectName).toBe("Phantom Agent");
    expect(result.recommendation.sourceExcerpt).toContain("Have the engineering team");
    expect(result.prose).toContain("ready for your Accept");
    expect(result.prose).not.toMatch(/—/);
  });

  it("keeps judgment inside the constraint: roster and projects ride in the call, nothing hard-coded", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "T",
      assigneeRole: "engineer",
    });
    await materializeDelegationRecommendation(baseInput());
    const call = h.llmCalls[0]!;
    expect(call.systemPrompt).toContain("exactly ONE governed task");
    expect(call.systemPrompt).not.toMatch(/engineering team|organization view/i);
    const payload = call.messages[0]!.content;
    expect(payload).toContain("MichaelDavis (engineer, idle)");
    expect(payload).not.toContain("OldTimer");
    expect(payload).toContain("Phantom Agent");
    expect(payload).toContain(REQUEST);
  });

  it("accepts code-fenced JSON and role-only assignees", async () => {
    h.llmOutput =
      '```json\n{"canMaterialize": true, "title": "Fix refresh", "description": "d", "assigneeRole": "Backend Engineer"}\n```';
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("materialized");
    if (result.outcome !== "materialized") throw new Error("unreachable");
    expect(result.recommendation.assigneeRole).toBe("Backend Engineer");
    expect(result.recommendation.assigneeAgentName).toBeUndefined();
  });

  it("never invents assignees: an off-roster name without a role fails validation as error", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "T",
      assigneeAgentName: "TotallyMadeUp",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("error");
    if (result.outcome !== "error") throw new Error("unreachable");
    expect(result.prose).toContain("Nothing was filed yet");
  });

  it("never invents projects: unknown projectName is dropped, card still materializes", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "T",
      assigneeRole: "engineer",
      projectName: "Some Other Project",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("materialized");
    if (result.outcome !== "materialized") throw new Error("unreachable");
    expect(result.recommendation.projectName).toBeUndefined();
  });

  it("resolves roster names case-insensitively back to canonical casing", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "T",
      assigneeAgentName: "michaeldavis",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("materialized");
    if (result.outcome !== "materialized") throw new Error("unreachable");
    expect(result.recommendation.assigneeAgentName).toBe("MichaelDavis");
  });

  it("sanitizes card text: platform markers stripped, lengths capped", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: true,
      title: "%%RECOMMENDATION%% Fix the refresh " + "x".repeat(500),
      description: "%%RESPONSIBILITY%% do the work\u0000now",
      assigneeRole: "engineer",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("materialized");
    if (result.outcome !== "materialized") throw new Error("unreachable");
    expect(result.recommendation.title).not.toContain("%%");
    expect(result.recommendation.title.length).toBeLessThanOrEqual(160);
    expect(result.recommendation.description).not.toContain("%%");
    expect(result.recommendation.description).toContain("do the work now");
  });

  it("surfaces the specific missing decision instead of inventing", async () => {
    h.llmOutput = JSON.stringify({
      canMaterialize: false,
      missingDecision: "no staffed worker covers mobile client work",
    });
    const result = await materializeDelegationRecommendation(baseInput());
    expect(result.outcome).toBe("missing_decision");
    if (result.outcome !== "missing_decision") throw new Error("unreachable");
    expect(result.missing).toBe("no staffed worker covers mobile client work");
    expect(result.prose).toContain("one decision is needed first");
    expect(result.prose).toContain("no staffed worker covers mobile client work");
  });

  it("fails honestly on unparseable output and on llm errors: no throw, no investigation claim", async () => {
    h.llmOutput = "I think Michael should probably handle it!";
    const garbage = await materializeDelegationRecommendation(baseInput());
    expect(garbage.outcome).toBe("error");
    expect(garbage.prose).not.toMatch(/look into|investigat/i);

    h.llmError = new Error("provider down");
    const errored = await materializeDelegationRecommendation(baseInput());
    expect(errored.outcome).toBe("error");
    expect(errored.prose).toContain("Nothing was filed yet");
  });
});

describe("A: the owned-work gate has NO jurisdiction on delegation turns", () => {
  it("treatAsInvestigation false blocks the enqueue even for investigation-shaped text with no card", () => {
    expect(
      shouldEnqueueOwnedWorkInvestigation({
        humanText: REQUEST,
        assistantText: "I don't have a definitive answer yet.",
        hasRecommendation: false,
        treatAsInvestigation: false,
      }),
    ).toBe(false);
  });

  it("the same input WITHOUT the delegation override still enqueues (the replay-7 behavior this fix removes)", () => {
    expect(
      shouldEnqueueOwnedWorkInvestigation({
        humanText: REQUEST,
        assistantText: "I don't have a definitive answer yet.",
        hasRecommendation: false,
      }),
    ).toBe(true);
  });

  it("WHY the route bypasses the gate entirely: the REAL gate's fail-closed branch clobbers a materialized outcome when the raw primary prose was a deferral (review B1, run-proven)", async () => {
    // A db that throws on ANY access proves no database path is reached.
    const throwingDb = new Proxy(
      {},
      {
        get() {
          throw new Error("db must not be touched");
        },
      },
    ) as never;
    const result = await applyOwnedWorkInvestigationEnqueue(throwingDb, {
      companyId: "c1",
      roomId: "r1",
      triggerMessageId: "m1",
      humanText: REQUEST,
      assistantText: 'This is ready for your Accept: "Investigate stale Organization view" for MichaelDavis.',
      rawAssistantText:
        "I'll look into why the organization view isn't refreshing and get back to you shortly.",
      recommendation: { title: "Investigate stale Organization view", kind: "task" },
      treatAsInvestigation: false,
    });
    // The gate destroys the governed outcome: gap string, card gone. THIS is
    // why delegation turns must never enter this function. If this pin ever
    // fails because the gate became delegation-aware, the route bypass can be
    // reconsidered; until then it is load-bearing.
    expect(result.assistantText).toBe(INVESTIGATION_ENQUEUE_GAP_STRING);
    expect(result.recommendation).toBeNull();
  });
});

describe("structural pins: the route enforces the invariant and it cannot be deleted quietly", () => {
  const here = new URL(".", import.meta.url).pathname;
  const routeSource = readFileSync(`${here}../routes/conference-rooms.ts`, "utf-8");

  it("delegation intent is computed once, next to the handoff flag, for both seams", () => {
    expect(routeSource).toMatch(
      /respondingToAdvisorHandoff = Boolean\(replyToAgentMessageId\);[\s\S]{0,400}const delegationIntent = respondingToAdvisorHandoff\s*\?\s*null\s*:\s*detectDelegationIntent\(messageBody\)/,
    );
    expect(routeSource.match(/const delegationIntent =/g)).toHaveLength(1);
  });

  it("the owned-work gate is BYPASSED on delegation turns, never merely flagged", () => {
    expect(routeSource).toMatch(
      /const ownedWorkGated[\s\S]{0,200}=\s*delegationIntent\s*\?\s*\{\s*assistantText: delegationAssistantText,\s*recommendation: delegationRecommendation,\s*ownedWorkJobId: null,\s*knowledgeOutcome: "passthrough",\s*\}\s*:\s*await applyOwnedWorkInvestigationEnqueue\(/,
    );
  });

  it("materialization runs exactly when delegation fired, the finalize is not errored, and the primary response carried no card", () => {
    expect(routeSource).toMatch(
      /if \(delegationIntent && !forceStopped && !errorMessage\) \{\s*if \(filteredRecommendation\) \{\s*delegationOutcome = "primary";\s*\} else \{\s*const materialization = await materializeDelegationRecommendation\(/,
    );
  });

  it("the receipt distinguishes primary from recovery and the outcome is logged as an enum", () => {
    expect(routeSource).toContain("delegationReceipt");
    expect(routeSource).toMatch(/actorPhrase: delegationIntent!\.actorPhrase/);
    expect(routeSource).toMatch(/\{ roomId, triggerMessageId: userMessage\.id, delegationOutcome \}/);
  });

  it("the owned-work gate consumes the delegation-adjusted recommendation and prose", () => {
    expect(routeSource).toMatch(/assistantText: delegationAssistantText,/);
    expect(routeSource).toMatch(/recommendation: delegationRecommendation,/);
  });
});
