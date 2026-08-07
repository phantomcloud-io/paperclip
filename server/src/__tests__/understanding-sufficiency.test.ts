import { describe, expect, it } from "vitest";
import type { CompanyStateSnapshot } from "../services/company-state.js";
import {
  COLD_START_MAX_AGENTS,
  assessUnderstandingSufficiency,
  isProduceIntent,
  renderUnderstandingPostureMarkdown,
} from "../services/understanding-sufficiency.js";
import type {
  PersonContextSignal,
  WorkingUnderstandingBundle,
} from "../services/working-understanding-bundle.js";

const DOGFOOD_PRODUCE_UTTERANCE =
  "I need help building Phantom Agent. I think I need an engineering team, but I'm not sure what the right structure is.";

const ORDINARY_TURNS = [
  "Where are we with Phantom Agent?",
  "Why hasn't the browser work shipped?",
  "Do we actually need another engineer?",
  "What should I be worried about?",
];

function makeSnapshot(input: {
  goals?: number;
  activeOpen?: number;
  inProgress?: number;
  blocked?: number;
  inReview?: number;
  agents?: number;
  integrations?: number;
}): CompanyStateSnapshot {
  return {
    companyId: "company-1",
    generatedAt: "2026-08-07T00:00:00.000Z",
    initiatives: Array.from({ length: input.goals ?? 0 }, (_, i) => ({
      title: `Goal ${i + 1}`,
      status: "active",
      level: "company",
    })),
    activeIssues: [],
    blockedIssues: [],
    recentlyDoneIssues: [],
    agents: Array.from({ length: input.agents ?? 1 }, (_, i) => ({
      name: i === 0 ? "Proxy" : `Agent ${i}`,
      role: i === 0 ? "ceo" : "engineer",
      status: "active",
      currentIssueIdentifier: null,
    })),
    integrations: Array.from({ length: input.integrations ?? 0 }, (_, i) => ({
      provider: `provider-${i}`,
      status: "connected",
      externalRef: null,
    })),
    runHealthToday: {
      date: "2026-08-07",
      succeeded: 0,
      failed: 0,
      total: 0,
      successRatePercent: null,
    },
    pendingApprovals: [],
    taskCounts: {
      open: input.activeOpen ?? 0,
      inProgress: input.inProgress ?? 0,
      blocked: input.blocked ?? 0,
      inReview: input.inReview ?? 0,
    },
  };
}

const COLD_SNAPSHOT = makeSnapshot({ goals: 0, activeOpen: 0, agents: 1 });
const RICH_SNAPSHOT = makeSnapshot({
  goals: 2,
  activeOpen: 4,
  inProgress: 2,
  agents: 4,
  integrations: 2,
});

function makeBundle(
  overrides: {
    snapshot?: CompanyStateSnapshot | undefined;
    companyStatus?: WorkingUnderstandingBundle["company"]["status"];
    adequate?: boolean;
    projectFocus?: "working_context" | "room_project" | "personal_default" | "none";
    projectName?: string;
    person?: WorkingUnderstandingBundle["person"];
  } = {},
): WorkingUnderstandingBundle {
  const adequate = overrides.adequate ?? false;
  const focus = overrides.projectFocus ?? "none";
  return {
    surface: "facilitator_stream",
    companyId: "company-1",
    roomId: "room-1",
    assembledAt: "2026-08-07T00:00:00.000Z",
    company: {
      status: overrides.companyStatus ?? (overrides.snapshot ? "loaded" : "empty"),
      snapshot: overrides.snapshot,
      markdown: overrides.snapshot ? "### Task counts" : undefined,
    },
    knowledge: {
      status: adequate ? "loaded" : "empty",
      query: "query",
      result: null,
      adequacy: adequate
        ? { adequate: true, reason: "adequate", topScore: 0.8, chunkCount: 3 }
        : { adequate: false, reason: "no_chunks", topScore: null, chunkCount: 0 },
      markdown: adequate ? "Relevant Company Knowledge" : undefined,
    },
    project: {
      status: focus === "none" ? "empty" : "loaded",
      turnHome:
        focus === "none"
          ? null
          : {
              projectId: "project-1",
              projectName: overrides.projectName ?? "Phantom Agent",
              source: focus,
              memory: {},
            },
    },
    person: overrides.person ?? { status: "empty" },
    persona: { status: "loaded", instructionExcerpt: "persona" },
    skills: { status: "empty" },
    workReceipts: { status: "empty" },
  };
}

describe("isProduceIntent", () => {
  it("matches the dogfood produce utterance", () => {
    expect(isProduceIntent(DOGFOOD_PRODUCE_UTTERANCE)).toBe(true);
  });

  it.each([
    "I think I need an engineering team",
    "We need a landing page",
    "hire a designer for the app",
    "set up a repo for the mobile client",
    "help us launch the beta",
  ])("matches produce phrasing: %s", (utterance) => {
    expect(isProduceIntent(utterance)).toBe(true);
  });

  it.each(ORDINARY_TURNS)("does not match ordinary/judgment turns: %s", (utterance) => {
    expect(isProduceIntent(utterance)).toBe(false);
  });

  it("yields to investigation intent — discovery wins ties even when produce verbs match", () => {
    // "hire someone" matches the produce patterns; the investigation guard is
    // the only thing keeping this owned. Deleting the guard must fail here.
    expect(isProduceIntent("figure out what we need and hire someone")).toBe(false);
    expect(isProduceIntent("look into what we should build next")).toBe(false);
  });

  it.each([
    "Should we hire a designer?",
    "Do we need to build a new landing page?",
    "We should probably hire someone eventually",
  ])("deliberative and hedged phrasings are conversation, not production: %s", (utterance) => {
    expect(isProduceIntent(utterance)).toBe(false);
  });

  it("request-questions are still produce — deliberative does not swallow direct asks", () => {
    expect(isProduceIntent("Can you build me a quick script to check the logs?")).toBe(true);
  });

  it.each([
    "Let's not create a new project for this",
    "Don't hire anyone for the design work",
  ])("negated produce clauses never read as requests: %s", (utterance) => {
    expect(isProduceIntent(utterance)).toBe(false);
  });

  it("rejects empty and over-long utterances", () => {
    expect(isProduceIntent("   ")).toBe(false);
    expect(isProduceIntent(`build a ${"very ".repeat(150)}long thing`)).toBe(false);
  });
});

describe("assessUnderstandingSufficiency — dogfood acceptance scenarios", () => {
  it("proceeds on the produce ask when existing state already answers it", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "room_project" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("proceed");
    expect(result.askBudget).toBe(1);
    expect(result.reasons).toContain("knowledge_adequate");
    expect(result.reasons).toContain("known_project_focus");
  });

  it("asks exactly one targeted question when the produce ask has no recorded home", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("ask_targeted");
    expect(result.askBudget).toBe(1);
    expect(result.reasons).toEqual([
      "produce_intent",
      "knowledge_inadequate",
      "no_project_focus",
    ]);
  });

  it("opens a scoping conversation only on a genuinely cold company", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("scoping_conversation");
    expect(result.askBudget).toBe(1);
    expect(result.reasons).toEqual(["cold_start_produce_intent"]);
  });

  it.each(ORDINARY_TURNS)(
    "ordinary non-planning turn proceeds even on a knowledge miss with no focus: %s",
    (utterance) => {
      const result = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none" }),
        { utterance },
      );
      expect(result.verdict).toBe("proceed");
      expect(result.askBudget).toBe(1);
    },
  );
});

describe("assessUnderstandingSufficiency — rule boundaries (mutation kills)", () => {
  it("one goal flips cold-start scoping into ask_targeted", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({
        snapshot: makeSnapshot({ goals: 1, activeOpen: 0, agents: 1 }),
        adequate: false,
        projectFocus: "none",
      }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("ask_targeted");
  });

  it("a second staffed agent beyond the facilitator seat is not cold", () => {
    const cold = assessUnderstandingSufficiency(
      makeBundle({
        snapshot: makeSnapshot({ agents: COLD_START_MAX_AGENTS }),
        adequate: false,
        projectFocus: "none",
      }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    const staffed = assessUnderstandingSufficiency(
      makeBundle({
        snapshot: makeSnapshot({ agents: COLD_START_MAX_AGENTS + 1 }),
        adequate: false,
        projectFocus: "none",
      }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(cold.verdict).toBe("scoping_conversation");
    expect(staffed.verdict).toBe("ask_targeted");
  });

  it("blocked work counts as active work — a blocked issue is not cold", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({
        snapshot: makeSnapshot({ blocked: 1, agents: 1 }),
        adequate: false,
        projectFocus: "none",
      }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("ask_targeted");
  });

  it("unknown company depth is never treated as cold", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: undefined, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.signals.companyDepth).toBeNull();
    expect(result.verdict).toBe("ask_targeted");
  });

  it("adequate knowledge disarms ask_targeted", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("proceed");
  });

  it.each(["working_context", "room_project"] as const)(
    "a real project focus (%s) disarms ask_targeted",
    (projectFocus) => {
      const result = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus }),
        { utterance: DOGFOOD_PRODUCE_UTTERANCE },
      );
      expect(result.verdict).toBe("proceed");
      expect(result.reasons).toContain("known_project_focus");
    },
  );

  it("personal_default focus still asks, with its own reason code", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "personal_default" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE },
    );
    expect(result.verdict).toBe("ask_targeted");
    expect(result.reasons).toContain("personal_default_focus");
  });

  it("a deliberative question on a knowledge miss stays conversational — never a targeted ask", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: "Should we hire a designer?" },
    );
    expect(result.signals.intent.produce).toBe(false);
    expect(result.verdict).toBe("proceed");
  });

  it("discovery is owned, never bounced back: investigation miss proceeds", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: "Look into why the deploy failed and report back." },
    );
    expect(result.signals.intent.investigation).toBe(true);
    expect(result.verdict).toBe("proceed");
    expect(result.reasons).toContain("discovery_owned_downstream");
  });

  it("post-accept turns never steer", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE, recommendationJustAccepted: true },
    );
    expect(result.verdict).toBe("proceed");
    expect(result.askBudget).toBe(0);
    expect(result.reasons).toEqual(["recommendation_just_accepted"]);
  });

  it("brainstorm-summary turns never steer", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE, endingBrainstorm: true },
    );
    expect(result.verdict).toBe("proceed");
    expect(result.askBudget).toBe(0);
  });

  it("brainstorm mode explores — no scoping or targeted machinery", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none" }),
      { utterance: DOGFOOD_PRODUCE_UTTERANCE, conversationMode: "brainstorm" },
    );
    expect(result.verdict).toBe("proceed");
    expect(result.askBudget).toBe(1);
    expect(result.reasons).toEqual(["brainstorm_mode"]);
  });
});

describe("assessUnderstandingSufficiency — platform capability, blind to project and domain", () => {
  // Working Understanding is a platform capability. The dogfood project is
  // one fixture among any; the same rules must produce the same verdicts for
  // a domain the codebase has never heard of.
  const DOMAINS = [
    {
      name: "dogfood fixture (software)",
      projectName: "Phantom Agent",
      produceUtterance: DOGFOOD_PRODUCE_UTTERANCE,
      statusUtterance: "Where are we with Phantom Agent?",
    },
    {
      name: "synthetic non-software domain (bakery)",
      projectName: "Larkspur Bakery",
      produceUtterance:
        "I need help launching online ordering for the bakery. I think I need a small team, but I'm not sure what roles.",
      statusUtterance: "Where are we with the bakery site?",
    },
  ] as const;

  it.each(DOMAINS)(
    "$name: rich state proceeds, unplaced produce asks once, cold company scopes, status turn proceeds",
    ({ projectName, produceUtterance, statusUtterance }) => {
      const grounded = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "room_project", projectName }),
        { utterance: produceUtterance },
      );
      const unplaced = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none", projectName }),
        { utterance: produceUtterance },
      );
      const cold = assessUnderstandingSufficiency(
        makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none", projectName }),
        { utterance: produceUtterance },
      );
      const status = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none", projectName }),
        { utterance: statusUtterance },
      );
      expect(grounded.verdict).toBe("proceed");
      expect(unplaced.verdict).toBe("ask_targeted");
      expect(cold.verdict).toBe("scoping_conversation");
      expect(status.verdict).toBe("proceed");
    },
  );

  it("produces identical verdicts and reason codes across domains — no hidden project coupling", () => {
    const [dogfood, synthetic] = DOMAINS;
    for (const scenario of [
      { adequate: true, projectFocus: "room_project" as const },
      { adequate: false, projectFocus: "none" as const },
    ]) {
      const a = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, ...scenario, projectName: dogfood.projectName }),
        { utterance: dogfood.produceUtterance },
      );
      const b = assessUnderstandingSufficiency(
        makeBundle({ snapshot: RICH_SNAPSHOT, ...scenario, projectName: synthetic.projectName }),
        { utterance: synthetic.produceUtterance },
      );
      expect(b.verdict).toBe(a.verdict);
      expect(b.askBudget).toBe(a.askBudget);
      expect(b.reasons).toEqual(a.reasons);
    }
  });

  it("handles a turn where no project has yet been established", () => {
    // Brand-new relationship shape: no working context, no room project —
    // the turn home resolves to nothing and the verdict must not invent one.
    const result = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "none" }),
      { utterance: "Good morning — what's on deck today?" },
    );
    expect(result.signals.projectFocus).toBe("none");
    expect(result.verdict).toBe("proceed");
    expect(result.askBudget).toBe(1);
  });
});

describe("assessUnderstandingSufficiency — person context never drives the verdict (doctrine)", () => {
  const personVariants: Array<WorkingUnderstandingBundle["person"]> = [
    { status: "loaded", markdown: "## About this person\n- Prefers deep work mornings" },
    { status: "empty" },
    { status: "skipped" },
  ];
  const expectedSignals: PersonContextSignal[] = ["present", "empty", "withheld"];

  const scenarios: Array<{
    name: string;
    bundle: (person: WorkingUnderstandingBundle["person"]) => WorkingUnderstandingBundle;
    utterance: string;
  }> = [
    {
      name: "adequate everything",
      bundle: (person) =>
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "room_project", person }),
      utterance: DOGFOOD_PRODUCE_UTTERANCE,
    },
    {
      name: "produce miss",
      bundle: (person) =>
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none", person }),
      utterance: DOGFOOD_PRODUCE_UTTERANCE,
    },
    {
      name: "cold start",
      bundle: (person) =>
        makeBundle({ snapshot: COLD_SNAPSHOT, adequate: false, projectFocus: "none", person }),
      utterance: DOGFOOD_PRODUCE_UTTERANCE,
    },
    {
      name: "ordinary status turn",
      bundle: (person) =>
        makeBundle({ snapshot: RICH_SNAPSHOT, adequate: false, projectFocus: "none", person }),
      utterance: "Where are we with Phantom Agent?",
    },
  ];

  it.each(scenarios)(
    "identical verdict across present/empty/withheld person context: $name",
    ({ bundle, utterance }) => {
      const results = personVariants.map((person) =>
        assessUnderstandingSufficiency(bundle(person), { utterance }),
      );
      const [first, ...rest] = results;
      for (const result of rest) {
        expect(result.verdict).toBe(first!.verdict);
        expect(result.askBudget).toBe(first!.askBudget);
        expect(result.reasons).toEqual(first!.reasons);
      }
      expect(results.map((r) => r.signals.personContext)).toEqual(expectedSignals);
    },
  );

  it("an empty person model with everything else adequate proceeds — absence is never an interview", () => {
    const result = assessUnderstandingSufficiency(
      makeBundle({
        snapshot: RICH_SNAPSHOT,
        adequate: true,
        projectFocus: "room_project",
        person: { status: "empty" },
      }),
      { utterance: "What should we tackle next?" },
    );
    expect(result.signals.personContext).toBe("empty");
    expect(result.verdict).toBe("proceed");
  });
});

describe("renderUnderstandingPostureMarkdown", () => {
  function sufficiencyFor(overrides: {
    verdict: "proceed" | "ask_targeted" | "scoping_conversation";
    askBudget?: 0 | 1;
    reasons?: string[];
  }) {
    const base = assessUnderstandingSufficiency(
      makeBundle({ snapshot: RICH_SNAPSHOT, adequate: true, projectFocus: "room_project" }),
      { utterance: "Morning." },
    );
    return {
      verdict: overrides.verdict,
      askBudget: overrides.askBudget ?? 1,
      reasons: overrides.reasons ?? [],
      signals: base.signals,
    };
  }

  it("proceed renders answer-directly posture with the forward-question allowance", () => {
    const posture = renderUnderstandingPostureMarkdown(sufficiencyFor({ verdict: "proceed" }));
    expect(posture).toContain("Understanding posture (computed for this turn");
    expect(posture).toContain("answer or recommend directly");
    expect(posture).not.toContain("exactly ONE");
  });

  it("askBudget 0 forbids any ask and never says 'exactly ONE'", () => {
    const posture = renderUnderstandingPostureMarkdown(
      sufficiencyFor({ verdict: "proceed", askBudget: 0 }),
    );
    expect(posture).toContain("Do not ask any steering or clarifying question this turn.");
    expect(posture).not.toContain("exactly ONE");
    expect(posture).not.toContain("forward question");
  });

  it("ask_targeted names the missing-home gap and caps at exactly one question", () => {
    const posture = renderUnderstandingPostureMarkdown(
      sufficiencyFor({
        verdict: "ask_targeted",
        reasons: ["produce_intent", "knowledge_inadequate", "no_project_focus"],
      }),
    );
    expect(posture).toContain("where this work should live and what already exists for it");
    expect(posture).toContain("Ask exactly ONE targeted question");
    expect(posture).toContain("no checklists");
  });

  it("scoping opens a conversation and forbids creating work or promising investigation", () => {
    const posture = renderUnderstandingPostureMarkdown(
      sufficiencyFor({ verdict: "scoping_conversation" }),
    );
    expect(posture).toContain("scoping conversation");
    expect(posture).toContain("one useful question at a time");
    expect(posture).toContain("Do not create work");
    expect(posture).not.toContain("exactly ONE");
  });
});
