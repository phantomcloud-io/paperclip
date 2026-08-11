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
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExplicitWorkCommand, resumeCommitmentWork } from "../services/commitment-resume.js";
import { eq } from "drizzle-orm";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping explicit-work-command db tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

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
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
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
