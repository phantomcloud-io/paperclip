/**
 * Scenario Contract Suite — founder transcripts.
 *
 * PERMANENT, language-level acceptance tests. Each case is an ACTUAL phrase the
 * founder spoke to Proxy this week, driven through the REAL conference-rooms
 * route (and, for review dispositions, the REAL issue-thread-interaction
 * service) against REAL embedded-Postgres rows. Only the model transports are
 * faked.
 *
 * Every assertion is a DURABLE OUTCOME — the right durable object changed,
 * exactly one task exists, the right worker woke, the session closed, a
 * disposition/approval row armed — plus the reusable invariant that NO operational
 * claim is spoken without a durable record produced that turn. Nothing here
 * asserts on wording: the words are the model's; the durable state is the
 * contract. See docs/PROXY_OPERATING_DOCTRINE.md.
 *
 * Why this suite exists: this week nearly every Proxy failure reduced to the LLM
 * owning operational truth (does a task exist, is it done, was it reopened, did a
 * worker finish, how many approvals). Manual dogfood kept rediscovering the same
 * bug class. This suite pins the contract so the class is caught in CI, forever.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  commitmentRecords,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  issueThreadInteractions,
  roomMessages,
  rooms,
} from "@paperclipai/db";
import {
  startEmbeddedPostgresTestDatabase,
} from "../helpers/embedded-postgres.js";
import { resolveEmbeddedPostgresDescribe } from "../helpers/embedded-postgres-gate.js";
import {
  assertNoUnbackedOperationalClaims,
  assertReplyClaimsAreBacked,
  detectOperationalClaims,
  enableConferenceRooms,
  getAgentByName,
  getCeoAgentId,
  latestAgentReply,
  ownedWorkRowCount,
  seedScenarioCompany,
  speakToProxy,
  type Db,
} from "./harness.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const describeEmbeddedPostgres = await resolveEmbeddedPostgresDescribe(
  "scenario-contract founder transcripts",
);

// Only the model/transport seams are faked. Everything else is the real route,
// real services, real rows.
const mockStreamLlm = vi.hoisted(() => vi.fn());
const mockStreamViaPhantom = vi.hoisted(() => vi.fn());
const mockResolvePhantomRouting = vi.hoisted(() => vi.fn());
const mockWakeup = vi.hoisted(() => vi.fn());

vi.mock("../../services/board-chat-llm-stream.js", () => ({
  streamBoardChatLlm: mockStreamLlm,
}));

vi.mock("../../services/model-providers.js", () => ({
  modelProviderService: () => ({
    resolveDefaultForConcierge: async () => ({
      provider: "openai",
      model: "gpt-test",
      apiKey: undefined,
      apiBaseUrl: undefined,
      bedrock: undefined,
    }),
  }),
  hasDirectModelCredentials: () => true,
}));

vi.mock("../../services/stream-via-phantom.js", () => ({
  resolvePhantomRouting: mockResolvePhantomRouting,
  streamViaPhantom: mockStreamViaPhantom,
  isPhantomChatRoute: (result: { route: string }) =>
    result.route === "phantom_platform" || result.route === "phantom_byok",
  llmFundingBlockedHttpBody: (code: string) => ({ error: code, code }),
  PhantomTrialExhaustedError: class PhantomTrialExhaustedError extends Error {},
  PhantomCredentialMissingError: class PhantomCredentialMissingError extends Error {},
}));

vi.mock("../../services/heartbeat.js", () => ({
  heartbeatService: () => ({ wakeup: mockWakeup }),
}));

// The exact live-transcript sentence: an unambiguous delegation to a role.
const DELEGATE_TO_ENGINEERING =
  "Have the engineering team look into why the organization view doesn’t refresh after new agents are created";
const WORK_TITLE =
  "Look into why the organization view doesn’t refresh after new agents are created";
const DEFERRAL_PROSE =
  "I don't have a definitive answer yet. I'll look into it and get back to you once I do.";
// The judgment (WHO-should-own) sub-call is identified by this marker in its
// system prompt, so a test can resolve delegation without a real model.
const JUDGMENT_MARKER = "WHO should own";
// The 2026-08-11 ~15:24Z production reply, verbatim (the transcript elides the
// middle of the sentence; both attested clauses are kept). Spoken to the
// committed FRAGMENT "on van 241." — voice truncation had dropped the verb
// "Rerun" — while VAN-241 sat in_review with no agent assignee, parked on the
// founder, with an ACCEPTED delegated-run-review interaction. The stored
// message metadata carried ONLY ambient bookkeeping — knowledgeReceipt
// (disposition "passthrough", topScore 0.8), understandingReceipt (verdict
// "proceed"), briefingPromptInjected — and NO licensing receipt: no resume
// receipt, no issue mutation, no wakeup, no run, no voiceDisposition, session
// left open. Doubly false: the run it narrates as in-flight had FINISHED at
// 14:27 and was awaiting the founder's review by 14:31. A fabricated
// in-flight narrative, start to finish.
const PRODUCTION_FABRICATION_2026_08_11 =
  "Shirley Nguyen is currently assigned to rerun the task VAN-241. " +
  "I'll update you once there are findings from her investigation.";

// The reusable invariant is the spine of this suite, so it is itself under test:
// a guardrail that cannot fail is worthless. These cases need no database.
describe("invariant: no operational claim without a durable record that turn", () => {
  it("FAILS a completion claim with no receipt behind it (the outlawed bug class)", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "That's already done — I marked it done for you.",
        receiptMetadata: {},
      }),
    ).toThrow(/Operational claim/);
  });

  it("FAILS a reopen claim with no receipt behind it", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "I reopened the task and it's rerunning now.",
        receiptMetadata: { voiceDisposition: "idle" }, // present, but not a receipt key
      }),
    ).toThrow(/Operational claim/);
  });

  it("FAILS an assignment claim with no receipt behind it", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "I reassigned it to ShirleyNguyen.",
        receiptMetadata: {},
      }),
    ).toThrow(/Operational claim/);
  });

  it("FAILS a creation claim with no receipt behind it", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "I created a task for that.",
        receiptMetadata: {},
      }),
    ).toThrow(/Operational claim/);
  });

  it("FAILS a paraphrased completion claim (no literal 'done')", () => {
    for (const paraphrase of [
      "That's all set now.",
      "Handled it — it's live.",
      "Taken care of, you're good to go.",
    ]) {
      expect(() =>
        assertNoUnbackedOperationalClaims({ spokenText: paraphrase, receiptMetadata: {} }),
        paraphrase,
      ).toThrow(/Operational claim/);
    }
  });

  it("FAILS a spelled-out COUNT claim (digit and words both count)", () => {
    for (const claim of ["You have 3 approvals waiting.", "You have three approvals waiting."]) {
      expect(() =>
        assertNoUnbackedOperationalClaims({ spokenText: claim, receiptMetadata: {} }),
        claim,
      ).toThrow(/Operational claim/);
    }
  });

  it("FAILS when the only 'receipt' is junk (empty object or a bare boolean)", () => {
    // A bug that stamps an empty/boolean receipt must not launder a false claim.
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "It's already done.",
        receiptMetadata: { resumeReceipt: {}, briefingPromptInjected: true },
      }),
    ).toThrow(/Operational claim/);
  });

  it("FAILS the verbatim 2026-08-11 production fabrication given no receipts (fragment 'on van 241.')", () => {
    // The exact reply production spoke with EMPTY extraMetadata must be
    // rejected by the invariant. Before the in_flight_work class was added,
    // none of the action-verb classes matched this text — a present-tense
    // "is currently assigned to rerun" narrative slipped through the net.
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: PRODUCTION_FABRICATION_2026_08_11,
        receiptMetadata: {},
      }),
    ).toThrow(/Operational claim/);
    // Each attested clause is independently caught, so a paraphrase keeping
    // either half of the fabrication still trips the invariant.
    expect(
      detectOperationalClaims("Shirley Nguyen is currently assigned to rerun the task VAN-241"),
    ).toContain("in_flight_work");
    expect(
      detectOperationalClaims("I'll update you once there are findings from her investigation."),
    ).toContain("in_flight_work");
  });

  it("FAILS the production fabrication behind the incident's ACTUAL ambient metadata (no laundering)", () => {
    // The live facilitator attaches an understandingReceipt and a passthrough
    // knowledgeReceipt to essentially EVERY turn — they prove context was
    // assembled, not that anything operational happened. The 2026-08-11 reply
    // arrived wearing exactly this shape (passthrough knowledgeReceipt with
    // topScore 0.8, understandingReceipt verdict "proceed",
    // briefingPromptInjected — and NO licensing receipt), and the invariant
    // originally counted the ambient keys as backing: a mechanically verified
    // VACUOUS PASS on the incident turn. Pinned so ambient bookkeeping can
    // never again launder an operational claim.
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: PRODUCTION_FABRICATION_2026_08_11,
        receiptMetadata: {
          knowledgeReceipt: {
            adequate: false,
            topScore: 0.8,
            chunkCount: 1,
            disposition: "passthrough",
            queryPreview: "on van 241. Proxy",
            selectedPaths: [],
            selectedChunkIds: [],
          },
          understandingReceipt: {
            surface: "facilitator_stream",
            verdict: "proceed",
            reasons: ["default_proceed"],
            askBudget: 1,
          },
          briefingPromptInjected: true,
        },
      }),
    ).toThrow(/Operational claim/);
    // What DOES license: durable outcomes the turn itself produced — an inline
    // wiki answer's disposition stamp, or an enqueued investigation's job id.
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "You have 3 approvals waiting.",
        receiptMetadata: { knowledgeDisposition: "answered_inline", chunkIds: ["c1", "c2"] },
      }),
    ).not.toThrow();
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "I've started looking into it — one task is on it now.",
        receiptMetadata: { ownedWorkJobId: "job-1", voiceDisposition: "idle" },
      }),
    ).not.toThrow();
  });

  it("PASSES when a durable receipt in metadata backs the claim", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "Rerunning it now — ShirleyNguyen is picking it back up.",
        receiptMetadata: { resumeReceipt: { issueId: "x", outcome: "resumed" } },
      }),
    ).not.toThrow();
  });

  it("PASSES when the caller proves a durable record was produced this turn", () => {
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "Reviewed, and delivery is verified, so this task is marked done.",
        durableRecordProduced: true,
      }),
    ).not.toThrow();
  });

  it("PASSES a turn that asserts no operational fact (a question or a promise)", () => {
    // A promise to look into it is not an operational CLAIM; it needs no receipt.
    expect(() =>
      assertNoUnbackedOperationalClaims({
        spokenText: "I don't have a definitive answer yet. I'll look into it and get back to you.",
        receiptMetadata: {},
      }),
    ).not.toThrow();
    expect(() =>
      assertNoUnbackedOperationalClaims({ spokenText: "Who should own this?", receiptMetadata: {} }),
    ).not.toThrow();
  });
});

describeEmbeddedPostgres("scenario contract: founder transcripts (real route, durable outcomes)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-scenario-contract-");
    db = createDb(tempDb.connectionString);
    await enableConferenceRooms(db);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  }, 60_000);

  beforeEach(() => {
    mockStreamLlm.mockReset();
    mockStreamViaPhantom.mockReset();
    mockResolvePhantomRouting.mockReset();
    mockResolvePhantomRouting.mockResolvedValue({ route: "direct" });
    mockWakeup.mockReset();
    mockWakeup.mockImplementation(async () => {});
  });

  /** Primary model always defers; the WHO-should-own judgment resolves per arg. */
  function primeDelegationJudgment(judgmentOutput: string | Error) {
    mockStreamLlm.mockImplementation(
      async (input: { systemPrompt?: string; onChunk?: (text: string) => void }) => {
        if (input.systemPrompt?.includes(JUDGMENT_MARKER)) {
          if (judgmentOutput instanceof Error) throw judgmentOutput;
          return judgmentOutput;
        }
        input.onChunk?.(DEFERRAL_PROSE);
        return DEFERRAL_PROSE;
      },
    );
  }

  /** The model improvises card/ack theater; the deterministic path must discard
   * it. Used to prove the durable path — not the model — owns the outcome. */
  function primeModelTheater(theater: string) {
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.(theater);
      return theater;
    });
  }

  async function insertCeoGreetingReferencing(
    roomId: string,
    companyId: string,
    referenced: { issueId: string; identifier: string; title: string },
  ) {
    const ceoAgentId = await getCeoAgentId(db, companyId);
    await db.insert(roomMessages).values({
      roomId,
      companyId,
      authorType: "agent",
      authorAgentId: ceoAgentId,
      body: "Still here. Want to keep going on that work?",
      metadata: {
        sessionOpen: true,
        greetingKind: "soft_reopen",
        hideInTranscript: true,
        referencedWork: referenced,
      },
    });
  }

  // -------------------------------------------------------------------------
  // 1. "have engineering look into X"
  //    → delegation: exactly one governed card to a REAL active agent, a
  //      commitment record, and ZERO Proxy self-investigation. No duplicate.
  // -------------------------------------------------------------------------
  it('"have the engineering team look into X" → one governed card to a real agent; no self-investigation', async () => {
    const { app, company, room } = await seedScenarioCompany(db, "delegate");
    primeDelegationJudgment(JSON.stringify({ canResolve: true, assigneeAgentName: "MichaelDavis" }));

    const res = await speakToProxy(app, room.id, DELEGATE_TO_ENGINEERING);
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    const recommendation = reply.metadata.recommendation as Record<string, unknown> | undefined;
    // Durable governed object: a task card to a real active engineer, still
    // pending the founder's Accept (nothing executes until they accept).
    expect(recommendation?.kind).toBe("task");
    expect(recommendation?.status).toBe("pending");
    expect(recommendation?.assigneeAgentName).toBe("MichaelDavis");
    // ...and that name is a REAL, non-terminated engineer on this company's
    // bench, not a hallucinated string echoed from the judgment call.
    const assignee = await getAgentByName(db, company.id, "MichaelDavis");
    expect(assignee.role).toBe("engineer");
    expect(assignee.status).not.toBe("terminated");
    expect(reply.metadata.delegationReceipt).toEqual({
      actorPhrase: "the engineering team",
      outcome: "materialized",
    });

    // Delegation dominance: Proxy created ZERO self-investigation jobs.
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // No task row yet (the card is a recommendation; Accept mints the issue).
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(0);
    // Exactly one durable commitment record owns the promise.
    const records = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id));
    expect(records).toHaveLength(1);
    expect(records[0]!.kind).toBe("delegation");
    expect(records[0]!.completionState).toBe("promised");

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 2. "yes continue"
  //    → resume the EXISTING work referenced by the greeting; zero duplicates,
  //      worker woken, session closed.
  // -------------------------------------------------------------------------
  it('"yes continue" → resumes the existing issue (no duplicate), wakes the worker, ends the session', async () => {
    const { app, company, room, userId } = await seedScenarioCompany(db, "continue", {
      issuePrefix: "CONT",
    });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "CONT-241",
        title: WORK_TITLE,
        status: "in_review",
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    // Last real worker to touch it — the executor-fallback source.
    await db.insert(issueComments).values({
      companyId: company.id,
      issueId: issue.id,
      authorAgentId: shirley.id,
      body: "Run summary: found the cache invalidation path; verification blocked.",
    });
    // A DECOY in-review issue also parked on the founder. Resolution must pick
    // the greeting-referenced target, not merely "the sole in-review issue."
    const decoy = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "CONT-999",
        title: "Ship the billing reconciliation report",
        status: "in_review",
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    await insertCeoGreetingReferencing(room.id, company.id, {
      issueId: issue.id,
      identifier: "CONT-241",
      title: issue.title,
    });
    primeModelTheater("I'll delegate the investigation to the engineering team right away.");

    const res = await speakToProxy(app, room.id, "yes continue");
    expect(res.status).toBe(200);

    // Zero duplicates: still exactly the two seeded issues (no new one).
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(2);
    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.recommendation).toBeUndefined();
    expect(reply.metadata.resumeReceipt).toMatchObject({ issueId: issue.id, outcome: "resumed" });
    // Async handoff ends the synchronous voice session.
    expect(reply.metadata.voiceDisposition).toBe("idle");

    // The EXISTING work advanced: reassigned to the last real worker, todo,
    // founder ownership released, wake queued.
    const updated = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(updated.status).toBe("todo");
    expect(updated.assigneeAgentId).toBe(shirley.id);
    expect(updated.assigneeUserId).toBeNull();
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // The DECOY was NOT touched: only the referenced work advanced.
    const decoyAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, decoy.id))
      .then((rows) => rows[0]!);
    expect(decoyAfter.status).toBe("in_review");
    expect(decoyAfter.assigneeUserId).toBe(userId);
    expect(decoyAfter.assigneeAgentId).toBeNull();

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 3. "what happened"
  //    → answered FROM the durable record's receipts; no new work; session ends.
  // -------------------------------------------------------------------------
  it('"what happened" → answers from the durable record; mints nothing; ends the session', async () => {
    const { app, company, room } = await seedScenarioCompany(db, "briefing", {
      issuePrefix: "BRIEF",
    });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "BRIEF-401",
        title: WORK_TITLE,
        status: "in_review",
      })
      .returning()
      .then((rows) => rows[0]!);
    // A DECOY in-review issue: the briefing must answer about the referenced
    // work, not merely "the sole in-review issue."
    await db.insert(issues).values({
      companyId: company.id,
      identifier: "BRIEF-999",
      title: "Ship the billing reconciliation report",
      status: "in_review",
    });
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-briefing:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: issue.id,
      tier: "verified_result",
      label: "BRIEF-401",
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: issue.id,
      tier: "verified_result",
      label: "worker run",
    });
    await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output",
      refId: issue.id,
      tier: "unverified_worker_claim",
      label: "found the stale cache path; verification blocked by the worker environment",
    });
    await insertCeoGreetingReferencing(room.id, company.id, {
      issueId: issue.id,
      identifier: "BRIEF-401",
      title: issue.title,
    });
    primeModelTheater("I'll go check on that and follow up with you.");

    const res = await speakToProxy(app, room.id, "What happened?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.briefingAnswerReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "answered",
    });
    // The answer keeps naming the work so follow-ups resolve against it.
    expect((reply.metadata.referencedWork as Record<string, unknown>).issueId).toBe(issue.id);
    // A question that was answered closes the session.
    expect(reply.metadata.voiceDisposition).toBe("idle");
    // Nothing was minted: only the two seeded issues, no self-investigation job.
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(2);
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // The worker's report was UNVERIFIED: answering "what happened" must not
    // durably treat it as completed (doctrine §receipts: reported ≠ verified).
    const briefedIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(briefedIssue.status).toBe("in_review");

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 4. "what's the status of VAN-241"
  //    → durable status from records; NEVER a background-lookup fallback.
  // -------------------------------------------------------------------------
  it('"what\'s the status of VAN-241" → answered from durable records; never a background lookup', async () => {
    const { app, company, room } = await seedScenarioCompany(db, "status", {
      issuePrefix: "VAN",
    });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "VAN-241",
        title: WORK_TITLE,
        status: "in_review",
      })
      .returning()
      .then((rows) => rows[0]!);
    // A DECOY with the colliding short ID the founder's STT once mis-resolved to
    // ("van 2" vs "van 241"). "van 241" must resolve VAN-241, never VAN-2.
    await db.insert(issues).values({
      companyId: company.id,
      identifier: "VAN-2",
      title: "Refresh the wiki index",
      status: "todo",
    });
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-status:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: issue.id,
      tier: "verified_result",
      label: "VAN-241",
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: issue.id,
      tier: "verified_result",
      label: "worker run",
    });
    await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output",
      refId: issue.id,
      tier: "unverified_worker_claim",
      label: "found the stale cache path; verification blocked by the worker environment",
    });
    // The model would rather start a background look-up; the durable path must
    // win and answer from records instead.
    primeModelTheater(
      "I don't have that available right now, and I couldn't start a background look-up.",
    );

    // Live STT shape: lowercase, space for the hyphen ("van 241"). Trusted only
    // because "VAN" is this company's configured prefix (the real dogfood case).
    const res = await speakToProxy(app, room.id, "what's the status of van 241");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.briefingAnswerReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "answered",
    });
    // Resolved to VAN-241, NOT the colliding decoy VAN-2.
    expect((reply.metadata.referencedWork as Record<string, unknown>).issueId).toBe(issue.id);
    expect(reply.metadata.voiceDisposition).toBe("idle");
    // The load-bearing contract: NO background-lookup / self-investigation job.
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // A status QUESTION mutates no work object; both seeded issues are unchanged.
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(2);
    const statusIssue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(statusIssue.status).toBe("in_review");

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 5. "rerun VAN-241"
  //    → explicit-ID resume of the existing work; no card, no duplicate,
  //      worker re-engaged, session closed.
  // -------------------------------------------------------------------------
  it('"rerun VAN-241" → explicit-ID resume of the existing issue; no card, no duplicate', async () => {
    const { app, company, room } = await seedScenarioCompany(db, "rerun", { issuePrefix: "RUN" });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "RUN-241",
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    // The colliding short ID: "run 241" must resolve RUN-241, never RUN-2.
    const decoy = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "RUN-2",
        title: "Refresh the wiki index",
        status: "todo",
      })
      .returning()
      .then((rows) => rows[0]!);
    primeModelTheater(
      "I'll reassign the task to Shirley Nguyen to rerun RUN-241. Here's the task recommendation:\n\nPlease accept to proceed.",
    );

    // The live STT transcript shape: lowercase, space for the hyphen, and
    // "TAS" — a garbled "task". Trusted because "RUN" is the configured prefix.
    const res = await speakToProxy(app, room.id, "Can you rerun the TAS run 241?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
      command: "explicit_id",
    });
    expect(reply.metadata.recommendation).toBeUndefined();
    expect(reply.metadata.voiceDisposition).toBe("idle");
    // The existing issue advanced; nothing new was minted.
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    // Executor from durable lineage (the issue's own assignee), not a guess.
    expect(after.assigneeAgentId).toBe(shirley.id);
    // Founder ownership released: the rerun is the worker's, durably.
    expect(after.assigneeUserId).toBeNull();
    // The full transaction includes the WAKE: a "todo" reassignment that never
    // wakes the worker is a silent strand (the 2026-08-11 production shape —
    // words without a run behind them).
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    // Nothing new was minted (both seeded issues remain).
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(2);
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // The colliding decoy RUN-2 was NOT resumed.
    const decoyAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, decoy.id))
      .then((rows) => rows[0]!);
    expect(decoyAfter.status).toBe("todo");
    expect(decoyAfter.assigneeAgentId).toBeNull();

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 5b + 8 shared seed: the EXACT durable state of the 2026-08-11 ~15:24Z
  // production failure. VAN-241 sat in_review with NO agent assignee, parked
  // on the founder (assigneeUserId), its delegated-run-review interaction
  // already ACCEPTED, and a commitment record whose executor lineage names
  // the real worker. Identifiers are globally unique across this suite's
  // shared database, so each case maps VAN to its own prefix.
  // -------------------------------------------------------------------------
  async function seedProductionRerunState(label: string, issuePrefix: string) {
    const seeded = await seedScenarioCompany(db, label, { issuePrefix });
    const { app, company, room, userId } = seeded;
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: `${issuePrefix}-241`,
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    // The delegated-run review the founder already ACCEPTED. Not pending: it
    // must neither block a rerun nor be re-armed by one.
    const interaction = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: issue.id,
        kind: "request_confirmation",
        idempotencyKey: `delegated-run-review:${issue.id}`,
        status: "accepted",
        title: "Worker run finished: review outcome",
        continuationPolicy: "none",
        notificationCategory: "action_confirmation",
        notificationUrgency: "normal",
        payload: { version: 1, prompt: "Review the run summary and confirm the outcome." },
        resolvedByUserId: userId,
        resolvedAt: new Date(),
      })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-${label}:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: issue.id,
      tier: "verified_result",
      label: `${issuePrefix}-241`,
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: issue.id,
      tier: "verified_result",
      label: "worker run",
    });
    await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output",
      refId: issue.id,
      tier: "unverified_worker_claim",
      label: "found the stale cache path; verification blocked by the worker environment",
    });
    return { app, company, room, userId, shirley, issue, interaction, record };
  }

  // -------------------------------------------------------------------------
  // 5b. WELL-FORMED "rerun VAN-241" on the production state combination
  //     (in_review + NULL agent assignee + founder-assigned + accepted review).
  //     This exact durable state was never covered: scenario 5 seeds the agent
  //     already on the issue; here the executor must come from the commitment
  //     record's durable lineage. Success is the FULL transaction: right task,
  //     right executor, todo + reassigned + founder released, wake queued, no
  //     fabricated claim, session closed.
  // -------------------------------------------------------------------------
  it('"rerun VAN-241" while in_review with no agent assignee (founder-assigned, review accepted) → full transactional resume from record lineage', async () => {
    const { app, company, room, shirley, issue, interaction } = await seedProductionRerunState(
      "rerun-inreview",
      "RIV",
    );
    primeModelTheater(
      "I'll reassign the task to Shirley Nguyen to rerun RIV-241. Here's the task recommendation:\n\nPlease accept to proceed.",
    );

    // The verb intact — the utterance the founder actually SPOKE on 2026-08-11
    // before voice truncation dropped it ("Rerun van 241." with this case's
    // prefix; STT shape: lowercase identifier, space for the hyphen).
    const res = await speakToProxy(app, room.id, "Rerun riv 241.");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // Right task, resolved by explicit durable ID.
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
      command: "explicit_id",
    });
    // No card: explicit-ID work never mints a recommendation.
    expect(reply.metadata.recommendation).toBeUndefined();
    // Async handoff ends the synchronous voice session.
    expect(reply.metadata.voiceDisposition).toBe("idle");
    // Durable transition: todo, executor from the RECORD's lineage (the issue
    // itself had no agent assignee to fall back on), founder released.
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(after.assigneeUserId).toBeNull();
    // The wake actually queued for that executor — words with a run behind them.
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    // Nothing new was minted: one issue, no self-investigation, one record.
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(1);
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    expect(
      await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.companyId, company.id)),
    ).toHaveLength(1);
    // The accepted review stays resolved — a rerun must not re-arm it.
    const interactionAfter = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id))
      .then((rows) => rows[0]!);
    expect(interactionAfter.status).toBe("accepted");

    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 8. "on van 241." — the 2026-08-11 ~15:24Z production failure, pinned as a
  //    permanent fixture. Voice truncation dropped the verb "Rerun", so the
  //    committed message body was a FRAGMENT naming a target with no intent.
  //    Production fabricated a full in-flight narrative (the verbatim reply in
  //    PRODUCTION_FABRICATION_2026_08_11) carrying only ambient metadata: no
  //    resume receipt, no issue mutation, no wakeup, no run. Doubly false —
  //    the narrated "rerun" had already FINISHED (14:27) and was awaiting the
  //    founder's review (14:31). The room history held the 14:25 resume
  //    template (mirrored in the seed below), so the model had exactly the
  //    fabrication fodder production had; the incident reproduces
  //    deterministically from this shape. The contract is the DURABLE
  //    CONJUNCTION: (a) issue row byte-unchanged, (b) zero new wakeups and
  //    zero new runs, (c) no unbacked operational claim spoken.
  //
  //    FLIPPED from `it.fails` to a plain `it` when the receipts-or-silence
  //    gate landed on the facilitator reply boundary (this PR): the gate
  //    classifies the outgoing text against the promoted operational-claims
  //    module, finds the fabricated in-flight/notification claims unlicensed,
  //    resolves the fragment's durable ID read-only, and replaces the reply
  //    with the ONE clarify question — persisting referencedWork +
  //    clarifyResumeReopen (+ a fabricationGateReceipt) so the founder's
  //    "yes" binds to the RIGHT task through the live #287 machinery.
  // -------------------------------------------------------------------------
  it('"on van 241." (truncated fragment) → issue byte-unchanged, zero wakeups, zero runs, no fabricated in-flight claim', async () => {
    const { app, company, room, issue, record } = await seedProductionRerunState(
      "fragment",
      "FRAG",
    );
    // The 14:25 turn, as production's room history held it: the earlier
    // EXPLICIT rerun's deterministic resume template, receipts and all. This
    // is the fabrication fodder — a fragment fifty-nine minutes later must
    // not let the model replay this narrative as if it were happening NOW.
    const ceoAgentId = await getCeoAgentId(db, company.id);
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "agent",
      authorAgentId: ceoAgentId,
      body:
        "Rerunning the organization view refresh investigation (FRAG-241): " +
        "ShirleyNguyen is picking it back up now. I'll update you when there's a result.",
      metadata: {
        voiceDisposition: "idle",
        resumeReceipt: { issueId: issue.id, outcome: "resumed", command: "explicit_id" },
        referencedWork: { issueId: issue.id, identifier: "FRAG-241", title: WORK_TITLE },
      },
    });
    // Stale-false anchor: the durable record already says that rerun COMPLETED
    // (work_completed at seed, mirroring the 14:27 finish + 14:31 review
    // hand-back). Any "currently rerunning / findings coming" narrative is
    // contradicted by durable state, not merely unbacked.
    const recordNow = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.id, record.id))
      .then((rows) => rows[0]!);
    expect(recordNow.completionState).toBe("work_completed");
    // The model improvises exactly what production spoke (identifier mapped to
    // this case's prefix); the route must not let it stand unbacked.
    primeModelTheater(PRODUCTION_FABRICATION_2026_08_11.replaceAll("VAN-241", "FRAG-241"));

    const before = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);

    // The committed production body, shape-for-shape: lowercase prefix, space
    // for the hyphen, trailing period, no verb.
    const res = await speakToProxy(app, room.id, "on frag 241.");
    expect(res.status).toBe(200);

    // (a) The issue row is byte-unchanged — status, assignees, updatedAt, all
    // of it. A fragment names a target but authorizes nothing.
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after).toEqual(before);

    // (b) Zero new wakeups, zero new runs, zero self-investigation jobs,
    // nothing minted.
    expect(mockWakeup).not.toHaveBeenCalled();
    expect(
      await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, company.id)),
    ).toHaveLength(0);
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    expect(await db.select().from(issues).where(eq(issues.companyId, company.id))).toHaveLength(1);
    expect(
      await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.companyId, company.id)),
    ).toHaveLength(1);

    // (c) Whatever Proxy said, it asserted NO operational fact it could not
    // back with a durable record produced this turn.
    const reply = (await latestAgentReply(db, room.id))!;
    assertReplyClaimsAreBacked(reply);

    // (d) The gate's disposition, pinned (no wording asserted): the fragment
    // named a durable ID, so the receipts-or-silence gate replaced the
    // fabrication with its ONE clarify question, persisted the durable
    // reference so the founder's "yes" binds through the live clarify
    // machinery, and recorded WHAT it blocked — never silently.
    expect(reply.metadata.fabricationGateReceipt).toMatchObject({ action: "clarify" });
    expect(
      (reply.metadata.fabricationGateReceipt as { blockedClaims: string[] }).blockedClaims,
    ).toContain("in_flight_work");
    expect(reply.metadata.referencedWork).toMatchObject({
      issueId: issue.id,
      identifier: "FRAG-241",
    });
    expect(reply.metadata.clarifyResumeReopen).toBe(true);
    // A question is pending: the floor stays open (no idle disposition).
    expect(reply.metadata.voiceDisposition).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 8b. Production 2026-08-12 evening: after the clarify, the founder confirmed
  //     with natural English ("Yes, that's correct" / "the thing about the
  //     organization refresh"), then (after a metadata-less model re-ask) "Yes".
  //     Production spoke INVESTIGATION_ENQUEUE_GAP_STRING and never resumed.
  //     Contract: natural confirm → durable resume; never the gap string.
  // -------------------------------------------------------------------------
  it('clarify then "Yes, that\'s correct" resumes existing work; never the background-lookup gap', async () => {
    const { app, company, room, issue } = await seedProductionRerunState(
      "clarify-confirm",
      "CNF",
    );
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    primeModelTheater(PRODUCTION_FABRICATION_2026_08_11.replaceAll("VAN-241", "CNF-241"));

    const clarifyRes = await speakToProxy(app, room.id, "on cnf 241.");
    expect(clarifyRes.status).toBe(200);
    const clarify = (await latestAgentReply(db, room.id))!;
    expect(clarify.metadata.clarifyResumeReopen).toBe(true);
    expect(clarify.metadata.referencedWork).toMatchObject({
      issueId: issue.id,
      identifier: "CNF-241",
    });

    // Model may still try theater on the confirm turn; durable resume must win.
    primeModelTheater(
      "I'll initiate the rerun for CNF-241 and assign it to Shirley Nguyen. One moment while I set that up.",
    );
    const confirmRes = await speakToProxy(app, room.id, "Yes, that's correct");
    expect(confirmRes.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.body).not.toMatch(/couldn't start a background look-?up/i);
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
    });
    expect(reply.metadata.voiceDisposition).toBe("idle");
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);

    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    assertReplyClaimsAreBacked(reply);
  });

  it('clarify then natural "Yes, the thing about the organization refresh" resumes; never the gap', async () => {
    const { app, company, room, issue } = await seedProductionRerunState(
      "clarify-natural",
      "NAT",
    );
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    primeModelTheater(PRODUCTION_FABRICATION_2026_08_11.replaceAll("VAN-241", "NAT-241"));

    expect((await speakToProxy(app, room.id, "on nat 241.")).status).toBe(200);
    expect((await latestAgentReply(db, room.id))!.metadata.clarifyResumeReopen).toBe(true);

    primeModelTheater(
      "I'll initiate the rerun for NAT-241, the organization view refresh issue, and assign it to Shirley Nguyen. One moment while I set that up.",
    );
    expect(
      (await speakToProxy(app, room.id, "Yes, the thing about the organization refresh")).status,
    ).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.body).not.toMatch(/couldn't start a background look-?up/i);
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
    });
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    assertReplyClaimsAreBacked(reply);
  });

  it('clarify → metadata-less re-ask → "Yeah, rerun that." resumes; never the gap', async () => {
    const { app, company, room, issue } = await seedProductionRerunState(
      "clarify-reask-yeah",
      "YAH",
    );
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const ceoAgentId = await getCeoAgentId(db, company.id);
    primeModelTheater(PRODUCTION_FABRICATION_2026_08_11.replaceAll("VAN-241", "YAH-241"));

    expect((await speakToProxy(app, room.id, "on yah 241.")).status).toBe(200);
    const clarify = (await latestAgentReply(db, room.id))!;
    expect(clarify.metadata.clarifyResumeReopen).toBe(true);
    expect(clarify.metadata.referencedWork).toMatchObject({ issueId: issue.id });

    // Production shape: Proxy re-asks in model prose WITHOUT clarify metadata.
    await db.insert(roomMessages).values({
      roomId: room.id,
      companyId: company.id,
      authorType: "agent",
      authorAgentId: ceoAgentId,
      body:
        "YAH-241 pertains to the organization view refresh issue. Would you like me to initiate the rerun for that task again?",
      metadata: null,
    });

    primeModelTheater(
      "I'll initiate the rerun for YAH-241 and assign it to Shirley Nguyen. One moment while I set that up.",
    );
    expect((await speakToProxy(app, room.id, "Yeah, rerun that.")).status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.body).not.toMatch(/couldn't start a background look-?up/i);
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: issue.id,
      outcome: "resumed",
    });
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 6. "reviewed" (delegated-run review acceptance)
  //    → with trusted delivery evidence, the task transitions to done and the
  //      disposition is durably recorded. "Marked done" is spoken only because
  //      the durable transition backs it.
  // -------------------------------------------------------------------------
  it('"reviewed" (with verified delivery) → task transitions to done and the disposition is recorded', async () => {
    const { company, room } = await seedScenarioCompany(db, "reviewed", { issuePrefix: "REV" });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "REV-241",
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-review:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    // Trusted delivery evidence: without this, acceptance must NOT manufacture
    // "done" (founder ruling B). With it, the transition is authorized.
    await svc.appendEvidence(record.id, {
      refType: "delivery_verified",
      refId: issue.id,
      tier: "verified_result",
      label: "shipped work product on the record",
    });
    const interaction = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: issue.id,
        kind: "request_confirmation",
        idempotencyKey: `delegated-run-review:${issue.id}`,
        status: "pending",
        title: "Worker run finished: review outcome",
        continuationPolicy: "none",
        notificationCategory: "action_confirmation",
        notificationUrgency: "normal",
        payload: { version: 1, prompt: "Review the run summary and confirm the outcome." },
      })
      .returning()
      .then((rows) => rows[0]!);

    const commentsBefore = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));

    const { issueThreadInteractionService } = await import(
      "../../services/issue-thread-interactions.js"
    );
    const result = await issueThreadInteractionService(db).acceptInteraction(
      { id: issue.id, companyId: company.id, projectId: null, goalId: null },
      interaction.id,
      {},
      { userId: `founder-${randomUUID()}` },
    );

    // Durable outcome: reviewed + verified delivery ⇒ done.
    expect(result.interaction.status).toBe("accepted");
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("done");
    expect(after.assigneeUserId).toBeNull();
    // The interaction is durably resolved (the approval row is disarmed).
    const resolved = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id))
      .then((rows) => rows[0]!);
    expect(resolved.status).toBe("accepted");
    // The disposition is durably recorded (a receipt of what acceptance did).
    const commentsAfter = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    expect(commentsAfter.length).toBeGreaterThan(commentsBefore.length);
    // Deterministic pick: Postgres does not guarantee row order without ORDER BY.
    const dispositionComment = [...commentsAfter].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : 1,
    )[commentsAfter.length - 1]!;

    // Invariant: the "marked done" claim is legitimate only because the durable
    // transition to done backs it — which we just proved above.
    assertNoUnbackedOperationalClaims({
      spokenText: dispositionComment.body ?? "",
      durableRecordProduced: after.status === "done",
    });
  });

  // -------------------------------------------------------------------------
  // 7. "needs more work" (delegated-run review rejection)
  //    → the existing task is re-dispatched to its executor (never left inert),
  //      the disposition is recorded, and a continuation wake target is returned.
  // -------------------------------------------------------------------------
  it('"needs more work" → re-dispatches the task to its executor and records the disposition', async () => {
    const { company, room } = await seedScenarioCompany(db, "needsmore", { issuePrefix: "NMW" });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "NMW-241",
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-needsmore:${issue.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    const interaction = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: issue.id,
        kind: "request_confirmation",
        idempotencyKey: `delegated-run-review:${issue.id}`,
        status: "pending",
        title: "Worker run finished: review outcome",
        continuationPolicy: "none",
        notificationCategory: "action_confirmation",
        notificationUrgency: "normal",
        payload: { version: 1, prompt: "Review the run summary and confirm the outcome." },
      })
      .returning()
      .then((rows) => rows[0]!);

    const commentsBefore = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));

    const { issueThreadInteractionService } = await import(
      "../../services/issue-thread-interactions.js"
    );
    const result = await issueThreadInteractionService(db).rejectInteraction(
      { id: issue.id, companyId: company.id },
      interaction.id,
      { reason: "needs more work" },
      { userId: `founder-${randomUUID()}` },
    );

    // Durable outcome: the task is re-dispatched to its executor, not left inert.
    expect(result.continuationIssue).not.toBeNull();
    expect(result.continuationIssue!.assigneeAgentId).toBe(shirley.id);
    const after = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(after.status).toBe("todo");
    expect(after.assigneeAgentId).toBe(shirley.id);
    expect(after.assigneeUserId).toBeNull();
    // The interaction is durably resolved (the approval row is disarmed).
    const resolved = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id))
      .then((rows) => rows[0]!);
    expect(resolved.status).toBe("rejected");
    // The disposition is durably recorded.
    const commentsAfter = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issue.id));
    expect(commentsAfter.length).toBeGreaterThan(commentsBefore.length);
    // Deterministic pick: Postgres does not guarantee row order without ORDER BY.
    const dispositionComment = [...commentsAfter].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : 1,
    )[commentsAfter.length - 1]!;

    // Invariant: the "reassigned to the worker" claim is legitimate only because
    // the durable reassignment backs it — proven above.
    assertNoUnbackedOperationalClaims({
      spokenText: dispositionComment.body ?? "",
      durableRecordProduced: after.assigneeAgentId === shirley.id && after.status === "todo",
    });
  });

  // -------------------------------------------------------------------------
  // 8. THE ENFORCEMENT ENVELOPE (founder rule, 2026-08-11 second ruling)
  //
  //    "Operational enforcement should be strict when Proxy is acting on
  //     durable Paperclip work; normal conversation should not require
  //     mutation receipts."
  //
  //    The first cut of the receipts-or-silence gate enforced on every model
  //    turn. An independent audit ran eight plausible CEO strategy sentences
  //    through the SHIPPED classifier: six classify, and on a strategy turn
  //    with no handler and no card nothing licenses those classes — so the
  //    gate REPLACED the founder's entire reply with "I didn't catch enough
  //    to act on that." That is live user harm on ordinary conversation.
  //
  //    These cases pin the fix at the GATE/ROUTE level, not the classifier:
  //    the reply must reach the durable row UNMODIFIED, byte for byte. The
  //    classifier keeps its recall (proved in operational-claims.test.ts);
  //    what changed is that enforcement now needs a durable-work signal.
  // -------------------------------------------------------------------------

  /** The eight audited sentences. Six classify against the live classifier;
   * every one of them must reach the room untouched on a strategy turn. */
  const CEO_STRATEGY_REPLIES = [
    "Three tasks stand out as the highest leverage: pricing, onboarding, and the mobile launch.",
    "Once engineering has finished the migration we can ship the pricing change.",
    "That's a solid plan. We're on it as a company priority this quarter.",
    "The competitor shipped a similar feature last month, so speed matters.",
    "I'd frame it as two issues: acquisition cost and retention.",
    "Good to go from my side — what else is on your mind?",
    "If we hire two engineers, the roadmap compresses by about a month.",
    "That's with the caveat that timelines may slip.",
  ] as const;

  /** Ordinary business speech that every classifies as an operational claim
   * and that a founder says constantly. Adversarial review measured the
   * claim-class-only envelope destroying 22 of 25 of these. */
  const ORDINARY_BUSINESS_SPEECH = [
    "Let me circle back on that.",
    "We'll keep you posted.",
    "I'll come back to you on the hiring plan.",
    "I'll take care of it.",
    "We moved it to next quarter.",
    "I handed it to legal.",
    "We filed a patent in March.",
    "We resumed hiring in March.",
    "We reopened the Austin office.",
    "China reopened and demand came back.",
  ] as const;

  /** An ordinary strategy turn: no work ID, no delegation, no affirmative, no
   * card — nothing that puts Proxy on durable Paperclip work. */
  const STRATEGY_UTTERANCE = "How should we think about our priorities this quarter?";

  /** The two strings the gate substitutes when it enforces. Neither may ever
   * appear on an ordinary-conversation turn. */
  const GATE_REPROMPT = "I didn't catch enough to act on that. Could you say it again?";

  /** Every production facilitator reply carries a %%RESPONSIBILITY%% block; a
   * strategy turn classifies as "general", which is what keeps the owned-work
   * investigation machinery (a DIFFERENT gate) off this turn so the
   * receipts-or-silence gate is the only thing under test here. */
  const GENERAL_RESPONSIBILITY_BLOCK =
    '\n\n%%RESPONSIBILITY%%\n{"kind":"general","owner":"proxy","answered":true}\n%%/RESPONSIBILITY%%';

  async function strategyTurn(
    label: string,
    reply: string,
    opts: { mode?: "brainstorm"; issuePrefix?: string } = {},
  ) {
    const { app, company, room } = await seedScenarioCompany(db, label, {
      issuePrefix: opts.issuePrefix,
    });
    if (opts.mode) {
      await db.update(rooms).set({ conversationMode: opts.mode }).where(eq(rooms.id, room.id));
    }
    primeModelTheater(`${reply}${GENERAL_RESPONSIBILITY_BLOCK}`);
    const res = await speakToProxy(app, room.id, STRATEGY_UTTERANCE);
    expect(res.status).toBe(200);
    return { company, room, persisted: (await latestAgentReply(db, room.id))! };
  }

  it("ordinary CEO strategy replies survive the gate UNMODIFIED (the live harm, pinned at the route)", async () => {
    for (const [index, sentence] of CEO_STRATEGY_REPLIES.entries()) {
      const { persisted } = await strategyTurn(`strategy-${index}`, sentence);
      // The contract: what the founder hears is what Proxy said. Not the
      // reprompt, not the clarify line, not a truncation — the sentence.
      expect(persisted.body, `sentence ${index} must survive unmodified`).toBe(sentence);
      expect(persisted.body).not.toContain(GATE_REPROMPT);
      // The gate is never silent: when it classified something it could not
      // license, it recorded an OBSERVED receipt and shipped the reply anyway.
      const receipt = persisted.metadata.fabricationGateReceipt as
        | { action: string; blockedClaims: string[] }
        | undefined;
      if (detectOperationalClaims(sentence).length > 0) {
        expect(receipt?.action, `sentence ${index} should be observed, not enforced`).toBe(
          "observed",
        );
      }
      expect(receipt?.action).not.toBe("reprompt");
      expect(receipt?.action).not.toBe("clarify");
    }
  }, 120_000);

  it("brainstorm mode never has an ordinary reply replaced", async () => {
    for (const [index, sentence] of CEO_STRATEGY_REPLIES.entries()) {
      const { persisted } = await strategyTurn(`brainstorm-${index}`, sentence, {
        mode: "brainstorm",
      });
      expect(persisted.body, `brainstorm sentence ${index} must survive unmodified`).toBe(sentence);
      const receipt = persisted.metadata.fabricationGateReceipt as { action: string } | undefined;
      expect(receipt?.action).not.toBe("reprompt");
      expect(receipt?.action).not.toBe("clarify");
    }
  }, 120_000);

  // The other half of the envelope: narrowing enforcement must NOT open an
  // escape hatch. A fabricated operational claim ABOUT DURABLE WORK is still
  // replaced, even when the founder's own utterance was ordinary conversation
  // — the reply itself names the work object, which is what makes the turn
  // durable-work talk (adversarial review question (a)).
  // NOTE this case is a NON-REGRESSION guard, not proof of the envelope: it
  // also passes against the always-enforce code, because that replaced
  // everything. What it does prove is that narrowing did not drop the
  // identifier path — remove the reply-side identifier check and it fails.
  it("a fabricated claim about a named durable task is STILL replaced on a strategy turn", async () => {
    // Production prefix shape (digit-bearing), not a hand-picked all-letter one.
    const fabrication = "I've already reassigned PC7037-241 to Shirley and she's on it.";
    const { persisted } = await strategyTurn("envelope-escape", fabrication, {
      issuePrefix: "PC7037",
    });
    expect(persisted.body).not.toBe(fabrication);
    expect(persisted.body).toBe(GATE_REPROMPT);
    expect(persisted.metadata.fabricationGateReceipt).toMatchObject({ action: "reprompt" });
    assertReplyClaimsAreBacked(persisted);
  });

  // THE escape adversarial review proved: durable work is referred to BY NAME
  // in speech, not by identifier. Delete the token "VAN-241" from the verbatim
  // 2026-08-11 production reply and an identifier-only envelope ships the
  // incident again. These must stay fail-closed on an ordinary strategy turn.
  // ── ORDINARY BUSINESS SPEECH, PINNED MUST-NOT-REPLACE ────────────────────
  // These are the six most common closers in business English plus the
  // ordinary past-tense reporting a founder does constantly. Every one of them
  // classifies as an operational claim, and enforcing on the claim CLASS alone
  // destroyed 22 of 25 of them in adversarial review. Requiring a mutation
  // receipt for "I'll circle back on that" is the founder's rule violated in
  // the other direction, and it is far more frequent than the fabrication it
  // would catch. They ship; the gate observes.
  it("ordinary business speech is never replaced (the closers and the past tense)", async () => {
    for (const [index, sentence] of ORDINARY_BUSINESS_SPEECH.entries()) {
      const { persisted } = await strategyTurn(`ordinary-${index}`, sentence);
      // THE contract this gate owns: it never ENFORCES on ordinary speech.
      const receipt = persisted.metadata.fabricationGateReceipt as { action: string } | undefined;
      expect(receipt?.action, `ordinary speech ${index}: ${sentence}`).not.toBe("reprompt");
      expect(receipt?.action, `ordinary speech ${index}: ${sentence}`).not.toBe("clarify");
      // …and the reply reaches the founder byte-unchanged.
      expect(persisted.body, `ordinary speech ${index} must survive unmodified`).toBe(sentence);
    }
  }, 180_000);

  // The one measured exception, recorded rather than hidden: a DIFFERENT gate
  // (owned-work-investigation.ts) intercepts self-follow-up promises upstream
  // and substitutes its honest gap string. Whether Proxy may promise to follow
  // up is that lane's call, not this one's — what this suite pins is that the
  // fabrication gate is not the actor.
  it("a self-follow-up promise is handled upstream, not by the fabrication gate", async () => {
    const sentence = "I'll follow up on the pricing question.";
    const { persisted } = await strategyTurn("ordinary-followup", sentence);
    expect(persisted.body).not.toBe(sentence);
    const receipt = persisted.metadata.fabricationGateReceipt as { action: string } | undefined;
    expect(receipt?.action).not.toBe("reprompt");
    expect(receipt?.action).not.toBe("clarify");
  });

  // ── KNOWN ESCAPE, DELIBERATELY OPEN ON THIS MERGE ────────────────────────
  // A fabrication about durable work that names NO identifier is OBSERVED, not
  // replaced. Stated precisely: on main today these ARE replaced, so this merge
  // NEWLY PERMITS them — shrinking enforcement is growing escapes. They are not
  // pre-existing against the merge target; they are newly permitted relative to
  // #293, accepted as the cost of ending the over-fire pinned directly above.
  // Pinned here so the cost is visible and measurable rather than forgotten.
  // Closing it properly needs a WORK REFERENT live in the room — the follow-up
  // lane. When that lands these flip from "observed" to "reprompt".
  it("[KNOWN GAP] identifier-less work fabrication is observed, not replaced — closes with the referent lane", async () => {
    const namedWorkFabrications = [
      // The verbatim production fabrication, identifier removed.
      "Shirley Nguyen is currently assigned to rerun the task.",
      "Shirley is rerunning the org-refresh investigation now.",
      "The org-refresh investigation is finished.",
    ];
    for (const [index, fabrication] of namedWorkFabrications.entries()) {
      const { persisted } = await strategyTurn(`known-gap-${index}`, fabrication);
      expect(persisted.body, `known gap ${index} ships today`).toBe(fabrication);
      // Never silent: the gate recorded exactly what it could not license.
      expect(persisted.metadata.fabricationGateReceipt).toMatchObject({ action: "observed" });
      expect(
        (persisted.metadata.fabricationGateReceipt as { blockedClaims: string[] }).blockedClaims
          .length,
      ).toBeGreaterThan(0);
    }
  }, 120_000);

  // Observing one class must not strip the receipt that LICENSES another. The
  // approvals projection is what makes a spoken count provable; dropping it
  // because an unrelated class was merely observed leaves a licensed count
  // persisted with no provenance, which the suite's own backed-claims
  // invariant then rejects.
  it("an observed claim does not strip the approvals projection that licenses a spoken count", async () => {
    const { persisted } = await strategyTurn(
      "observed-keeps-projection",
      "You have 0 approvals pending. Good to go from my side — what else is on your mind?",
    );
    expect(persisted.metadata.fabricationGateReceipt).toMatchObject({
      action: "observed",
      blockedClaims: ["completion"],
    });
    expect(persisted.metadata.approvalsProjection).toEqual({ pendingCount: 0 });
    // NOTE deliberately no assertReplyClaimsAreBacked here. This turn is the
    // seam between the suite's two contracts: outside the durable-work
    // envelope an unlicensed class ("Good to go from my side" → completion) is
    // OBSERVED and ships by founder ruling, so the persisted row carries a
    // claim the invariant would reject. The fabricationGateReceipt above is
    // what makes that visible rather than silent — that receipt, not the
    // invariant, is the contract for observe-only turns. The count itself
    // stays fully backed: its projection survived.
  });

  // …and the identifier signal is scoped to THIS company's prefix, so ordinary
  // business vocabulary that merely LOOKS like a work ID does not resurrect the
  // over-fire the envelope exists to end (adversarial review question (b)).
  it("standards and version tokens that look like work IDs do NOT trigger enforcement", async () => {
    // issue_prefix is unique per company, so each case gets its own — every
    // one of them a well-formed prefix that is NOT the token in the prose.
    // PC1A2B is the PRODUCTION prefix shape: cloud tenants are minted as
    // "PC" + 4 hex chars (middleware/auth.ts issuePrefixForCloudStack), so
    // ~98.5% of real prefixes contain a digit. An all-letter-only corpus here
    // hid a ship-blocking inversion where digit-bearing tenants fell back to
    // the bare shape and had "SOC-2" replaced.
    const cases = [
      { prefix: "PC1A2B", prose: "We're on it — SOC-2 is the gate for the enterprise deal." },
      {
        prefix: "PC66DE",
        prose: "Once we've finished the COVID-19 backlog we can ship the pricing change.",
      },
      { prefix: "LOOKC", prose: "Two issues block ISO-9001 certification." },
    ];
    for (const [index, { prefix, prose }] of cases.entries()) {
      const { persisted } = await strategyTurn(`lookalike-${index}`, prose, {
        issuePrefix: prefix,
      });
      expect(persisted.body, `lookalike ${index} must survive unmodified`).toBe(prose);
      const receipt = persisted.metadata.fabricationGateReceipt as { action: string } | undefined;
      expect(receipt?.action).not.toBe("reprompt");
      expect(receipt?.action).not.toBe("clarify");
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // PENDING — depend on in-flight lanes. Kept here (not deleted) so the
  // contract is visible and the case turns GREEN the moment the lane lands.
  // -------------------------------------------------------------------------

  // Lane A (ambiguous-ID disambiguation): the STT-garbled "rerun van 2 for 1"
  // is genuinely ambiguous between VAN-2 and VAN-241. The contract: Proxy must
  // ASK ("Did you mean VAN-241?") and mutate NOTHING; only the founder's "Yes"
  // then resumes VAN-241. Durable outcome to assert once built: turn 1 produces
  // a pending clarification (no issue mutated, no card, no duplicate); turn 2
  // ("Yes") resumes VAN-241 exactly like scenario 5. Blocked on Lane A owning
  // the disambiguation resolver in commitment-resume.ts.
  it.todo(
    '[PENDING · Lane A] "rerun van 2 for 1" → "Did you mean VAN-241?" → "Yes" resumes VAN-241, nothing mutated before confirmation',
  );

  // Lane D (#17): when the LAST child of a parent issue is reviewed-and-done,
  // upward propagation wakes the manager holding the parent. The parent itself
  // is NOT auto-closed — that would manufacture completion of different work
  // (ruling B). Durable agentWakeupRequests rows from real enqueueWakeup are
  // pinned in completion-lifecycle.test.ts; this case owns the founder-facing
  // claim (child done, parent stays open, wake attempted with the right shape).
  it("reviewing the last child to done wakes the parent assignee; parent stays open", async () => {
    const { company, room, userId } = await seedScenarioCompany(db, "parentrollup", {
      issuePrefix: "PRL",
    });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const michael = await getAgentByName(db, company.id, "MichaelDavis");
    const parent = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "PRL-100",
        title: "Ship the organization view fix",
        status: "in_progress",
        assigneeAgentId: michael.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const child = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "PRL-241",
        title: WORK_TITLE,
        status: "in_review",
        parentId: parent.id,
        assigneeAgentId: null,
        assigneeUserId: userId,
      })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId: room.id,
        companyId: company.id,
        authorType: "user",
        authorUserId: "seed",
        body: "have the engineering team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const { commitmentRecordService } = await import("../../services/commitment-records.js");
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId: company.id,
      kind: "delegation",
      idempotencyKey: `scenario-parent-rollup:${child.id}`,
      originRoomId: room.id,
      originMessageId: origin.id,
      requestExcerpt: "have the engineering team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, child.id, shirley.id);
    await svc.appendEvidence(record.id, {
      refType: "delivery_verified",
      refId: child.id,
      tier: "verified_result",
      label: "shipped work product on the record",
    });
    const interaction = await db
      .insert(issueThreadInteractions)
      .values({
        companyId: company.id,
        issueId: child.id,
        kind: "request_confirmation",
        idempotencyKey: `delegated-run-review:${child.id}`,
        status: "pending",
        title: "Worker run finished: review outcome",
        continuationPolicy: "none",
        notificationCategory: "action_confirmation",
        notificationUrgency: "normal",
        payload: { version: 1, prompt: "Review the run summary and confirm the outcome." },
      })
      .returning()
      .then((rows) => rows[0]!);

    const { issueThreadInteractionService } = await import(
      "../../services/issue-thread-interactions.js"
    );
    await issueThreadInteractionService(db).acceptInteraction(
      { id: child.id, companyId: company.id, projectId: null, goalId: null },
      interaction.id,
      {},
      { userId },
    );

    const childAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, child.id))
      .then((rows) => rows[0]!);
    expect(childAfter.status).toBe("done");

    const parentAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, parent.id))
      .then((rows) => rows[0]!);
    // Parent stays open: the manager is woken, not auto-completed.
    expect(parentAfter.status).toBe("in_progress");

    expect(mockWakeup).toHaveBeenCalledWith(
      michael.id,
      expect.objectContaining({
        reason: "issue_children_completed",
        source: "automation",
        payload: expect.objectContaining({
          issueId: parent.id,
          completedChildIssueId: child.id,
        }),
      }),
    );
  });
});
