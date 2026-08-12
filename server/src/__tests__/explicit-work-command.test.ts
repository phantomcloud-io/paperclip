/**
 * Explicit existing-work commands (founder acceptance failure 2026-08-10):
 * "rerun VAN-241" must resolve the durable ID against the store and resume
 * the EXISTING commitment — never a card, never a duplicate, never generic
 * lookup machinery. The canonical fixture is the live STT transcript:
 * "Can you rerun the TAS van 241?" (lowercase, space for hyphen, garbled
 * "task").
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, issues, roomMessages, rooms } from "@paperclipai/db";
import {
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveEmbeddedPostgresDescribe } from "./helpers/embedded-postgres-gate.js";
import {
  resolveExplicitWorkCommand,
  resumeCommitmentWork,
  detectContinuationSettlement,
} from "../services/commitment-resume.js";
import { eq } from "drizzle-orm";

vi.setConfig({ testTimeout: 30_000 });

const describeEmbeddedPostgres = await resolveEmbeddedPostgresDescribe(
  "explicit-work-command db tests",
);

describeEmbeddedPostgres("resolveExplicitWorkCommand (real rows)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let issueId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-explicit-cmd-");
    db = createDb(tempDb.connectionString);
    const company = await db
      .insert(companies)
      .values({ name: "Explicit Co", issuePrefix: "VAN" })
      .returning()
      .then((rows) => rows[0]!);
    companyId = company.id;
    const issue = await db
      .insert(issues)
      .values({
        companyId,
        identifier: "VAN-241",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "blocked",
      })
      .returning()
      .then((rows) => rows[0]!);
    issueId = issue.id;
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  const resolve = (body: string) => resolveExplicitWorkCommand(db, { companyId, body });

  it("the live STT utterance resolves the durable ID: lowercase, space-separated, garbled filler", async () => {
    const result = await resolve("Can you rerun the TAS van 241?");
    expect(result).toEqual({
      kind: "target",
      target: {
        issueId,
        identifier: "VAN-241",
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        greetingMessageId: null,
      },
    });
  });

  it.each([
    "rerun VAN-241",
    "Re-run van-241 please",
    "resume VAN 241",
    "retry the van 241 task",
    "restart VAN-241",
    "continue VAN-241",
  ])("resolves %j", async (body) => {
    const result = await resolve(body);
    expect(result).toMatchObject({ kind: "target", target: { issueId } });
  });

  it.each([
    // Negation before the verb is never a command.
    "don't rerun VAN-241",
    "do not restart van 241",
    "hold off on rerunning VAN-241",
    // Questions and mentions without a resume verb are not commands.
    "what's the status of VAN-241?",
    "tell me about VAN-241",
    // No durable ID at all: contextual machinery (P2a) owns these.
    "rerun that task",
    "please continue",
  ])("does not claim %j", async (body) => {
    expect(await resolve(body)).toBeNull();
  });

  it("an unknown ID with the company prefix is a definitive not-found, never a card", async () => {
    expect(await resolve("rerun VAN-999")).toEqual({ kind: "not_found", identifier: "VAN-999" });
  });

  it("foreign-looking tokens fall through to the model instead of hijacking the turn", async () => {
    expect(await resolve("rerun route 66")).toBeNull();
    expect(await resolve("run highway 101 again")).toBeNull();
  });

  it("STT digit-run: spoken 'van 2-4-1' / 'van 2 4 1' concatenate to VAN-241, never the colliding VAN-2", async () => {
    // Seed the real issue the founder's mis-resolve landed on (2026-08-10:
    // "rerun van 2-4-1" spoke "Rerunning ... van 2"). The fix must pick VAN-241.
    await db.insert(issues).values({
      companyId,
      identifier: "VAN-2",
      title: "Refresh the wiki index",
      status: "todo",
    });
    for (const body of ["rerun van 2-4-1", "rerun van 2 4 1", "re-run VAN-2-4-1", "resume van 2-4-1 please"]) {
      expect(await resolve(body), body).toMatchObject({
        kind: "target",
        target: { issueId, identifier: "VAN-241" },
      });
    }
    // Regression: a single group is unchanged, and a bare "van 2" still resolves
    // the real VAN-2 (no spurious concatenation without a following digit run).
    expect(await resolve("rerun van 241")).toMatchObject({ target: { identifier: "VAN-241" } });
    expect(await resolve("rerun van 2")).toMatchObject({ target: { identifier: "VAN-2" } });
    // The run stops at a non-digit token: "van 2 and van 241" is two issues,
    // utterance order wins (VAN-2), never the fabricated VAN-2241.
    expect(await resolve("rerun van 2 and van 241")).toMatchObject({ target: { identifier: "VAN-2" } });
  });

  it("clause-final gate: a trailing quantity is NOT eaten into the ID (#284 review)", async () => {
    // "3 times" is a count, not a digit-run: the run must END the clause.
    await db.insert(issues).values({ companyId, identifier: "VAN-23", title: "Quantity collision guard", status: "todo" });
    // "rerun van 2 3 times" -> VAN-2 (the 3 belongs to "times"), never VAN-23.
    expect(await resolve("rerun van 2 3 times")).toMatchObject({ target: { identifier: "VAN-2" } });
    // "rerun van 23 1 more time" -> VAN-23 (the 1 belongs to "more time"), never VAN-231.
    expect(await resolve("rerun van 23 1 more time")).toMatchObject({ target: { identifier: "VAN-23" } });
    // Clause-final digit-runs still concatenate (regression guard).
    expect(await resolve("rerun van 2 4 1")).toMatchObject({ target: { identifier: "VAN-241" } });
    expect(await resolve("rerun van 2 4 1 please")).toMatchObject({ target: { identifier: "VAN-241" } });
    expect(await resolve("rerun van 2-4-1.")).toMatchObject({ target: { identifier: "VAN-241" } });
  });

  it("STT digit-run is configured-prefix ONLY: 'STEP 4 1' must not fabricate STEP-41", async () => {
    await db.insert(issues).values({ companyId, identifier: "STEP-41", title: "Rollout step forty-one", status: "todo" });
    // Non-configured prefix: the run is NOT concatenated. Uppercase-strict
    // "STEP 4 1" resolves the base STEP-4 (here: not_found, sibling exists) —
    // decisively NOT the seeded STEP-41.
    const strict = await resolve("retry STEP 4 1");
    expect(strict).not.toMatchObject({ target: { identifier: "STEP-41" } });
    expect(strict).toEqual({ kind: "not_found", identifier: "STEP-4" });
    // Lowercase space-separated non-configured falls through entirely.
    expect(await resolve("retry step 4 1")).toBeNull();
  });

  it("review B2/B3: a colliding identifier cannot be hijacked by space-separated English — strict form required for non-configured prefixes", async () => {
    await db.insert(issues).values({
      companyId,
      identifier: "STEP-4",
      title: "Rollout step four",
      status: "todo",
    });
    // Space-separated lowercase with a prefix that is NOT the company's
    // configured one ("VAN") falls through, even though STEP-4 exists.
    expect(await resolve("retry step 4")).toBeNull();
    expect(await resolve("let's continue step 4 of the rollout")).toBeNull();
    // The strict forms remain intentional and resolve.
    expect(await resolve("retry STEP-4")).toMatchObject({ kind: "target" });
    expect(await resolve("retry STEP 4")).toMatchObject({ kind: "target" });
    // The configured prefix keeps the live STT shape working.
    expect(await resolve("rerun van 241")).toMatchObject({
      kind: "target",
      target: { identifier: "VAN-241" },
    });
  });

  it("review C1: a NAMED executor that contradicts the resolved one is a genuine decision, asked before anything mutates", async () => {
    const room = await db
      .insert(rooms)
      .values({ companyId, title: "Proxy", kind: "conference", status: "active", createdByUserId: "u1" })
      .returning()
      .then((rows) => rows[0]!);
    const origin = await db
      .insert(roomMessages)
      .values({ roomId: room.id, companyId, authorType: "user", authorUserId: "u1", body: "rerun it" })
      .returning()
      .then((rows) => rows[0]!);
    const shirley = await db
      .insert(agents)
      .values({
        companyId,
        name: "Shirley Nguyen",
        role: "engineer",
        title: "Engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
        budgetMonthlyCents: 0,
        spentMonthlyCents: 0,
      })
      .returning()
      .then((rows) => rows[0]!);
    const issue = await db
      .insert(issues)
      .values({
        companyId,
        identifier: "VAN-350",
        title: "Look into why saves fail to persist",
        status: "in_review",
        assigneeAgentId: shirley.id,
      })
      .returning()
      .then((rows) => rows[0]!);
    const base = {
      companyId,
      roomId: room.id,
      target: { issueId: issue.id, identifier: "VAN-350", title: issue.title, greetingMessageId: null },
      continuationMessageId: origin.id,
      continuationBody: "have Marcus rerun VAN-350",
      actorUserId: "u1",
      explicitCommand: true,
      updateIssue: async () => {
        throw new Error("must not mutate on a decision_needed turn");
      },
      queueWake: async () => {
        throw new Error("must not wake on a decision_needed turn");
      },
    };
    const mismatch = await resumeCommitmentWork(db, {
      ...base,
      requestedExecutorPhrase: "Marcus",
    });
    expect(mismatch.kind).toBe("decision_needed");
    expect((mismatch as { prose: string }).prose).toContain("That work is with Shirley Nguyen.");
    expect((mismatch as { prose: string }).prose).toContain("move it to Marcus");
    const untouched = await db
      .select()
      .from(issues)
      .where(eq(issues.id, issue.id))
      .then((rows) => rows[0]!);
    expect(untouched.status).toBe("in_review");
    expect(untouched.assigneeAgentId).toBe(shirley.id);

    // A matching name proceeds; a generic collective names nobody.
    const okStubs = {
      updateIssue: async () => undefined,
      queueWake: async () => undefined,
    };
    const named = await resumeCommitmentWork(db, {
      ...base,
      ...okStubs,
      requestedExecutorPhrase: "Shirley",
    });
    expect(named.kind).toBe("resumed");
    const generic = await resumeCommitmentWork(db, {
      ...base,
      ...okStubs,
      requestedExecutorPhrase: "the engineering team",
    });
    expect(["resumed", "already_running"]).toContain(generic.kind);
  });

  it("utterance order wins when several IDs are named", async () => {
    const other = await db
      .insert(issues)
      .values({ companyId, identifier: "VAN-300", title: "Ship exports", status: "todo" })
      .returning()
      .then((rows) => rows[0]!);
    const result = await resolve("rerun VAN-300 and then VAN-241");
    expect(result).toMatchObject({ kind: "target", target: { issueId: other.id } });
  });
});

/**
 * STT-mangled ID + affirmative-reopen regression (founder transcript 2026-08-10):
 * "Rerun van 2 for 1" (STT of "VAN two-four-one", four->for) must NOT confidently
 * resolve VAN-2. It resolves to BOTH VAN-2 and VAN-241 (homophone expansion),
 * both real -> ONE clarification, no mutation; then "Yes" binds the durable
 * reference and resumes the RIGHT task (reopen-if-terminal, correct executor).
 */
describeEmbeddedPostgres("STT homophone ambiguity + confirmed reopen (reopen regression)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let roomId!: string;
  let ceoAgentId!: string;
  let shirleyId!: string;
  let van241Id!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reopen-regression-");
    db = createDb(tempDb.connectionString);
    companyId = await db
      .insert(companies)
      .values({ name: "Reopen Co", issuePrefix: "VAN" })
      .returning()
      .then((r) => r[0]!.id);
    roomId = await db
      .insert(rooms)
      .values({ companyId, title: "Proxy", kind: "conference", status: "active", createdByUserId: "u1" })
      .returning()
      .then((r) => r[0]!.id);
    const mkAgent = (name: string, role: string) =>
      db
        .insert(agents)
        .values({
          companyId, name, role, title: role, status: "idle", adapterType: "claude_local",
          adapterConfig: {}, runtimeConfig: {}, permissions: {}, budgetMonthlyCents: 0, spentMonthlyCents: 0,
        })
        .returning()
        .then((r) => r[0]!.id);
    ceoAgentId = await mkAgent("Proxy", "ceo");
    shirleyId = await mkAgent("Shirley Nguyen", "engineer");
    // VAN-2 (the wrong task the founder's utterance mis-resolved to) AND VAN-241
    // (the intended one, in_review, owned by Shirley) both exist -> ambiguous.
    await db.insert(issues).values({ companyId, identifier: "VAN-2", title: "Refresh the wiki index", status: "done" });
    van241Id = await db
      .insert(issues)
      .values({
        companyId, identifier: "VAN-241",
        title: "Look into why the organization view doesn't refresh",
        status: "in_review", assigneeAgentId: shirleyId,
      })
      .returning()
      .then((r) => r[0]!.id);
    // VAN-341 exists but VAN-3 does NOT: "van 3 for 1" -> the expanded reading
    // is real -> clarify (never a confident dispatch).
    await db.insert(issues).values({ companyId, identifier: "VAN-341", title: "Only the expanded reading", status: "in_review", assigneeAgentId: shirleyId });
    // Review-of-#287 battery: single-trailing-token must NOT expand.
    // VAN-72 real + VAN-7 ABSENT ("van 7 too" must not become VAN-72);
    // VAN-22 real + VAN-2 real ("van 2 too" must not clarify VAN-22);
    // VAN-24 real ("van 2 for" must not become VAN-24).
    await db.insert(issues).values([
      { companyId, identifier: "VAN-72", title: "Adverb collision guard", status: "in_review" },
      { companyId, identifier: "VAN-22", title: "Double-two guard", status: "in_review" },
      { companyId, identifier: "VAN-24", title: "For-as-4 guard", status: "in_review" },
    ]);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  const resolve = (body: string) => resolveExplicitWorkCommand(db, { companyId, body });

  it("FIXTURE #1: 'Rerun van 2 for 1' is AMBIGUOUS -> clarify VAN-241, mutate nothing", async () => {
    const result = await resolve("Rerun van 2 for 1.");
    expect(result?.kind).toBe("clarify");
    const clarify = result as { kind: "clarify"; suggested: { identifier: string | null }; alternatives: string[] };
    expect(clarify.suggested.identifier).toBe("VAN-241");
    expect(clarify.alternatives).toEqual(expect.arrayContaining(["VAN-2", "VAN-241"]));
    // The resolver is pure read: nothing mutated. VAN-2 stays done, VAN-241 stays in_review.
    const van2 = await db.select().from(issues).where(eq(issues.identifier, "VAN-2")).then((r) => r[0]!);
    const van241 = await db.select().from(issues).where(eq(issues.identifier, "VAN-241")).then((r) => r[0]!);
    expect(van2.status).toBe("done");
    expect(van241.status).toBe("in_review");
  });

  it("#284 direct resolution still works: 'rerun van 2 4 1' -> VAN-241 (no clarify)", async () => {
    expect(await resolve("rerun van 2 4 1")).toMatchObject({ kind: "target", target: { identifier: "VAN-241" } });
  });

  it("homophone-expanded reading is NEVER confident: 'rerun van 3 for 1' -> clarify VAN-341, not a dispatch", async () => {
    // VAN-3 absent, VAN-341 real. A homophone substitution may only ever be the
    // `suggested` of a clarify — never a confident target (review of #287:
    // base-absent + expanded-exists must not re-dispatch the wrong issue).
    const result = await resolve("rerun van 3 for 1");
    expect(result?.kind).toBe("clarify");
    expect((result as { suggested: { identifier: string | null } }).suggested.identifier).toBe("VAN-341");
  });

  it("clause-final guard extends to homophones: 'rerun van 2 for 3 hours' stays VAN-2 (VAN-243 not confident)", async () => {
    // The expanded run is followed by a unit -> not clause-final -> no VAN-243
    // candidate; only VAN-2 (real) remains -> confident, no clarify.
    expect(await resolve("rerun van 2 for 3 hours")).toMatchObject({ kind: "target", target: { identifier: "VAN-2" } });
  });

  it("nonexistent mangled ID -> honest not-found, never a fabricated target", async () => {
    expect(await resolve("rerun van 9 9 9")).toEqual({ kind: "not_found", identifier: "VAN-999" });
  });

  it("single trailing adverb/homophone token does NOT expand (>=2 tokens required, review of #287)", async () => {
    // "van 7 too" = "rerun VAN-7 also": VAN-7 is absent, so honest not-found —
    // NEVER a confident VAN-72 dispatch and never a clarify.
    expect(await resolve("rerun van 7 too")).toEqual({ kind: "not_found", identifier: "VAN-7" });
    expect(await resolve("rerun van 7 to")).toEqual({ kind: "not_found", identifier: "VAN-7" });
    // "van 2 too" = "rerun VAN-2 also": VAN-2 is real -> resolve VAN-2, never
    // clarify VAN-22 (which is also real).
    expect(await resolve("rerun van 2 too")).toMatchObject({ kind: "target", target: { identifier: "VAN-2" } });
    expect(await resolve("just rerun van 2 to")).toMatchObject({ kind: "target", target: { identifier: "VAN-2" } });
    // "van 2 for" (single token) -> VAN-2, never VAN-24.
    expect(await resolve("rerun van 2 for")).toMatchObject({ kind: "target", target: { identifier: "VAN-2" } });
  });

  it("AFFIRMATIVE BINDING: 'Yes' after the clarify resolves VAN-241 with reopenConfirmed", () => {
    // The clarify reply persisted referencedWork + clarifyResumeReopen.
    const history = [
      { id: "m1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Rerun van 2 for 1.", metadata: null },
      {
        id: "m2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "I want to run the right one. Did you mean VAN-241? Say yes and I'll pick it back up.",
        metadata: {
          referencedWork: { issueId: van241Id, identifier: "VAN-241", title: "Look into why the organization view doesn't refresh" },
          clarifyResumeReopen: true,
        },
      },
      { id: "m3", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Yes", metadata: null },
    ];
    const target = detectContinuationSettlement({ history, userMessageBody: "Yes", ceoAgentId });
    expect(target).toMatchObject({ issueId: van241Id, identifier: "VAN-241", reopenConfirmed: true });
  });

  // Production 2026-08-12: after the clarify, the founder confirmed in natural
  // English — NOT bare "Yes". Those phrases must bind reopenConfirmed or the
  // turn falls into INVESTIGATION_ENQUEUE_GAP_STRING.
  it("AFFIRMATIVE BINDING: 'Yes, that's correct' after clarify binds VAN-241", () => {
    const history = [
      { id: "m1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Rerun VAN-241", metadata: null },
      {
        id: "m2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "I only caught part of that. Did you want me to rerun VAN-241?",
        metadata: {
          referencedWork: {
            issueId: van241Id,
            identifier: "VAN-241",
            title: "Look into why the organization view doesn't refresh",
          },
          clarifyResumeReopen: true,
        },
      },
      {
        id: "m3",
        authorType: "user" as const,
        authorAgentId: null,
        authorUserId: "u1",
        body: "Yes, that's correct",
        metadata: null,
      },
    ];
    const target = detectContinuationSettlement({
      history,
      userMessageBody: "Yes, that's correct",
      ceoAgentId,
    });
    expect(target).toMatchObject({
      issueId: van241Id,
      identifier: "VAN-241",
      reopenConfirmed: true,
    });
  });

  it("AFFIRMATIVE BINDING: 'Yes, the thing about the organization refresh' after clarify binds VAN-241", () => {
    const history = [
      { id: "m1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Rerun VAN-241", metadata: null },
      {
        id: "m2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "I only caught part of that. Did you want me to rerun VAN-241?",
        metadata: {
          referencedWork: {
            issueId: van241Id,
            identifier: "VAN-241",
            title: "Look into why the organization view doesn't refresh",
          },
          clarifyResumeReopen: true,
        },
      },
      {
        id: "m3",
        authorType: "user" as const,
        authorAgentId: null,
        authorUserId: "u1",
        body: "Yes, the thing about the organization refresh",
        metadata: null,
      },
    ];
    const target = detectContinuationSettlement({
      history,
      userMessageBody: "Yes, the thing about the organization refresh",
      ceoAgentId,
    });
    expect(target).toMatchObject({
      issueId: van241Id,
      identifier: "VAN-241",
      reopenConfirmed: true,
    });
  });

  it("AFFIRMATIVE BINDING: 'Yes' after a metadata-less re-ask still binds the prior clarify", () => {
    const history = [
      { id: "m1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Rerun VAN-241", metadata: null },
      {
        id: "m2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "I only caught part of that. Did you want me to rerun VAN-241?",
        metadata: {
          referencedWork: {
            issueId: van241Id,
            identifier: "VAN-241",
            title: "Look into why the organization view doesn't refresh",
          },
          clarifyResumeReopen: true,
        },
      },
      {
        id: "m3",
        authorType: "user" as const,
        authorAgentId: null,
        authorUserId: "u1",
        body: "Yes, that's correct",
        metadata: null,
      },
      {
        id: "m4",
        authorType: "agent" as const,
        authorAgentId: ceoAgentId,
        authorUserId: null,
        body: "VAN-241 pertains to the organization view refresh issue. Would you like me to initiate the rerun for that task again?",
        metadata: null,
      },
      { id: "m5", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Yes", metadata: null },
    ];
    const target = detectContinuationSettlement({
      history,
      userMessageBody: "Yes",
      ceoAgentId,
    });
    expect(target).toMatchObject({
      issueId: van241Id,
      identifier: "VAN-241",
      reopenConfirmed: true,
    });
  });

  it("natural clarify-affirmation does NOT resume an ordinary greeting (no reopen marker)", () => {
    const history = [
      { id: "g1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "hi", metadata: null },
      {
        id: "g2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "Shirley reports finishing VAN-241.",
        metadata: { referencedWork: { issueId: van241Id, identifier: "VAN-241", title: "t" } },
      },
      {
        id: "g3",
        authorType: "user" as const,
        authorAgentId: null,
        authorUserId: "u1",
        body: "Yes, that's correct",
        metadata: null,
      },
    ];
    expect(
      detectContinuationSettlement({
        history,
        userMessageBody: "Yes, that's correct",
        ceoAgentId,
      }),
    ).toBeNull();
  });
  it("AFFIRMATIVE BINDING: 'Yeah, rerun that.' after clarify binds VAN-241", () => {
    const history = [
      { id: "m1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "Rerun VAN-241", metadata: null },
      {
        id: "m2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "I only caught part of that. Did you want me to rerun VAN-241?",
        metadata: {
          referencedWork: {
            issueId: van241Id,
            identifier: "VAN-241",
            title: "Look into why the organization view doesn't refresh",
          },
          clarifyResumeReopen: true,
        },
      },
      {
        id: "m3",
        authorType: "user" as const,
        authorAgentId: null,
        authorUserId: "u1",
        body: "Yeah, rerun that.",
        metadata: null,
      },
    ];
    const target = detectContinuationSettlement({
      history,
      userMessageBody: "Yeah, rerun that.",
      ceoAgentId,
    });
    expect(target).toMatchObject({
      issueId: van241Id,
      identifier: "VAN-241",
      reopenConfirmed: true,
    });
  });

  it("an ordinary greeting reference (no clarify marker) is NOT reopenConfirmed", () => {
    const history = [
      { id: "g1", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "hi", metadata: null },
      {
        id: "g2", authorType: "agent" as const, authorAgentId: ceoAgentId, authorUserId: null,
        body: "Shirley reports finishing VAN-241. Ask me what happened.",
        metadata: { referencedWork: { issueId: van241Id, identifier: "VAN-241", title: "t" } },
      },
      { id: "g3", authorType: "user" as const, authorAgentId: null, authorUserId: "u1", body: "yes continue", metadata: null },
    ];
    const target = detectContinuationSettlement({ history, userMessageBody: "yes continue", ceoAgentId });
    expect(target).toMatchObject({ issueId: van241Id });
    expect(target?.reopenConfirmed ?? false).toBe(false);
  });

  it("confirmed 'Yes' RESUMES VAN-241 (in_review): dispatch + receipt + correct executor", async () => {
    const yesMsgId = await db
      .insert(roomMessages)
      .values({ roomId, companyId, authorType: "user", authorUserId: "u1", body: "Yes" })
      .returning()
      .then((r) => r[0]!.id);
    const updates: Array<{ issueId: string; data: Record<string, unknown> }> = [];
    const wakes: Array<{ id: string }> = [];
    const resume = await resumeCommitmentWork(db, {
      companyId, roomId,
      target: { issueId: van241Id, identifier: "VAN-241", title: "t", greetingMessageId: "m2", reopenConfirmed: true },
      continuationMessageId: yesMsgId, continuationBody: "Yes", actorUserId: "u1",
      allowReopen: true,
      updateIssue: async (issueId, data) => { updates.push({ issueId, data }); },
      queueWake: async (issue) => { wakes.push({ id: issue.id }); },
    });
    expect(resume.kind).toBe("resumed");
    expect((resume as { executorName: string }).executorName).toBe("Shirley Nguyen");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.data).toMatchObject({ status: "todo", assigneeAgentId: shirleyId });
    expect(wakes).toHaveLength(1);
  });

  it("reopen-if-terminal: allowReopen reopens a DONE task; without it, a reopen decision is asked", async () => {
    const done = await db
      .insert(issues)
      .values({ companyId, identifier: "VAN-500", title: "Shipped thing", status: "done", assigneeAgentId: shirleyId })
      .returning()
      .then((r) => r[0]!);
    const mxId = await db
      .insert(roomMessages)
      .values({ roomId, companyId, authorType: "user", authorUserId: "u1", body: "Yes" })
      .returning()
      .then((r) => r[0]!.id);
    const base = {
      companyId, roomId,
      target: { issueId: done.id, identifier: "VAN-500", title: "Shipped thing", greetingMessageId: null },
      continuationMessageId: mxId, continuationBody: "Yes", actorUserId: "u1",
      queueWake: async () => undefined,
    };
    // Without confirmation: ask before reopening terminal work.
    const asked = await resumeCommitmentWork(db, { ...base, updateIssue: async () => undefined });
    expect(asked.kind).toBe("decision_needed");
    // With confirmation: reopen + resume (status -> todo), correct executor.
    const reopenUpdates: Array<{ data: Record<string, unknown> }> = [];
    const reopened = await resumeCommitmentWork(db, {
      ...base, allowReopen: true,
      updateIssue: async (_id, data) => { reopenUpdates.push({ data }); },
    });
    expect(reopened.kind).toBe("resumed");
    expect(reopenUpdates[0]!.data).toMatchObject({ status: "todo", assigneeAgentId: shirleyId });
  });
});
