import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  commitmentRecords,
  companies,
  companyMemberships,
  createDb,
  goals,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueThreadInteractions,
  issues,
  roomMessages,
  rooms,
} from "@paperclipai/db";
import { parseRepositoryDeliveryReceipt } from "@paperclipai/shared";

import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { commitmentRecordService } from "../services/commitment-records.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { evaluateRepositoryDeliveryReceipt } from "../services/repository-delivery.js";

/**
 * HOPS 8 + 9 of the repository-delivery evidence wire, end to end on a REAL database.
 *
 * Hop 8 — Paperclip stores and reads the worker's delivery receipt unchanged.
 * Hop 9 — the evaluator mints the trusted evidence refs, and those refs are what decide
 *         whether the founder's "Reviewed" click can close the task.
 *
 * WHAT WAS UNPROVEN BEFORE THIS FILE
 * ----------------------------------
 * `repository-delivery.test.ts` unit-tests the evaluator's verdicts with hand-written
 * literals and touches no database at all. `issue-thread-interactions-service.test.ts`
 * tests the accept gate by HAND-SEEDING a `repository_pushed` evidence row. Both are
 * green, and between them sat the entire load-bearing path: a receipt that survives
 * Postgres, survives the parser, reaches the evaluator, becomes evidence rows, and opens
 * or shuts the gate. Nothing crossed all of it. That is the seam where a real
 * commit-and-push reached the founder as "no shipped work product on the record".
 *
 * So every case below starts from the SHARED CANONICAL FIXTURE, writes it into
 * `heartbeat_runs.result_json` on real Postgres, reads it back out, and runs the REAL
 * evaluator, the REAL commitment-evidence writer and the REAL accept path over it. The
 * assertion is the durable outcome: the issue's status after the founder accepts.
 *
 * The fixture is byte-identical to the copies in phantom/api and phantom/integrations, and
 * the survival tests walk its leaves at runtime, so adding one field there adds assertions
 * in all three repos at once — which is the only thing that reliably kills a stale
 * fixed-key allowlist.
 */

const FIXTURE = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "fixtures",
      "repository-delivery-receipt.fixture.json",
    ),
    "utf8",
  ),
) as { scenarios: Record<string, unknown> };

const DELIVERED = FIXTURE.scenarios.delivered as Record<string, unknown>;

/** Every LEAF path in a JSON value, as dotted/indexed strings. */
function leafPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [prefix];
    return value.flatMap((item, i) => leafPaths(item, `${prefix}[${i}]`));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return [prefix];
    return entries.flatMap(([k, v]) => leafPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return [prefix];
}

const NOT_FOUND = Symbol("not-found");
function readPath(root: unknown, path: string): unknown {
  if (path === "") return root;
  const tokens = path.match(/[^.[\]]+/g) ?? [];
  let cursor: unknown = root;
  for (const token of tokens) {
    if (cursor === null || typeof cursor !== "object") return NOT_FOUND;
    const container = cursor as Record<string, unknown>;
    if (!(token in container)) return NOT_FOUND;
    cursor = container[token];
  }
  return cursor;
}

const DELIVERED_LEAVES = leafPaths(DELIVERED);

/** Leaf KEY names (array indices dropped), for whole-name coverage checks. */
const LEAF_KEY_NAMES = new Set(
  DELIVERED_LEAVES.flatMap((p) => (p.match(/[^.[\]]+/g) ?? []).filter((t) => !/^\d+$/.test(t))),
);

/**
 * The verdict each scenario must produce, and whether the founder's accept may close the
 * task on it. `gateOpens` is the whole point of the lane: it is TRUE only where the
 * authenticated remote itself confirmed a substantive commit from this run.
 */
const SCENARIOS: Array<{
  name: string;
  status: string;
  refTypes: string[];
  gateOpens: boolean;
  because: string;
}> = [
  {
    name: "delivered",
    status: "delivered",
    // The empty commit in this fixture is NOT remote-confirmed, so it lands as the
    // untrusted refType alongside the real one — a run that pushed 1 of 2 commits must not
    // write 2 trusted rows.
    refTypes: ["repository_pushed", "commit_created", "commit_observed_unpushed"],
    gateOpens: true,
    because: "The remote reports this run's substantive commit at a ref tip it did not hold before.",
  },
  {
    name: "committedNotPushed",
    status: "committed_not_pushed",
    refTypes: ["commit_observed_unpushed"],
    gateOpens: false,
    because:
      "Produced, not delivered: the commit is real but the workspace was deleted seconds later.",
  },
  {
    name: "pushedRefUnrelatedToThisRun",
    status: "committed_not_pushed",
    refTypes: ["commit_observed_unpushed"],
    gateOpens: false,
    because:
      "The remote ref sits at the pinned BASE, not at this run's commit — that is a pull, not a push.",
  },
  {
    name: "emptyCommitOnly",
    status: "not_delivered",
    refTypes: [],
    gateOpens: false,
    because: "`git commit --allow-empty` pushed to a remote must never manufacture a delivery.",
  },
  {
    name: "uncommittedOnly",
    status: "not_delivered",
    refTypes: [],
    gateOpens: false,
    because: "Edited but never committed: the work died with the workspace.",
  },
  {
    name: "unobservable",
    status: "not_delivered",
    refTypes: [],
    gateOpens: false,
    because: "We could not look. Absence of facts is not absence of a problem — fail CLOSED.",
  },
  {
    name: "deliveredRepoBesideUnobservableRepo",
    status: "not_delivered",
    refTypes: [],
    gateOpens: false,
    because:
      "One clean push plus one unobservable repo is a delivery with a hole in it, and the hole is where a failure hides.",
  },
];

describe("the canonical fixture is a real contract, not a stub", () => {
  it("enumerates a non-trivial number of leaves", () => {
    // Guards the guard: an empty walker would make every it.each below vacuously pass.
    expect(DELIVERED_LEAVES.length).toBeGreaterThan(25);
  });

  it("covers every field the Go wire type declares", () => {
    // phantom/agent internal/atlas/repository_delivery.go. Named explicitly because the
    // walker can only defend fields the fixture CONTAINS.
    //
    // Matched as WHOLE KEY NAMES, not substrings: a substring check lets `committedAt`
    // satisfy `commit`, so dropping the remote-reported sha — the single fact the whole
    // delivery decision rests on — would still look covered.
    for (const field of [
      "version", "repos", "name", "url", "baseCommit", "headCommit", "newCommits",
      "sha", "subject", "authorName", "authorEmail", "committedAt", "filesChanged",
      "workingTreeDirty", "uncommittedFiles", "localBranches", "pushedRefs",
      "remote", "ref", "commit", "previousCommit", "verifiedBy",
      "observationStatus", "observationFailureReason",
    ]) {
      expect([...LEAF_KEY_NAMES]).toContain(field);
    }
  });
});

/**
 * The production CALL SITE, pinned at the source level.
 *
 * Everything else in this file proves the evaluator and the gate behave correctly when
 * they are invoked. None of it proves heartbeat.ts still invokes them: the delivery
 * evidence write is an inline loop inside a large finalization closure, so deleting it
 * outright leaves this suite — and every other suite in the repo — green. That is the
 * house's own failure mode moved up one level: a hand-copied CALL SITE rather than a
 * hand-copied field list, and it fails exactly as silently.
 *
 * These assertions are deliberately about the three values that decide whether the
 * founder's "Reviewed" click can close a task: the evaluator runs at all, its refs are
 * written at `verified_result` tier (the tier hasTrustedDeliveryEvidence requires), and
 * refType/refId/label are PASSED THROUGH rather than re-derived at the call site.
 */
describe("heartbeat's delegated-run finalizer still writes delivery evidence", () => {
  const heartbeatSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "services", "heartbeat.ts"),
    "utf8",
  );

  it("calls the evaluator on the run's stored resultJson", () => {
    expect(heartbeatSource).toContain("evaluateRepositoryDeliveryReceipt({");
    expect(heartbeatSource).toMatch(/evaluateRepositoryDeliveryReceipt\(\{\s*resultJson:/);
  });

  it("writes the evaluator's refs at the tier the accept gate trusts", () => {
    // A drift to any other tier would silently shut the gate on every real delivery:
    // hasTrustedDeliveryEvidence requires tier === "verified_result".
    const loop = heartbeatSource.slice(
      heartbeatSource.indexOf("const deliveryEval = evaluateRepositoryDeliveryReceipt"),
    );
    expect(loop).toBeTruthy();
    const window = loop.slice(0, 1200);
    expect(window).toContain("for (const ref of deliveryEval.refs)");
    expect(window).toContain("appendEvidence");
    expect(window).toContain('tier: "verified_result"');
    expect(window).toContain("{ dedupe: true }");
  });

  it("passes the evaluator's refType through instead of choosing one at the call site", () => {
    // The refType IS the verdict. A call site that hardcoded one, or mapped it, would
    // move the delivery decision out of the evaluator that fail-closes and into a
    // finalization closure that does not.
    const window = heartbeatSource.slice(
      heartbeatSource.indexOf("const deliveryEval = evaluateRepositoryDeliveryReceipt"),
    ).slice(0, 1200);
    expect(window).toContain("refType: ref.refType");
    expect(window).toContain("refId: ref.refId");
    expect(window).toContain("label: ref.label");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("repository-delivery evidence wire (real Postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let interactionsSvc!: ReturnType<typeof issueThreadInteractionService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-delivery-evidence-wire-");
    db = createDb(tempDb.connectionString);
    interactionsSvc = issueThreadInteractionService(db);
  }, 30_000);

  afterEach(async () => {
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(commitmentRecords);
    await db.delete(roomMessages);
    await db.delete(rooms);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(goals);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  /** Writes the receipt into a real heartbeat_runs row and reads result_json back out. */
  async function storeAndReadResultJson(receipt: unknown): Promise<Record<string, unknown>> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ShirleyNguyen",
      role: "engineer",
      status: "idle",
      adapterType: "codex_phantom_agent",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "succeeded",
      contextSnapshot: {},
      // Exactly what adapter-core's buildResultJson hands Paperclip.
      resultJson: { repositoryDeliveryReceipt: receipt },
    });
    const row = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((r) => r[0]!);
    return row.resultJson as Record<string, unknown>;
  }

  // ─────────────────────────────── HOP 8 ───────────────────────────────

  describe("HOP 8: the receipt survives real Postgres storage unchanged", () => {
    it.each(DELIVERED_LEAVES)("round-trips %s through result_json", async (path) => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const receipt = stored.repositoryDeliveryReceipt;
      // Presence asserted separately from value: silent omission is the failure mode.
      expect(readPath(receipt, path)).not.toBe(NOT_FOUND);
      expect(readPath(receipt, path)).toEqual(readPath(DELIVERED, path));
    });

    it.each(SCENARIOS.map((s) => s.name))("round-trips the %s scenario deep-equal", async (name) => {
      const stored = await storeAndReadResultJson(FIXTURE.scenarios[name]);
      expect(stored.repositoryDeliveryReceipt).toEqual(FIXTURE.scenarios[name]);
    });

    it("keeps a measured zero distinguishable from an unmeasured field", async () => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const commits = (
        (stored.repositoryDeliveryReceipt as { repos: Array<{ newCommits: Array<Record<string, unknown>> }> })
          .repos[0].newCommits
      );
      // `filesChanged: 0` says "we looked and it changed nothing". The evaluator treats an
      // ABSENT filesChanged as UNPROVEN, so a storage layer that drops falsy values would
      // silently change the verdict.
      expect(commits[0]).toHaveProperty("filesChanged");
      expect(commits[0].filesChanged).toBe(0);
    });
  });

  describe("HOP 8: the shared parser reads the STORED receipt unchanged", () => {
    /**
     * This is the real allowlist on Paperclip's side. `repositoryDeliveryReceiptSchema` is a
     * zod object, and zod's default is to DROP keys it does not declare — so a field the
     * worker starts sending, and this schema has not learned, vanishes here with no error.
     * Walking the fixture's leaves is what turns that silent drop into a failing test.
     */
    it.each(DELIVERED_LEAVES)("parses %s out of storage unchanged", async (path) => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const parsed = parseRepositoryDeliveryReceipt(stored.repositoryDeliveryReceipt);
      expect(readPath(parsed, path)).not.toBe(NOT_FOUND);
      expect(readPath(parsed, path)).toEqual(readPath(DELIVERED, path));
    });

    it("parses the stored receipt deep-equal, inventing nothing", async () => {
      const stored = await storeAndReadResultJson(DELIVERED);
      expect(parseRepositoryDeliveryReceipt(stored.repositoryDeliveryReceipt)).toEqual(DELIVERED);
    });

    it("normalizes an unrecognized observationStatus to unobservable, never to observed", async () => {
      const hostile = JSON.parse(JSON.stringify(DELIVERED)) as {
        repos: Array<Record<string, unknown>>;
      };
      hostile.repos[0].observationStatus = "Observed";
      const stored = await storeAndReadResultJson(hostile);
      const parsed = parseRepositoryDeliveryReceipt(stored.repositoryDeliveryReceipt);
      expect(parsed?.repos[0].observationStatus).toBe("unobservable");
    });
  });

  // ─────────────────────────────── HOP 9 ───────────────────────────────

  /**
   * Seeds a delegated-run review awaiting the founder's "Reviewed" click, plus the
   * commitment record the evidence lands on. Mirrors the finalizer state in heartbeat.ts.
   */
  async function seedDelegatedReview() {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const founderId = randomUUID();
    const roomId = randomUUID();
    const msgId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: founderId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(goals).values({
      id: goalId, companyId, title: "g", level: "task", status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Look into why the organization view does not refresh",
      status: "in_review",
      priority: "medium",
      assigneeUserId: founderId,
      responsibleUserId: founderId,
    });
    await db.insert(rooms).values({
      id: roomId, companyId, title: "Proxy", kind: "conference", status: "active",
      createdByUserId: founderId,
    });
    await db.insert(roomMessages).values({
      id: msgId, roomId, companyId, authorType: "user", authorUserId: founderId, body: "x",
    });

    const commitments = commitmentRecordService(db);
    const record = await commitments.create({
      companyId,
      kind: "delegation",
      idempotencyKey: `adopt:${issueId}`,
      originRoomId: roomId,
      originMessageId: msgId,
      requestExcerpt: "x",
      requestedAt: new Date(),
    });
    await commitments.linkIssue(record.id, issueId, null);
    await commitments.transitionCompletion(record.id, "work_created", {
      refType: "issue", refId: issueId, tier: "verified_result", label: "VAN",
    });

    const interaction = await interactionsSvc.create(
      { id: issueId, companyId },
      {
        kind: "request_confirmation",
        idempotencyKey: `delegated-run-review:${randomUUID()}`,
        continuationPolicy: "none",
        title: "Worker run finished: review outcome",
        payload: {
          version: 1,
          prompt: "Review the run summary and confirm the outcome.",
          acceptLabel: "Reviewed",
          rejectLabel: "Needs more work",
          allowDeclineReason: true,
        },
      },
      {},
    );

    return { companyId, issueId, founderId, recordId: record.id, commitments, interactionId: interaction.id };
  }

  /**
   * The production finalization write, reproduced from heartbeat.ts's delegated-run
   * finalizer: evaluate the STORED result_json, then append each ref at verified tier with
   * dedupe. Kept to those exact parameters on purpose — tier and refType are the two
   * values the accept gate reads, so a divergence here would make this whole file test
   * something production does not do.
   */
  async function finalizeRunWithReceipt(scenarioName: string) {
    const seeded = await seedDelegatedReview();
    const stored = await storeAndReadResultJson(FIXTURE.scenarios[scenarioName]);
    const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
    for (const ref of evaluation.refs) {
      await seeded.commitments.appendEvidence(
        seeded.recordId,
        { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
        { dedupe: true },
      );
    }
    return { ...seeded, evaluation };
  }

  async function founderAccepts(seeded: Awaited<ReturnType<typeof finalizeRunWithReceipt>>) {
    await interactionsSvc.acceptInteraction(
      { id: seeded.issueId, companyId: seeded.companyId, projectId: null, goalId: null },
      seeded.interactionId,
      { kind: "request_confirmation" },
      { userId: seeded.founderId },
    );
    return db
      .select()
      .from(issues)
      .where(eq(issues.id, seeded.issueId))
      .then((r) => r[0]!);
  }

  describe("HOP 9: the evaluator's verdict, from a receipt that came out of the database", () => {
    it.each(SCENARIOS)("$name -> $status ($because)", async ({ name, status }) => {
      const stored = await storeAndReadResultJson(FIXTURE.scenarios[name]);
      expect(evaluateRepositoryDeliveryReceipt({ resultJson: stored }).status).toBe(status);
    });

    it.each(SCENARIOS)("$name writes exactly the refTypes [$refTypes]", async ({ name, refTypes }) => {
      const stored = await storeAndReadResultJson(FIXTURE.scenarios[name]);
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
      expect([...new Set(evaluation.refs.map((r) => r.refType))].sort()).toEqual([...refTypes].sort());
    });

    it("mints repository_pushed carrying the sha the REMOTE reported, not the local HEAD", async () => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
      const pushed = evaluation.refs.find((r) => r.refType === "repository_pushed")!;
      const remoteFact = (DELIVERED.repos as Array<{ pushedRefs: Array<Record<string, string>> }>)[0]
        .pushedRefs[0];
      expect(pushed.refId).toContain(remoteFact.ref);
      expect(pushed.label).toContain(remoteFact.commit.slice(0, 7));
      // The observation MECHANISM is carried into the founder-visible label: a reader must
      // be able to tell a remote-confirmed fact from an inferred one.
      expect(pushed.label).toContain(remoteFact.verifiedBy);
    });

    it("never mints commit_created for a commit the remote did not confirm", async () => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
      const trusted = evaluation.refs.filter((r) => r.refType === "commit_created").map((r) => r.refId);
      const remoteSha = (DELIVERED.repos as Array<{ pushedRefs: Array<{ commit: string }> }>)[0]
        .pushedRefs[0].commit;
      // The empty commit shares the run but not the remote's confirmation.
      expect(trusted).toEqual([remoteSha]);
    });

    it("labels an unpushed commit as local-only, never in the same words as a delivered one", async () => {
      const stored = await storeAndReadResultJson(FIXTURE.scenarios.committedNotPushed);
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
      // The briefing renders every verified-tier label to the founder as "Platform fact:".
      // An unchanged label would describe a dead commit exactly like a shipped one.
      expect(evaluation.refs[0].label).toContain("never reached the remote");
    });

    it("never puts worker-authored commit prose in a founder-facing label", async () => {
      const stored = await storeAndReadResultJson(DELIVERED);
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: stored });
      const subjects = (DELIVERED.repos as Array<{ newCommits: Array<{ subject: string }> }>)[0]
        .newCommits.map((c) => c.subject);
      // Commit subjects are model-authored free text; labels are rendered as "Platform
      // fact". Carrying prose there is both an unearned trust label and an injection channel.
      for (const ref of evaluation.refs) {
        for (const subject of subjects) expect(ref.label).not.toContain(subject);
      }
    });

    it("reads a run that reported no receipt as no evidence, never as nothing delivered", async () => {
      const evaluation = evaluateRepositoryDeliveryReceipt({ resultJson: {} });
      expect(evaluation.status).toBe("not_delivered");
      expect(evaluation.reason).toBe("receipt_missing");
      expect(evaluation.refs).toEqual([]);
    });
  });

  describe("HOP 9: the accept gate opens ONLY on remote-confirmed delivery", () => {
    it.each(SCENARIOS)(
      "$name: founder accept -> task closes: $gateOpens ($because)",
      async ({ name, gateOpens }) => {
        const seeded = await finalizeRunWithReceipt(name);
        const issue = await founderAccepts(seeded);
        // The DURABLE outcome is the contract. Wording is the model's; status is ours.
        expect(issue.status).toBe(gateOpens ? "done" : "in_review");
        if (gateOpens) {
          expect(issue.assigneeUserId).toBeNull();
        }
      },
      30_000,
    );

    it("tells the founder delivery is unverified rather than manufacturing completion", async () => {
      const seeded = await finalizeRunWithReceipt("committedNotPushed");
      await founderAccepts(seeded);
      const comments = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, seeded.issueId));
      expect(comments.some((c) => /Delivery is still unverified/i.test(c.body ?? ""))).toBe(true);
      expect(comments.some((c) => /delivery is verified/i.test(c.body ?? ""))).toBe(false);
    });

    it("persists the evidence rows even when the gate stays shut", async () => {
      // Fail-closed must not mean fact-free: the commit really happened and the record
      // must say so, under a refType the gate does not trust.
      const seeded = await finalizeRunWithReceipt("committedNotPushed");
      const record = await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.id, seeded.recordId))
        .then((r) => r[0]!);
      const evidence = (record.evidence ?? []) as Array<Record<string, unknown>>;
      expect(evidence.some((e) => e.refType === "commit_observed_unpushed")).toBe(true);
      expect(evidence.some((e) => e.refType === "repository_pushed")).toBe(false);
      expect(evidence.some((e) => e.refType === "commit_created")).toBe(false);
    });

    it("a replayed finalization does not duplicate evidence rows", async () => {
      // Run finalization is re-entrant; the evaluator is deterministic, so a replay must
      // reproduce the same rows rather than stack them.
      const seeded = await finalizeRunWithReceipt("delivered");
      const before = await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.id, seeded.recordId))
        .then((r) => ((r[0]!.evidence ?? []) as unknown[]).length);
      for (const ref of seeded.evaluation.refs) {
        await seeded.commitments.appendEvidence(
          seeded.recordId,
          { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
          { dedupe: true },
        );
      }
      const after = await db
        .select()
        .from(commitmentRecords)
        .where(eq(commitmentRecords.id, seeded.recordId))
        .then((r) => ((r[0]!.evidence ?? []) as unknown[]).length);
      expect(after).toBe(before);
    });

    it("the gate is shut before finalization writes any evidence", async () => {
      // Proves the "done" results below are earned by the evidence this lane writes, not by
      // some unrelated property of the seeded issue.
      const seeded = await seedDelegatedReview();
      const issue = await founderAccepts({ ...seeded, evaluation: { refs: [] } } as never);
      expect(issue.status).toBe("in_review");
    });
  });
});
