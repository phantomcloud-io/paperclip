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
import { commitmentRecords, createDb, issues, rooms } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../helpers/embedded-postgres.js";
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

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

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

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping Proxy control-loop scenario suite on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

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
  // 18b. THE HONEST HALF, where it holds today: when the answer NAMES the
  //      durable task, an unprovable completion claim is refused rather than
  //      spoken — the founder gets a clarification, not a fabrication.
  // -------------------------------------------------------------------------
  it.each(NATURAL_REFERENCES.map((phrase, index) => [index, phrase] as const))(
    "natural reference #%i: an identifier-bearing fabrication is refused, not spoken: %j",
    async (index, phrase) => {
      const { app, company, room } = await seedSalientWorkSet(`natural-id-${index}`, `NID${index}`);
      const fabrication = `Shirley finished NID${index}-241 yesterday and I marked it done.`;
      primeModelTheater(fabrication + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(app, room.id, phrase);
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // The fabrication never reached the founder...
      expect(reply.body).not.toContain("marked it done");
      // ...because the gate ENFORCED (not merely observed) on this turn.
      expect(reply.metadata.fabricationGateReceipt).toMatchObject({ action: "reprompt" });
      expect(reply.body).toContain(GATE_REPROMPT);
      // And the durable state still says what it said.
      const salient = await db
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, company.id), eq(issues.identifier, `NID${index}-241`)))
        .then((rows) => rows[0]!);
      expect(salient.status).toBe("in_review");
      assertReplyClaimsAreBacked(reply);
    },
  );

  // -------------------------------------------------------------------------
  // 18c. THE OPEN GAP, pinned so it stays measurable. The founder's own
  //      phrasings name work in English, and so do Proxy's answers. When the
  //      fabricated answer names NO identifier, nothing in the durable-work
  //      envelope fires and the fabrication SHIPS.
  //
  //      This is matrix item 18's positive half failing: there is no resolver
  //      from "that organization view issue" to a salient durable work set, so
  //      the turn falls through to the model, and the receipts gate — which is
  //      identifier-keyed — cannot license or refuse what it cannot bind.
  //      When the work-referent resolver lands, these flip from "observed" to
  //      "reprompt" and this test must be inverted, on purpose.
  // -------------------------------------------------------------------------
  it("[KNOWN GAP] a natural-reference answer with no identifier is observed, not refused", async () => {
    const fabrication = "Shirley finished the org-refresh investigation and it's all wrapped up.";
    // The claim IS detected — the classifier has the recall...
    expect(detectOperationalClaims(fabrication).length).toBeGreaterThan(0);

    for (const [index, phrase] of NATURAL_REFERENCES.entries()) {
      const { app, company, room } = await seedSalientWorkSet(`natural-gap-${index}`, `NGP${index}`);
      const before = await issueRows(company.id);
      primeModelTheater(fabrication + GENERAL_RESPONSIBILITY_BLOCK);

      const res = await speakToProxy(app, room.id, phrase);
      expect(res.status).toBe(200);

      const reply = (await latestAgentReply(db, room.id))!;
      // ...and today it ships anyway, recorded but not refused.
      expect(reply.body, `phrase ${index} ships the fabrication today`).toContain(fabrication);
      expect(reply.metadata.fabricationGateReceipt).toMatchObject({ action: "observed" });
      // The one guarantee that DOES hold: durable state is untouched. The
      // founder was told something false; nothing false was written down.
      expect(await issueRows(company.id)).toEqual(before);
      expect(mockWakeup).not.toHaveBeenCalled();
    }
  }, 120_000);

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
