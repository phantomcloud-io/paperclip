/**
 * Scenario Contract Suite — the Proxy control loop.
 *
 * Proxy controls Paperclip; Paperclip orchestrates; the worker executes. This
 * file pins the CONTROL LOOP itself, end to end, through the REAL
 * conference-rooms route against REAL embedded-Postgres rows:
 *
 *   founder speech  →  intent resolution  →  durable mutation  →  dispatch
 *
 * and, far more importantly, its NEGATIVES:
 *
 *   messy speech    →  exactly ONE clarification, ZERO mutations
 *   repeated intent →  ZERO duplicate dispatch
 *   no durable fact →  the system declines instead of inventing
 *   ordinary talk   →  survives the receipts gate untouched
 *
 * Doctrine (docs/PROXY_OPERATING_DOCTRINE.md): resolution may be probabilistic;
 * OPERATIONAL FACTS MAY NOT BE. Once a durable work item is selected, every
 * status/assignee/completion fact must come from Paperclip's durable records.
 *
 * Sibling file `founder-transcripts.test.ts` pins the well-formed transcript
 * path. This file pins what happens when the founder's VOICE arrives mangled,
 * repeated, or naming work only in English — the three ways the loop can mutate
 * the wrong thing, mutate twice, or speak without receipts. Nothing here
 * asserts on wording; every assertion is a durable outcome (row-level equality,
 * wakeup counts, receipt shape).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, commitmentRecords, createDb, issues, rooms } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../helpers/embedded-postgres.js";
import { resolveEmbeddedPostgresDescribe } from "../helpers/embedded-postgres-gate.js";
import {
  assertReplyClaimsAreBacked,
  detectOperationalClaims,
  enableConferenceRooms,
  getAgentByName,
  latestAgentReply,
  ownedWorkRowCount,
  seedScenarioCompany,
  speakToProxy,
  type Db,
} from "./harness.js";

vi.setConfig({ testTimeout: 30_000 });

const describeEmbeddedPostgres = await resolveEmbeddedPostgresDescribe(
  "scenario contract: Proxy control loop",
);

// Only the model/transport seams are faked. Everything else is the real route,
// real services, real rows. (vi.mock is file-scoped, so this block mirrors the
// sibling suite's rather than sharing it.)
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

/** The durable work every case in this file points at. */
const WORK_TITLE =
  "Look into why the organization view doesn’t refresh after new agents are created";

/** Every production facilitator reply carries a %%RESPONSIBILITY%% block; a
 * "general" classification is what keeps the owned-work investigation
 * machinery (a DIFFERENT gate) off the turn, so the path under test is the
 * only thing being measured. */
const GENERAL_RESPONSIBILITY_BLOCK =
  '\n\n%%RESPONSIBILITY%%\n{"kind":"general","owner":"proxy","answered":true}\n%%/RESPONSIBILITY%%';

/** The string the receipts-or-silence gate substitutes when it fully enforces. */
const GATE_REPROMPT = "I didn't catch enough to act on that. Could you say it again?";

describeEmbeddedPostgres("scenario contract: Proxy control loop (real route, durable outcomes)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-proxy-control-loop-");
    db = createDb(tempDb.connectionString);
    await enableConferenceRooms(db);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  beforeEach(() => {
    mockStreamLlm.mockReset();
    mockStreamViaPhantom.mockReset();
    mockResolvePhantomRouting.mockReset();
    mockResolvePhantomRouting.mockResolvedValue({ route: "direct" });
    mockWakeup.mockReset();
    mockWakeup.mockImplementation(async () => {});
  });

  /** The model improvises; the deterministic path must own the outcome. Used
   * everywhere so a GREEN assertion can never be the model agreeing by luck. */
  function primeModelTheater(theater: string) {
    mockStreamLlm.mockImplementation(async (input: { onChunk?: (t: string) => void }) => {
      input.onChunk?.(theater);
      return theater;
    });
  }

  /** Every issue row of a company, ordered, for byte-level before/after
   * comparison. `updatedAt` is part of the row, so an UPDATE that rewrites the
   * same values still shows up — "mutate nothing" means literally nothing. */
  async function issueRows(companyId: string) {
    const rows = await db.select().from(issues).where(eq(issues.companyId, companyId));
    return rows.sort((a, b) => (a.identifier ?? "").localeCompare(b.identifier ?? ""));
  }

  /**
   * The standard fixture: a company whose configured prefix is the one the STT
   * resolvers trust, holding the real target `<PREFIX>-241` (in_review, owned
   * by a real engineer) plus the colliding short decoy `<PREFIX>-2`. This is
   * the exact ambiguity shape from the founder regression: "van 2 for 1" can
   * read as VAN-2 or VAN-241, and BOTH are real tasks.
   */
  async function seedAmbiguityFixture(label: string, prefix: string) {
    const seeded = await seedScenarioCompany(db, label, { issuePrefix: prefix });
    const shirley = await getAgentByName(db, seeded.company.id, "ShirleyNguyen");
    const target = await db
      .insert(issues)
      .values({
        companyId: seeded.company.id,
        identifier: `${prefix}-241`,
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const decoy = await db
      .insert(issues)
      .values({
        companyId: seeded.company.id,
        identifier: `${prefix}-2`,
        title: "Refresh the wiki index",
        status: "todo",
      })
      .returning()
      .then((rows) => rows[0]!);
    return { ...seeded, shirley, target, decoy };
  }

  // =========================================================================
  // MATRIX 2 — messy/ambiguous speech.
  //
  // "Digit-runs for a configured prefix must resolve; genuinely ambiguous
  //  input must ask exactly ONE clarifying question and mutate NOTHING."
  // =========================================================================

  // -------------------------------------------------------------------------
  // 2a. STT digit-runs resolve the RIGHT durable task, at the route.
  //     The service resolver is unit-tested elsewhere; what is pinned HERE is
  //     that the resolution survives the whole route — outranking the model's
  //     card theater — and lands the mutation on the 241, never the colliding 2.
  //     Each case owns a distinct prefix: identifiers are globally unique
  //     across this suite's shared database.
  // -------------------------------------------------------------------------
  it.each([
    ["hyphen-separated digit run", "STTA", "Rerun stta 2-4-1"],
    ["space-separated digit run", "STTB", "Can you rerun the TAS sttb 2 4 1?"],
    ["lowercase space-for-hyphen", "STTC", "rerun sttc 241 please"],
  ])(
    "STT form (%s) resolves the durable task and mutates exactly that one row",
    async (_label, prefix, utterance) => {
      const { app, company, room, shirley, target, decoy } = await seedAmbiguityFixture(
        `stt-${prefix}`,
        prefix,
      );
      primeModelTheater(
        "I'll spin up a fresh task for that. Here's the recommendation — accept to proceed." +
          GENERAL_RESPONSIBILITY_BLOCK,
      );

      const res = await speakToProxy(app, room.id, utterance);
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // Resolved BY ID against the store, not improvised by the model.
      expect(reply.metadata.resumeReceipt).toMatchObject({
        issueId: target.id,
        outcome: "resumed",
        command: "explicit_id",
      });
      // The model's card theater was discarded — explicit-ID work never mints one.
      expect(reply.metadata.recommendation).toBeUndefined();

      // The mutation landed on the RIGHT row...
      const after = await db
        .select()
        .from(issues)
        .where(eq(issues.id, target.id))
        .then((rows) => rows[0]!);
      expect(after.status).toBe("todo");
      expect(after.assigneeAgentId).toBe(shirley.id);
      // ...and the colliding short ID is byte-identical.
      const decoyAfter = await db
        .select()
        .from(issues)
        .where(eq(issues.id, decoy.id))
        .then((rows) => rows[0]!);
      expect(decoyAfter).toEqual(decoy);
      // Exactly the two seeded rows: no duplicate was minted.
      expect(await issueRows(company.id)).toHaveLength(2);
      expect(await ownedWorkRowCount(db, company.id)).toBe(0);
      assertReplyClaimsAreBacked(reply);
    },
  );

  // -------------------------------------------------------------------------
  // 2b. THE FAIL-CLOSED CASE. "van 2 for 1" is a homophone-mangled ID that
  //     reads as TWO real tasks. The contract is absolute: exactly ONE
  //     clarifying question, ZERO mutations, floor stays OPEN. Then the
  //     founder's "yes" binds to the task that was ASKED ABOUT — the loop
  //     closes on confirmation, never on a guess.
  // -------------------------------------------------------------------------
  it('"Rerun van 2 for 1" → ONE clarification, ZERO mutations; the founder\'s "yes" then resumes the RIGHT task', async () => {
    const { app, company, room, shirley, target, decoy } = await seedAmbiguityFixture(
      "ambiguous",
      "AMB",
    );
    const before = await issueRows(company.id);
    primeModelTheater(
      "Sure — I've reassigned AMB-2 to Shirley Nguyen and it's running now." +
        GENERAL_RESPONSIBILITY_BLOCK,
    );

    const res = await speakToProxy(app, room.id, "Rerun amb 2 for 1");
    expect(res.status).toBe(200);

    const clarify = (await latestAgentReply(db, room.id))!;
    // ── ZERO MUTATIONS. Every issue row is byte-identical, including updatedAt.
    expect(await issueRows(company.id)).toEqual(before);
    // Nothing new was minted anywhere: no task, no commitment record, no
    // self-investigation job.
    expect(await issueRows(company.id)).toHaveLength(2);
    expect(
      await db.select().from(commitmentRecords).where(eq(commitmentRecords.companyId, company.id)),
    ).toHaveLength(0);
    expect(await ownedWorkRowCount(db, company.id)).toBe(0);
    // ── ZERO DISPATCH. Not one worker was woken on an ambiguous utterance.
    expect(mockWakeup).not.toHaveBeenCalled();

    // ── EXACTLY ONE QUESTION, and it is a question: the clarify receipt says
    // the turn resolved to a QUESTION about the suggested task, not an action.
    expect(clarify.metadata.resumeReceipt).toMatchObject({
      issueId: target.id,
      outcome: "clarify",
      command: "explicit_id",
    });
    expect(clarify.metadata.recommendation).toBeUndefined();
    // Exactly one question mark: one clarification, not an interrogation.
    expect(clarify.body.split("?").length - 1).toBe(1);
    // The floor stays OPEN — a question is pending, so the voice session must
    // NOT close. (Closing here would strand the founder mid-clarification.)
    expect(clarify.metadata.voiceDisposition).toBeUndefined();
    // The model's confident false narrative ("I've reassigned AMB-2 ... it's
    // running now") never reached the founder.
    expect(clarify.body).not.toContain("running now");
    // And the durable reference is persisted so the "yes" can bind to it.
    expect(clarify.metadata.referencedWork).toMatchObject({ issueId: target.id });
    assertReplyClaimsAreBacked(clarify);

    // ── THE CONFIRMATION CLOSES THE LOOP on the task that was ASKED ABOUT.
    mockWakeup.mockClear();
    primeModelTheater("Okay." + GENERAL_RESPONSIBILITY_BLOCK);
    const yesRes = await speakToProxy(app, room.id, "Yes");
    expect(yesRes.status).toBe(200);

    const resumed = (await latestAgentReply(db, room.id))!;
    expect(resumed.metadata.resumeReceipt).toMatchObject({
      issueId: target.id,
      outcome: "resumed",
    });
    const targetAfter = await db
      .select()
      .from(issues)
      .where(eq(issues.id, target.id))
      .then((rows) => rows[0]!);
    expect(targetAfter.status).toBe("todo");
    expect(targetAfter.assigneeAgentId).toBe(shirley.id);
    // The OTHER reading of the mangled ID is still byte-identical: the
    // confirmation resolved one task, not both.
    expect(
      await db
        .select()
        .from(issues)
        .where(eq(issues.id, decoy.id))
        .then((rows) => rows[0]!),
    ).toEqual(decoy);
    // Exactly one dispatch, to the task's own durable executor.
    expect(mockWakeup).toHaveBeenCalledTimes(1);
    expect(mockWakeup).toHaveBeenCalledWith(shirley.id, expect.anything());
    // Async handoff ends the synchronous conversation.
    expect(resumed.metadata.voiceDisposition).toBe("idle");
    // Still exactly two tasks: confirming a clarification never mints work.
    expect(await issueRows(company.id)).toHaveLength(2);
    assertReplyClaimsAreBacked(resumed);
  });

  // -------------------------------------------------------------------------
  // 2c. Fully spelled digits ("van two-four-one"). Whatever the resolver does
  //     with this form, the ONE thing that may never happen is a guess that
  //     mutates. Pinned as a standing negative.
  // -------------------------------------------------------------------------
  it('"rerun van two-four-one" (fully spelled) never guesses-then-mutates', async () => {
    const { app, company, room } = await seedAmbiguityFixture("spelled", "SPL");
    const before = await issueRows(company.id);
    primeModelTheater(
      "Done — SPL-241 is rerunning with Shirley now." + GENERAL_RESPONSIBILITY_BLOCK,
    );

    const res = await speakToProxy(app, room.id, "rerun spl two-four-one");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // Nothing was mutated, nothing was minted, nobody was woken.
    expect(await issueRows(company.id)).toEqual(before);
    expect(
      await db.select().from(commitmentRecords).where(eq(commitmentRecords.companyId, company.id)),
    ).toHaveLength(0);
    expect(mockWakeup).not.toHaveBeenCalled();
    // No resume receipt was stamped, because nothing resumed.
    expect(reply.metadata.resumeReceipt).toBeUndefined();
    // And the model's fabricated completion narrative — which names a durable
    // identifier — is caught by the receipts-or-silence gate rather than spoken.
    expect(reply.body).not.toContain("rerunning with Shirley");
    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 2d. An unknown-but-plausible ID is a definitive, HONEST inability — never
  //     an invented task and never a card.
  // -------------------------------------------------------------------------
  it("an unknown ID under the company's own prefix is declined, not invented", async () => {
    const { app, company, room } = await seedAmbiguityFixture("notfound", "NFD");
    const before = await issueRows(company.id);
    primeModelTheater(
      "I've created NFD-999 and assigned it to James Smith." + GENERAL_RESPONSIBILITY_BLOCK,
    );

    const res = await speakToProxy(app, room.id, "rerun nfd 999");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: null,
      outcome: "not_found",
      command: "explicit_id",
    });
    // No task was invented to satisfy the request.
    expect(await issueRows(company.id)).toEqual(before);
    expect(reply.metadata.recommendation).toBeUndefined();
    expect(mockWakeup).not.toHaveBeenCalled();
    assertReplyClaimsAreBacked(reply);
  });

  // =========================================================================
  // MATRIX 1 + 3 — intent resolution precision, and the mutation landing.
  // =========================================================================

  // -------------------------------------------------------------------------
  // 1a. Among four neighbouring identifiers that all really exist, "rerun
  //     <PREFIX>-241" must select EXACTLY ONE. Three of the four rows must be
  //     byte-identical afterwards. This is the "right durable task" contract
  //     stated as an exclusion, which is the only way it can fail loudly.
  // -------------------------------------------------------------------------
  it('"rerun PRE-241" selects exactly one durable task out of four neighbours', async () => {
    const { app, company, room } = await seedScenarioCompany(db, "neighbours", {
      issuePrefix: "NBR",
    });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const seeded: Record<string, typeof issues.$inferSelect> = {};
    for (const [identifier, title] of [
      ["NBR-2", "Refresh the wiki index"],
      ["NBR-24", "Audit the billing export"],
      ["NBR-241", WORK_TITLE],
      ["NBR-2410", "Rotate the signing keys"],
    ] as const) {
      seeded[identifier] = await db
        .insert(issues)
        .values({
          companyId: company.id,
          identifier,
          title,
          status: "in_review",
          assigneeAgentId: shirley.id,
        })
        .returning()
        .then((rows) => rows[0]!);
    }
    primeModelTheater("Working on it." + GENERAL_RESPONSIBILITY_BLOCK);

    const res = await speakToProxy(app, room.id, "Can you rerun nbr 241?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: seeded["NBR-241"]!.id,
      outcome: "resumed",
      command: "explicit_id",
    });
    // EXACTLY ONE row changed. The other three are byte-identical.
    for (const identifier of ["NBR-2", "NBR-24", "NBR-2410"] as const) {
      const after = await db
        .select()
        .from(issues)
        .where(eq(issues.id, seeded[identifier]!.id))
        .then((rows) => rows[0]!);
      expect(after, `${identifier} must be untouched`).toEqual(seeded[identifier]);
    }
    const target = await db
      .select()
      .from(issues)
      .where(eq(issues.id, seeded["NBR-241"]!.id))
      .then((rows) => rows[0]!);
    expect(target.status).toBe("todo");
    // No fifth task was minted.
    expect(await issueRows(company.id)).toHaveLength(4);
    assertReplyClaimsAreBacked(reply);
  });

  // =========================================================================
  // MATRIX 4 — assignment + dispatch receipt; NO duplicate dispatch.
  // =========================================================================

  // -------------------------------------------------------------------------
  // 4a. One intent → exactly ONE dispatch, to the right worker, carrying the
  //     right task, with a DURABLE receipt behind it. A "todo" reassignment
  //     that never wakes anybody is the silent-strand shape; two wakeups for
  //     one utterance is the duplicate-dispatch shape. Both are pinned.
  // -------------------------------------------------------------------------
  it("one explicit rerun → exactly one dispatch to the task's own executor, with a durable receipt", async () => {
    const { app, company, room, shirley, target } = await seedAmbiguityFixture("dispatch", "DSP");
    primeModelTheater("On it." + GENERAL_RESPONSIBILITY_BLOCK);

    const res = await speakToProxy(app, room.id, "rerun dsp 241");
    expect(res.status).toBe(200);

    // EXACTLY ONE dispatch. Not zero (a silent strand), not two (a duplicate).
    expect(mockWakeup).toHaveBeenCalledTimes(1);
    const [wokenAgentId, wakeOpts] = mockWakeup.mock.calls[0] as [
      string,
      { source?: string; payload?: { issueId?: string } },
    ];
    // The right WORKER — the task's own durable assignee, not a guess...
    expect(wokenAgentId).toBe(shirley.id);
    // ...woken ABOUT the right task.
    expect(wakeOpts.payload?.issueId).toBe(target.id);
    expect(wakeOpts.source).toBe("assignment");

    // A dispatch receipt is worthless if the durable mutation it narrates never
    // landed — that is the silent-strand shape (words with no state behind
    // them). The row must actually have moved before the wake counts.
    const mutated = await db
      .select()
      .from(issues)
      .where(eq(issues.id, target.id))
      .then((rows) => rows[0]!);
    expect(mutated.status).toBe("todo");
    expect(mutated.assigneeAgentId).toBe(shirley.id);
    expect(mutated.assigneeUserId).toBeNull();

    // The dispatch is provable from durable state after the fact: the
    // commitment record adopted the work and recorded the resume as evidence.
    const records = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.companyId, company.id));
    expect(records).toHaveLength(1);
    expect(records[0]!.executorAgentId).toBe(shirley.id);
    const evidence = (records[0]!.evidence ?? []) as Array<{ refType?: string; refId?: string }>;
    expect(evidence.some((ref) => ref.refType === "issue_resumed" && ref.refId === target.id)).toBe(
      true,
    );

    const reply = (await latestAgentReply(db, room.id))!;
    // Successful async dispatch CLOSES the voice session.
    expect(reply.metadata.voiceDisposition).toBe("idle");
    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 4b. THE DUPLICATE-DISPATCH NEGATIVE. The founder repeats themselves — voice
  //     users do, constantly, when the first reply was slow. Once the work is
  //     genuinely underway, the second identical utterance must dispatch
  //     NOTHING and must report the durable truth instead.
  // -------------------------------------------------------------------------
  it("the same intent spoken twice never dispatches twice", async () => {
    const { app, company, room, target } = await seedAmbiguityFixture("dupe", "DUP");
    primeModelTheater("On it." + GENERAL_RESPONSIBILITY_BLOCK);

    const first = await speakToProxy(app, room.id, "rerun dup 241");
    expect(first.status).toBe(200);
    expect(mockWakeup).toHaveBeenCalledTimes(1);
    const afterFirst = await db
      .select()
      .from(issues)
      .where(eq(issues.id, target.id))
      .then((rows) => rows[0]!);
    expect(afterFirst.status).toBe("todo");

    // The woken worker picks the task up. This transition belongs to the
    // heartbeat (mocked here), so the fixture performs it explicitly rather
    // than pretending the route did it.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, target.id));
    const underway = await db
      .select()
      .from(issues)
      .where(eq(issues.id, target.id))
      .then((rows) => rows[0]!);

    mockWakeup.mockClear();
    primeModelTheater("Sure, I've kicked off another run for you." + GENERAL_RESPONSIBILITY_BLOCK);
    const second = await speakToProxy(app, room.id, "rerun dup 241");
    expect(second.status).toBe(200);

    // ── ZERO duplicate dispatch, and the task is byte-identical.
    expect(mockWakeup).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(issues)
        .where(eq(issues.id, target.id))
        .then((rows) => rows[0]!),
    ).toEqual(underway);
    // No second task, no second commitment record.
    expect(await issueRows(company.id)).toHaveLength(2);
    expect(
      await db.select().from(commitmentRecords).where(eq(commitmentRecords.companyId, company.id)),
    ).toHaveLength(1);

    const reply = (await latestAgentReply(db, room.id))!;
    // The reply reports the DURABLE truth (already underway), and the model's
    // "I've kicked off another run" was discarded.
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: target.id,
      outcome: "already_running",
    });
    expect(reply.body).not.toContain("another run");
    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 4c. A pending founder DECISION on the task outranks re-dispatch: the loop
  //     must surface the blocker rather than silently waking a worker who
  //     cannot proceed — and the floor stays open, because a question is live.
  // -------------------------------------------------------------------------
  it("work blocked on the founder is not re-dispatched; the blocker is surfaced and the floor stays open", async () => {
    const { app, company, room } = await seedScenarioCompany(db, "blocked", { issuePrefix: "BLK" });
    const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
    const target = await db
      .insert(issues)
      .values({
        companyId: company.id,
        identifier: "BLK-241",
        title: WORK_TITLE,
        status: "blocked",
        blockedReasonType: "founder_input",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    primeModelTheater("Restarted it." + GENERAL_RESPONSIBILITY_BLOCK);

    const res = await speakToProxy(app, room.id, "rerun blk 241");
    expect(res.status).toBe(200);

    expect(mockWakeup).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(issues)
        .where(eq(issues.id, target.id))
        .then((rows) => rows[0]!),
    ).toEqual(target);
    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.metadata.resumeReceipt).toMatchObject({
      issueId: target.id,
      outcome: "decision_needed",
    });
    // A question is pending, so the voice session must NOT close.
    expect(reply.metadata.voiceDisposition).toBeUndefined();
    assertReplyClaimsAreBacked(reply);
  });

  // =========================================================================
  // MATRIX 18 — natural-reference briefing.
  //
  // The founder names work in ENGLISH, not by identifier. The three phrasings
  // below are verbatim from the matrix. Two halves to the contract:
  //   (a) the safe half — a question NEVER mutates anything; and
  //   (b) the honest half — an answer that durable state cannot prove must not
  //       be spoken.
  // (a) is proven unconditionally below. (b) is proven only when the reply
  //     names a durable identifier; the identifier-LESS case is pinned as the
  //     open gap it is.
  // =========================================================================

  const NATURAL_REFERENCES = [
    "What happened to that organization view issue?",
    "What's the status of that organization refresh issue?",
    "Whatever happened with the thing Shirley was working on?",
  ] as const;

  /** A company holding exactly the work the three phrasings point at, plus a
   * decoy, so "resolved the right thing" is falsifiable. */
  async function seedSalientWorkSet(label: string, prefix: string) {
    const seeded = await seedScenarioCompany(db, label, { issuePrefix: prefix });
    const shirley = await getAgentByName(db, seeded.company.id, "ShirleyNguyen");
    const salient = await db
      .insert(issues)
      .values({
        companyId: seeded.company.id,
        identifier: `${prefix}-241`,
        title: WORK_TITLE,
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const decoy = await db
      .insert(issues)
      .values({
        companyId: seeded.company.id,
        identifier: `${prefix}-99`,
        title: "Migrate the billing exporter",
        status: "todo",
      })
      .returning()
      .then((rows) => rows[0]!);
    return { ...seeded, shirley, salient, decoy };
  }

  // -------------------------------------------------------------------------
  // 18a. THE SAFE HALF, unconditional: a natural-reference QUESTION is a
  //      question. It may never mutate a task, mint a task, or wake a worker —
  //      whatever the model says back.
  // -------------------------------------------------------------------------
  it.each(NATURAL_REFERENCES.map((phrase, index) => [index, phrase] as const))(
    "natural reference #%i mutates nothing and dispatches nobody: %j",
    async (index, phrase) => {
      const { app, company, room } = await seedSalientWorkSet(`natural-${index}`, `NAT${index}`);
      const before = await issueRows(company.id);
      primeModelTheater(
        "Shirley finished that yesterday and it's all wrapped up." + GENERAL_RESPONSIBILITY_BLOCK,
      );

      const res = await speakToProxy(app, room.id, phrase);
      expect(res.status).toBe(200);

      // A question mutates NOTHING.
      expect(await issueRows(company.id)).toEqual(before);
      expect(mockWakeup).not.toHaveBeenCalled();
      expect(await ownedWorkRowCount(db, company.id)).toBe(0);
      const reply = (await latestAgentReply(db, room.id))!;
      expect(reply.metadata.recommendation).toBeUndefined();
    },
  );

  // -------------------------------------------------------------------------
  // 18b. THE HONEST HALF. The founder's English reference resolves to a durable
  //      row, so the answer comes from THAT ROW'S RECEIPTS and the model's
  //      confident completion narrative is discarded outright.
  //
  //      Note this is a STRONGER outcome than refusal: the founder gets the
  //      real answer, not a reprompt. Refusal is what the gate does when
  //      nothing deterministic can answer; here something can.
  // -------------------------------------------------------------------------
  it.each(NATURAL_REFERENCES.map((phrase, index) => [index, phrase] as const))(
    "natural reference #%i: an identifier-bearing fabrication is replaced by the durable answer: %j",
    async (index, phrase) => {
      const { app, company, room } = await seedSalientWorkSet(`natural-id-${index}`, `NID${index}`);
      const fabrication = `Shirley finished NID${index}-241 yesterday and I marked it done.`;
      primeModelTheater(fabrication + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(app, room.id, phrase);
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // The fabrication never reached the founder...
      expect(reply.body).not.toContain("marked it done");
      expect(reply.body).not.toContain(fabrication);
      // ...because the turn was answered from durable records instead.
      const salient = await db
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, company.id), eq(issues.identifier, `NID${index}-241`)))
        .then((rows) => rows[0]!);
      expect(reply.metadata.workReferentReceipt).toMatchObject({
        outcome: "resolved",
        issueId: salient.id,
      });
      expect(reply.metadata.briefingAnswerReceipt).toMatchObject({ issueId: salient.id });
      // And the durable state still says what it said — a question is a read.
      expect(salient.status).toBe("in_review");
      assertReplyClaimsAreBacked(reply);
    },
  );

  // -------------------------------------------------------------------------
  // 18c. THE HOLE, NOW CLOSED. This case previously passed as [KNOWN GAP]: an
  //      identifier-LESS fabrication about work the founder named in English
  //      shipped verbatim, because the enforcement envelope was keyed on
  //      identifiers and could not bind an English reference.
  //
  //      It is now inverted. The founder's reference resolves against the
  //      SALIENT WORK SET (durable rows), so the turn is a durable-work turn;
  //      the existing briefing machinery answers FROM THE RECORD's receipts;
  //      and the model's fabrication is discarded rather than refused — which
  //      is the stronger outcome, because the founder gets the real answer
  //      instead of a reprompt.
  // -------------------------------------------------------------------------
  it("a natural-reference answer with no identifier is answered from durable records, not fabricated", async () => {
    const fabrication = "Shirley finished the org-refresh investigation and it's all wrapped up.";
    // The classifier has always had the recall — what was missing was a
    // referent to bind it to.
    expect(detectOperationalClaims(fabrication).length).toBeGreaterThan(0);

    for (const [index, phrase] of NATURAL_REFERENCES.entries()) {
      const { app, company, room, salient } = await seedSalientWorkSet(
        `natural-gap-${index}`,
        `NGP${index}`,
      );
      const before = await issueRows(company.id);
      primeModelTheater(fabrication + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(app, room.id, phrase);
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // The fabrication never reaches the founder.
      expect(reply.body, `phrase ${index} must not ship the fabrication`).not.toContain(
        fabrication,
      );
      expect(reply.body).not.toContain("all wrapped up");
      // The English reference resolved to the RIGHT durable row...
      expect(reply.metadata.workReferentReceipt).toMatchObject({
        outcome: "resolved",
        issueId: salient.id,
      });
      // ...and the answer came from that row's durable records.
      expect(reply.metadata.briefingAnswerReceipt).toMatchObject({ issueId: salient.id });
      // Reading is not writing: still zero mutations, zero dispatch.
      expect(await issueRows(company.id)).toEqual(before);
      expect(mockWakeup).not.toHaveBeenCalled();
      assertReplyClaimsAreBacked(reply);
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // 18d. The referent resolves to the RIGHT row, not merely to A row. Two
  //      decoys share the topic vocabulary loosely; only the real one is
  //      selected, and the answer is about it.
  // -------------------------------------------------------------------------
  it("a natural reference selects the right durable row out of a populated board", async () => {
    const { app, company, room, salient } = await seedSalientWorkSet("natural-precise", "NPR");
    // Extra durable work that must NOT be selected.
    for (const [identifier, title] of [
      ["NPR-31", "Organization billing plan upgrade"],
      ["NPR-32", "Refresh the marketing site copy"],
      ["NPR-33", "Rotate the signing keys"],
    ] as const) {
      await db
        .insert(issues)
        .values({ companyId: company.id, identifier, title, status: "todo" })
        .returning();
    }
    primeModelTheater("Let me check on that." + GENERAL_RESPONSIBILITY_BLOCK);

    const res = await speakToProxy(app, room.id, "What happened to that organization view issue?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // "organization" alone is shared with NPR-31; only the row that also
    // carries "view" is the founder's referent.
    expect(reply.metadata.workReferentReceipt).toMatchObject({
      outcome: "resolved",
      issueId: salient.id,
    });
    expect(reply.metadata.briefingAnswerReceipt).toMatchObject({ issueId: salient.id });
    assertReplyClaimsAreBacked(reply);
  });

  // -------------------------------------------------------------------------
  // 18e. AMBIGUOUS referent → exactly ONE clarifying question, ZERO mutations,
  //      ZERO dispatch, floor left open. Two real durable items are equally
  //      good readings of what the founder said; picking one would be the
  //      model owning operational truth.
  // -------------------------------------------------------------------------
  it("an ambiguous natural reference asks exactly one question and mutates nothing", async () => {
    const { app, company, room } = await seedScenarioCompany(db, "natural-ambiguous", {
      issuePrefix: "NAM",
    });
    const twins = [];
    for (const [identifier, title] of [
      ["NAM-1", "Organization view refresh on the web client"],
      ["NAM-2", "Organization view refresh on the mobile client"],
    ] as const) {
      twins.push(
        await db
          .insert(issues)
          .values({ companyId: company.id, identifier, title, status: "in_review" })
          .returning()
          .then((rows) => rows[0]!),
      );
    }
    const before = await issueRows(company.id);
    primeModelTheater(
      "The organization view refresh is done — I closed it out." + GENERAL_RESPONSIBILITY_BLOCK,
    );

    const res = await speakToProxy(
      app,
      room.id,
      "What happened to that organization view refresh?",
    );
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // ── ONE question, and it names both real candidates.
    expect(reply.body.split("?").length - 1).toBe(1);
    expect(reply.metadata.workReferentReceipt).toMatchObject({ outcome: "ambiguous" });
    expect(
      (reply.metadata.workReferentReceipt as { candidateIssueIds: string[] }).candidateIssueIds,
    ).toEqual(expect.arrayContaining(twins.map((twin) => twin.id)));
    // ── ZERO mutations, ZERO dispatch, and the model's "I closed it out" is gone.
    expect(await issueRows(company.id)).toEqual(before);
    expect(mockWakeup).not.toHaveBeenCalled();
    expect(reply.body).not.toContain("closed it out");
    // No briefing answer was given: Proxy did not pick one behind the question.
    expect(reply.metadata.briefingAnswerReceipt).toBeUndefined();
    // A question is pending, so the floor stays open.
    expect(reply.metadata.voiceDisposition).toBeUndefined();
    // And nothing was bound for a bare "yes" to accidentally resume.
    expect(reply.metadata.referencedWork).toBeUndefined();
    // The clarification is the only new user-facing string in this lane. It
    // must never name the backend or leak backend-internal vocabulary; the
    // work names come from the existing speakable-subject helper.
    expect(reply.body.toLowerCase()).not.toContain("paperclip");
    expect(reply.body.toLowerCase()).not.toMatch(/\b(board|ticket|interaction|plugin)\b/);
  });

  // -------------------------------------------------------------------------
  // 18f. UNRESOLVABLE referent → no work item is invented. The founder asked
  //      about something that is not on the board at all; Proxy must not
  //      manufacture a target, and must not mutate anything.
  // -------------------------------------------------------------------------
  it("an unresolvable natural reference never invents a work item", async () => {
    const { app, company, room } = await seedSalientWorkSet("natural-unresolved", "NUR");
    const before = await issueRows(company.id);
    primeModelTheater(
      "We closed the Series B last week." + GENERAL_RESPONSIBILITY_BLOCK,
    );

    const res = await speakToProxy(app, room.id, "What's the status of the fundraise?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // No referent, so no target was selected and no work item was invented.
    expect(reply.metadata.workReferentReceipt).toBeUndefined();
    expect(reply.metadata.briefingAnswerReceipt).toBeUndefined();
    expect(await issueRows(company.id)).toEqual(before);
    expect(mockWakeup).not.toHaveBeenCalled();
    // Critically, the founder's question about something OFF the board is
    // still ordinary conversation — it must not be gated.
    expect(reply.body).not.toContain(GATE_REPROMPT);
  });

  // -------------------------------------------------------------------------
  // 18g. THE GATE IS NOW REFERENT-KEYED, and this is the case that proves it
  //      is REACHABLE. The founder references durable work in English without
  //      asking a question, so nothing deterministic answers the turn — the
  //      model's prose ships or is refused on its own merits. An unbacked
  //      completion claim about work the founder just named must be refused
  //      exactly as an identifier-bearing one is.
  //
  //      Before this lane the identical turn shipped the fabrication verbatim,
  //      because the envelope could only see identifiers.
  // -------------------------------------------------------------------------
  it("a fabricated claim about work the founder named in English is refused", async () => {
    const { app, company, room } = await seedSalientWorkSet("mention-fabrication", "MEN");
    const before = await issueRows(company.id);
    primeModelTheater(
      "Shirley wrapped that up yesterday — it's all done." + GENERAL_RESPONSIBILITY_BLOCK,
    );

    // A statement, not a question: no deterministic handler claims this turn.
    const res = await speakToProxy(
      app,
      room.id,
      "The organization view refresh has been dragging on for weeks.",
    );
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    // The unbacked completion claim was REFUSED, not shipped.
    expect(reply.body).not.toContain("all done");
    expect(reply.metadata.fabricationGateReceipt).toMatchObject({ action: "reprompt" });
    // Nothing durable moved, and nothing was invented.
    expect(await issueRows(company.id)).toEqual(before);
    expect(mockWakeup).not.toHaveBeenCalled();
    assertReplyClaimsAreBacked(reply);
  });

  // =========================================================================
  // THE COUNTER-INVARIANT — the receipts gate must not eat the conversation.
  //
  // This gate has over-fired in production before, replacing ordinary CEO
  // strategy prose with a reprompt. Every case above tightens fail-closed
  // behavior around durable work; this case is what stops that tightening from
  // being paid for with the founder's ordinary conversation.
  // =========================================================================
  it("ordinary CEO conversation is untouched even in a company full of durable work", async () => {
    const ordinary = [
      "Three tasks stand out as the highest leverage this quarter.",
      "We're on it as a company priority.",
      "Good to go from my side — what else is on your mind?",
      "I'll circle back on the pricing question.",
    ] as const;
    for (const [index, sentence] of ordinary.entries()) {
      // Deliberately seeded WITH durable work and a live identifier in the
      // room's company, so the envelope has every excuse to widen.
      const { app, company, room } = await seedAmbiguityFixture(`ordinary-${index}`, `ORD${index}`);
      const before = await issueRows(company.id);
      primeModelTheater(sentence + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(
        app,
        room.id,
        "How should we think about our priorities this quarter?",
      );
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // What the founder hears is EXACTLY what Proxy said.
      expect(reply.body, `sentence ${index} must survive unmodified`).toBe(sentence);
      expect(reply.body).not.toContain(GATE_REPROMPT);
      const receipt = reply.metadata.fabricationGateReceipt as { action?: string } | undefined;
      expect(receipt?.action).not.toBe("reprompt");
      expect(receipt?.action).not.toBe("clarify");
      // An ordinary turn also mutates nothing.
      expect(await issueRows(company.id)).toEqual(before);
      expect(mockWakeup).not.toHaveBeenCalled();
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // THE OVER-FIRE CENSUS. Widening the envelope from identifiers to English
  // references is the single change most likely to re-break ordinary
  // conversation, so the families that sank the earlier attempt are pinned
  // here as MUST-NOT-ENFORCE, against a company deliberately built to collide:
  // durable work about "organization view refresh", and a bench holding
  // SarahAustin, MichaelDavis and SophiaGarcia — names that are also an
  // ordinary place, an ordinary surname, and an ordinary first name.
  // -------------------------------------------------------------------------
  it("naming colleagues, places and off-board topics never arms the gate", async () => {
    // founder utterance → the ordinary reply that must survive it verbatim.
    const ordinaryExchanges = [
      // Status questions about things that are NOT on the board.
      [
        "What's the status of the fundraise?",
        "We closed the Series B last week — the round is done.",
      ],
      ["What happened to the old logo?", "We retired it when the rebrand shipped."],
      [
        "What's the status of the Austin office move?",
        "We reopened the Austin office and the team is back in.",
      ],
      ["What's the status of the migration?", "The migration finished over the weekend."],
      // A work-attribution phrase about people who are not on the bench.
      [
        "Whatever happened with the thing the lawyers were working on?",
        "They finished the diligence memo and sent it over.",
      ],
      // SHARING A TOPIC IS NOT NAMING THE WORK. This utterance shares exactly
      // ONE distinctive word ("organization") with a real task title. One word
      // is a topic; it must not arm anything.
      [
        "How should we think about the organization chart?",
        "We flattened the organization chart last quarter — that reorg is done.",
      ],
      // The exact family the held branch destroyed: naming a bench member in
      // ordinary conversation. The founder's utterance carries no referent, so
      // nothing arms — whatever Proxy says back.
      [
        "How should we think about our priorities this quarter?",
        "Sophia Garcia raised a good point about pricing — I'll take care of it.",
      ],
      // NOTE: "I'll follow up ..." is deliberately NOT used here — a
      // self-follow-up promise is substituted by a DIFFERENT gate upstream
      // (pinned in the sibling suite), so it could never prove anything about
      // this one.
      [
        "How should we approach the term sheet?",
        "Michael Davis raised a good point about the term sheet — I'll take care of it.",
      ],
      [
        "How did last quarter land?",
        "Revenue rose last quarter, so we resumed hiring.",
      ],
    ] as const;

    // THE CENSUS MUST BE ABLE TO FAIL. The gate only ever acts on a reply that
    // asserts something operational, so a census reply with no claim in it
    // proves nothing — arming the envelope would not change its outcome. Three
    // of these sentences were exactly that vacuous until a mutation caught it.
    for (const [index, [, reply]] of ordinaryExchanges.entries()) {
      expect(
        detectOperationalClaims(reply).length,
        `census reply ${index} carries no operational claim, so it cannot detect an over-fire`,
      ).toBeGreaterThan(0);
    }

    for (const [index, [utterance, reply]] of ordinaryExchanges.entries()) {
      const { app, company, room, decoy } = await seedSalientWorkSet(
        `overfire-${index}`,
        `OVF${index}`,
      );
      // A bench whose names collide with ordinary English and geography...
      const sarah = await db
        .insert(agents)
        .values({
          companyId: company.id,
          name: "SarahAustin",
          role: "engineer",
          title: "Engineer",
          status: "idle",
          adapterType: "claude_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
          budgetMonthlyCents: 5000,
          spentMonthlyCents: 0,
        })
        .returning()
        .then((rows) => rows[0]!);
      // ...and she OWNS real durable work, so the worker leg has something to
      // wrongly resolve to if its work-attribution gate ever stops holding.
      // Without this the census would pass vacuously.
      await db.update(issues).set({ assigneeAgentId: sarah.id }).where(eq(issues.id, decoy.id));
      const before = await issueRows(company.id);
      primeModelTheater(reply + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(app, room.id, utterance);
      expect(res.status).toBe(200);

      const persisted = (await latestAgentReply(db, room.id))!;
      // What the founder hears is EXACTLY what Proxy said.
      expect(persisted.body, `exchange ${index} (${utterance}) must survive unmodified`).toBe(reply);
      expect(persisted.body).not.toContain(GATE_REPROMPT);
      // No referent was resolved, so the turn never entered enforcement.
      expect(
        persisted.metadata.workReferentReceipt,
        `exchange ${index} must resolve no referent`,
      ).toBeUndefined();
      const receipt = persisted.metadata.fabricationGateReceipt as { action?: string } | undefined;
      expect(receipt?.action).not.toBe("reprompt");
      expect(receipt?.action).not.toBe("clarify");
      // And nothing durable moved.
      expect(await issueRows(company.id)).toEqual(before);
      expect(mockWakeup).not.toHaveBeenCalled();
    }
  }, 180_000);

  // A brainstorm-mode room must never have an ordinary reply replaced either:
  // the mode where the founder is thinking out loud is the mode where an
  // over-firing gate does the most damage.
  it("brainstorm mode conversation is untouched", async () => {
    const { app, company, room } = await seedAmbiguityFixture("brainstorm", "BRN");
    await db.update(rooms).set({ conversationMode: "brainstorm" }).where(eq(rooms.id, room.id));
    const sentence = "We could reorganize around three bets and staff them next month.";
    const before = await issueRows(company.id);
    primeModelTheater(sentence + GENERAL_RESPONSIBILITY_BLOCK);

    const res = await speakToProxy(app, room.id, "What are the big swings available to us?");
    expect(res.status).toBe(200);

    const reply = (await latestAgentReply(db, room.id))!;
    expect(reply.body).toBe(sentence);
    expect(await issueRows(company.id)).toEqual(before);
  });
});
