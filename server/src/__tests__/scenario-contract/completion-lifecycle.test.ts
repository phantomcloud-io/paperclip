/**
 * Scenario Contract Suite — completion lifecycle and upward propagation.
 *
 * PERMANENT acceptance tests for the ONE question the founder asks of a task:
 * *did it actually ship, and does the rest of the system know?* They run the
 * REAL issue-thread-interaction accept path, the REAL commitment-record spine,
 * the REAL repository-delivery evaluator and the REAL Proxy-facing company-state
 * projection against REAL embedded-Postgres rows. Only the model transports are
 * faked (the room seed imports the conference-rooms route).
 *
 * The doctrine under test (founder ruling B, 2026-08-10):
 *
 *   Runtime success is NOT task success. A run that finished is not work that
 *   was delivered. Founder acceptance AUTHORIZES a transition; it never
 *   MANUFACTURES one. A task may reach `done` only when trusted delivery
 *   evidence is on the record — and when it does, that fact must propagate
 *   upward into the state Proxy reads, not stop at the issues table.
 *
 * The negatives are the point. A commit that never left the workspace is
 * deleted with the workspace seconds later; closing a task on it tells the
 * founder that unrecoverable work shipped. Every "must NOT close" case here was
 * mutation-tested against the production gate.
 *
 * Sibling case, deliberately NOT duplicated here: the positive
 * '"reviewed" (with verified delivery) → task transitions to done' lives in
 * founder-transcripts.test.ts, which owns the founder-utterance framing.
 * This file owns the gate, the exactly-once guarantees, and the propagation.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  agents,
  agentWakeupRequests,
  commitmentRecords,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  issueThreadInteractions,
  roomMessages,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../helpers/embedded-postgres.js";
import { resolveEmbeddedPostgresDescribe } from "../helpers/embedded-postgres-gate.js";
import {
  enableConferenceRooms,
  getAgentByName,
  listWakeRequests,
  seedScenarioCompany,
  type Db,
} from "./harness.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const describeEmbeddedPostgres = await resolveEmbeddedPostgresDescribe(
  "completion-lifecycle contract suite",
);

// Only the model/transport seams are faked. Heartbeat wakeup is REAL so parent /
// dependent propagation asserts durable agentWakeupRequests rows (Lane D #17).
const mockStreamLlm = vi.hoisted(() => vi.fn());
const mockStreamViaPhantom = vi.hoisted(() => vi.fn());
const mockResolvePhantomRouting = vi.hoisted(() => vi.fn());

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

const WORK_TITLE =
  "Look into why the organization view doesn’t refresh after new agents are created";

// A real repository-delivery receipt, the shape Phantom writes onto
// heartbeat_runs.result_json. The evaluator (Lane A's, read-only here) turns
// this into the evidence refs the accept gate reads.
const DELIVERED_COMMIT = "1d78e06936656b31ec72e2b5230247f02bef6671";
const PINNED_BASE = "53ca84fed6960d05df8dc3ad79ff502107db371c";

function deliveryReceipt(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    repos: [
      {
        name: "paperclip",
        url: "https://github.com/Org/paperclip",
        baseCommit: PINNED_BASE,
        headCommit: DELIVERED_COMMIT,
        newCommits: [
          {
            sha: DELIVERED_COMMIT,
            subject: "fix(ui): refresh org after agent creation",
            authorName: "Shirley Nguyen",
            authorEmail: "dev@phantomagent.io",
            committedAt: "2026-08-11T18:19:01Z",
            filesChanged: 1,
          },
        ],
        workingTreeDirty: false,
        localBranches: ["fix/org-refresh-after-agent-creation"],
        pushedRefs: [
          {
            remote: "https://github.com/Org/paperclip",
            ref: "refs/heads/fix/org-refresh-after-agent-creation",
            commit: DELIVERED_COMMIT,
            previousCommit: PINNED_BASE,
            verifiedBy: "ls-remote",
          },
        ],
        observationStatus: "observed",
        observationFailureReason: null,
        ...overrides,
      },
    ],
  };
}

describeEmbeddedPostgres(
  "scenario contract: completion lifecycle (real accept path, durable outcomes)",
  () => {
    let db!: Db;
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-completion-lifecycle-");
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
    });

    /**
     * The state of the world the founder actually clicks "Reviewed" in, built
     * through PRODUCTION primitives, not hand-written rows:
     *
     *   the worker's run finished → the delegated-run finalizer parked the task
     *   on the founder (`in_review`, no agent assignee), raised ONE review
     *   notice through issueThreadInteractionService.create keyed
     *   `delegated-run-review:<runId>`, and drove the commitment record to
     *   completionState `work_completed` / deliveryState `delivery_pending`.
     *
     * What it deliberately does NOT do is append delivery evidence: each case
     * decides what the record says about shipping, because that is the gate.
     */
    async function seedFinishedRunAwaitingReview(
      label: string,
      opts: { issuePrefix: string },
    ) {
      const { company, room, userId } = await seedScenarioCompany(db, label, {
        issuePrefix: opts.issuePrefix,
      });
      const shirley = await getAgentByName(db, company.id, "ShirleyNguyen");
      // Production shape after the finalizer's handoff_to_human: the agent is
      // finished and cannot report, so ownership moved to the human.
      const issue = await db
        .insert(issues)
        .values({
          companyId: company.id,
          identifier: `${opts.issuePrefix}-241`,
          title: WORK_TITLE,
          status: "in_review",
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
          authorUserId: userId,
          body: "have the engineering team look into it",
        })
        .returning()
        .then((rows) => rows[0]!);
      const run = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: shirley.id,
          invocationSource: "assignment",
          status: "succeeded",
          contextSnapshot: { issueId: issue.id },
          resultJson: { summary: "Found the stale cache path." },
        })
        .returning()
        .then((rows) => rows[0]!);

      const { commitmentRecordService } = await import("../../services/commitment-records.js");
      const commitments = commitmentRecordService(db);
      const record = await commitments.create({
        companyId: company.id,
        kind: "delegation",
        idempotencyKey: `completion-lifecycle:${issue.id}`,
        originRoomId: room.id,
        originMessageId: origin.id,
        requestExcerpt: "have the engineering team look into it",
        requestedAt: new Date(),
        executorAgentId: shirley.id,
      });
      await commitments.linkIssue(record.id, issue.id, shirley.id);
      await commitments.transitionCompletion(record.id, "work_created", {
        refType: "issue",
        refId: issue.id,
        tier: "verified_result",
        label: issue.identifier ?? "task",
      });
      await commitments.transitionCompletion(record.id, "executing", {
        refType: "heartbeat_run",
        refId: run.id,
        tier: "verified_result",
        label: "worker run",
      });
      // The worker's own summary: a CLAIM, at unverified tier. This is what
      // "the run succeeded" is worth, and it must never open the gate.
      await commitments.transitionCompletion(record.id, "work_completed", {
        refType: "heartbeat_run_output",
        refId: run.id,
        tier: "unverified_worker_claim",
        label: "found the stale cache path",
      });

      const { issueThreadInteractionService } = await import(
        "../../services/issue-thread-interactions.js"
      );
      const interactions = issueThreadInteractionService(db);
      const reviewInput = {
        kind: "request_confirmation" as const,
        idempotencyKey: `delegated-run-review:${run.id}`,
        sourceRunId: run.id,
        title: "Worker run finished: review outcome",
        summary: "Found the stale cache path.",
        continuationPolicy: "none" as const,
        payload: {
          version: 1 as const,
          prompt: "Review the run summary and confirm the outcome.",
          acceptLabel: "Reviewed",
          rejectLabel: "Needs more work",
          allowDeclineReason: true,
        },
      };
      const review = await interactions.create(
        { id: issue.id, companyId: company.id },
        reviewInput,
        {},
      );
      await commitments.appendInteraction(record.id, review.id);
      await commitments.transitionDelivery(record.id, "delivery_pending", {
        refType: "issue_thread_interaction",
        refId: review.id,
      });

      return {
        company,
        room,
        founderUserId: userId,
        shirley,
        issue,
        run,
        record,
        review,
        reviewInput,
        commitments,
        interactions,
      };
    }

    /** The founder clicks "Reviewed" on the review card. The real accept path. */
    async function clickReviewed(
      seed: Awaited<ReturnType<typeof seedFinishedRunAwaitingReview>>,
      actorUserId?: string,
    ) {
      return seed.interactions.acceptInteraction(
        { id: seed.issue.id, companyId: seed.company.id, projectId: null, goalId: null },
        seed.review.id,
        {},
        { userId: actorUserId ?? seed.founderUserId },
      );
    }

    async function readIssue(issueId: string) {
      return db
        .select()
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]!);
    }

    /** Stop adapter runs real enqueueWakeup may have claimed, so teardown stays quiet. */
    async function cancelOpenHeartbeatRuns(companyId: string) {
      await db
        .update(heartbeatRuns)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, ["queued", "claimed", "running"]),
          ),
        );
    }

    async function readInteraction(interactionId: string) {
      return db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0]!);
    }

    /** The state PROXY reads about the company — the upward-facing projection. */
    async function proxyCompanyState(companyId: string) {
      const { companyStateService } = await import("../../services/company-state.js");
      return companyStateService(db).snapshot(companyId);
    }

    // -----------------------------------------------------------------------
    // 13. NO TRUSTED DELIVERY → the task CANNOT become Done.
    //     The most important contract in this file: acceptance authorizes, it
    //     does not manufacture. Four ways delivery can be absent; all four must
    //     leave the task open.
    // -----------------------------------------------------------------------
    describe("no trusted delivery evidence ⇒ the task cannot reach done", () => {
      it("a commit that was NEVER PUSHED does not close the task (evidence from the real evaluator)", async () => {
        // The composed path: a REAL Phantom delivery receipt with commits and no
        // confirmed remote ref, judged by the REAL evaluator, whose refs are
        // appended to the commitment record exactly as the run finalizer does.
        // Nothing about the evidence is hand-chosen here.
        const seed = await seedFinishedRunAwaitingReview("unpushed", { issuePrefix: "UNP" });
        const { evaluateRepositoryDeliveryReceipt } = await import(
          "../../services/repository-delivery.js"
        );
        const evaluation = evaluateRepositoryDeliveryReceipt({
          resultJson: { repositoryDeliveryReceipt: deliveryReceipt({ pushedRefs: [] }) },
        });
        expect(evaluation.status).toBe("committed_not_pushed");
        for (const ref of evaluation.refs) {
          await seed.commitments.appendEvidence(
            seed.record.id,
            { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
            { dedupe: true },
          );
        }
        // The evidence IS on the record at verified tier — the platform really
        // did see this commit. Trust is decided by refType, not by tier alone.
        const recorded = await db
          .select()
          .from(commitmentRecords)
          .where(eq(commitmentRecords.id, seed.record.id))
          .then((rows) => rows[0]!);
        expect(
          ((recorded.evidence ?? []) as Array<{ refType: string }>).some(
            (ref) => ref.refType === "commit_observed_unpushed",
          ),
        ).toBe(true);

        const result = await clickReviewed(seed);

        // Durable outcome: the review is resolved, the WORK is not.
        expect(result.interaction.status).toBe("accepted");
        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("in_review");
        expect(after.completedAt).toBeNull();
        // Ownership cleanup, negative case: an unfinished task must still have
        // an owner. Clearing the founder here would strand it with nobody.
        expect(after.assigneeUserId).toBe(seed.founderUserId);
        // Proxy's own view must not claim completion either.
        const snapshot = await proxyCompanyState(seed.company.id);
        expect(snapshot.taskCounts.inReview).toBe(1);
        expect(snapshot.recentlyDoneIssues).toHaveLength(0);
      });

      it("an accepted review with NO delivery evidence at all does not close the task", async () => {
        // Approval WITHOUT delivery. The 2026-08-10 acceptance theater, exactly.
        const seed = await seedFinishedRunAwaitingReview("noevidence", { issuePrefix: "NOE" });
        const before = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));

        await clickReviewed(seed);

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("in_review");
        expect(after.completedAt).toBeNull();
        // Not silent: the founder gets a durable disposition receipt on the task
        // saying what acceptance did and did not do.
        const comments = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));
        expect(comments.length).toBeGreaterThan(before.length);
      });

      it("a trusted refType at an UNVERIFIED tier does not close the task", async () => {
        // A worker CLAIMING it pushed is not the platform OBSERVING a push. The
        // gate requires both halves; refType alone must not be enough.
        const seed = await seedFinishedRunAwaitingReview("wrongtier", { issuePrefix: "WTR" });
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "repository_pushed",
          refId: `${seed.issue.id}@refs/heads/claimed`,
          tier: "unverified_worker_claim",
          label: "the worker said it pushed",
        });

        await clickReviewed(seed);

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("in_review");
        expect(after.completedAt).toBeNull();
      });

      it("an unreadable / missing commitment record fails CLOSED", async () => {
        // No record ⇒ no proof ⇒ no done. Absence of evidence is never read as
        // absence of a problem.
        const seed = await seedFinishedRunAwaitingReview("norecord", { issuePrefix: "NRC" });
        await db.delete(commitmentRecords).where(eq(commitmentRecords.id, seed.record.id));

        await clickReviewed(seed);

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("in_review");
        expect(after.completedAt).toBeNull();
      });
    });

    // -----------------------------------------------------------------------
    // 14. The review appears EXACTLY ONCE — on finalizer retry and on a
    //     concurrent double-fire. Two review cards for one run means the
    //     founder approves the same work twice, or approves a stale copy.
    // -----------------------------------------------------------------------
    describe("the review notice appears exactly once", () => {
      it("a finalizer RETRY re-uses the existing review card instead of raising a second one", async () => {
        const seed = await seedFinishedRunAwaitingReview("reviewonce", { issuePrefix: "RVO" });
        // The finalizer is re-entrant: the same run finalizing twice replays the
        // identical create call, keyed `delegated-run-review:<runId>`.
        const replay = await seed.interactions.create(
          { id: seed.issue.id, companyId: seed.company.id },
          seed.reviewInput,
          {},
        );
        expect(replay.id).toBe(seed.review.id);

        const rows = await db
          .select()
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.issueId, seed.issue.id),
              eq(issueThreadInteractions.idempotencyKey, `delegated-run-review:${seed.run.id}`),
            ),
          );
        expect(rows).toHaveLength(1);
      });

      it("a CONCURRENT double-fire still leaves exactly one review card", async () => {
        // The pre-read dedupe cannot see an in-flight sibling; the unique index
        // is what actually holds. Both callers must get the same row back.
        const seed = await seedFinishedRunAwaitingReview("reviewrace", { issuePrefix: "RVR" });
        const [a, b] = await Promise.all([
          seed.interactions.create(
            { id: seed.issue.id, companyId: seed.company.id },
            seed.reviewInput,
            {},
          ),
          seed.interactions.create(
            { id: seed.issue.id, companyId: seed.company.id },
            seed.reviewInput,
            {},
          ),
        ]);
        expect(a.id).toBe(seed.review.id);
        expect(b.id).toBe(seed.review.id);

        const rows = await db
          .select()
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.issueId, seed.issue.id),
              eq(issueThreadInteractions.idempotencyKey, `delegated-run-review:${seed.run.id}`),
            ),
          );
        expect(rows).toHaveLength(1);
      });

      it("a RESUMED run raises its own review card, and does not disturb the first", async () => {
        // The counterpart guarantee: exactly-once is per RUN, not per issue. A
        // rerun that finishes owes the founder a fresh decision — silently
        // reusing the old card would ask them to approve work they never saw.
        const seed = await seedFinishedRunAwaitingReview("rerunreview", { issuePrefix: "RRV" });
        const secondRun = await db
          .insert(heartbeatRuns)
          .values({
            companyId: seed.company.id,
            agentId: seed.shirley.id,
            invocationSource: "assignment",
            status: "succeeded",
            contextSnapshot: { issueId: seed.issue.id },
            resultJson: { summary: "Second pass." },
          })
          .returning()
          .then((rows) => rows[0]!);

        const second = await seed.interactions.create(
          { id: seed.issue.id, companyId: seed.company.id },
          {
            ...seed.reviewInput,
            idempotencyKey: `delegated-run-review:${secondRun.id}`,
            sourceRunId: secondRun.id,
          },
          {},
        );
        expect(second.id).not.toBe(seed.review.id);

        const rows = await db
          .select()
          .from(issueThreadInteractions)
          .where(eq(issueThreadInteractions.issueId, seed.issue.id));
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((row) => row.idempotencyKey))).toEqual(
          new Set([
            `delegated-run-review:${seed.run.id}`,
            `delegated-run-review:${secondRun.id}`,
          ]),
        );
      });
    });

    // -----------------------------------------------------------------------
    // 15. The approval is DURABLY RECORDED — who approved, when, and with what
    //     outcome — and it is recorded exactly once, whatever the gate decides
    //     about delivery.
    // -----------------------------------------------------------------------
    describe("the founder's approval is durably recorded", () => {
      it("records the approver, the time and the outcome on the interaction row", async () => {
        const seed = await seedFinishedRunAwaitingReview("approval", { issuePrefix: "APR" });
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "repository_pushed",
          refId: `${seed.issue.id}@refs/heads/ship`,
          tier: "verified_result",
          label: "confirmed by ls-remote",
        });

        const before = new Date();
        await clickReviewed(seed);

        const row = await readInteraction(seed.review.id);
        expect(row.status).toBe("accepted");
        expect(row.resolvedByUserId).toBe(seed.founderUserId);
        expect(row.resolvedByAgentId).toBeNull();
        expect(row.resolvedAt).not.toBeNull();
        expect(row.resolvedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
        expect(row.result).toMatchObject({ outcome: "accepted" });
      });

      it("records the approval even when the delivery gate keeps the task open", async () => {
        // The founder DID review. That fact is theirs and must survive
        // independently of what the gate decided about shipping — otherwise a
        // failed gate silently discards a human decision.
        const seed = await seedFinishedRunAwaitingReview("approvalgated", { issuePrefix: "APG" });

        await clickReviewed(seed);

        const row = await readInteraction(seed.review.id);
        expect(row.status).toBe("accepted");
        expect(row.resolvedByUserId).toBe(seed.founderUserId);
        expect(row.resolvedAt).not.toBeNull();
        expect((await readIssue(seed.issue.id)).status).toBe("in_review");
      });

      it("cannot be approved twice: the second click is refused and the first approver stands", async () => {
        const seed = await seedFinishedRunAwaitingReview("doubleapprove", { issuePrefix: "DBL" });
        const secondFounder = `user-${randomUUID()}`;

        await clickReviewed(seed);
        await expect(clickReviewed(seed, secondFounder)).rejects.toMatchObject({
          status: 409,
        });

        const row = await readInteraction(seed.review.id);
        expect(row.resolvedByUserId).toBe(seed.founderUserId);
        expect(row.status).toBe("accepted");
      });
    });

    // -----------------------------------------------------------------------
    // 17. DONE PROPAGATES UPWARD. A task that closes in the issues table and
    //     nowhere else is invisible: Proxy keeps counting it as open work and
    //     keeps speaking about it as unfinished.
    // -----------------------------------------------------------------------
    describe("done propagates into the state Proxy reads", () => {
      it("moves the work out of open counts and into recently-done, and clears ownership", async () => {
        const seed = await seedFinishedRunAwaitingReview("propagate", { issuePrefix: "PRP" });
        // Composed, not hand-seeded: a REAL delivered receipt through the REAL
        // evaluator produces the evidence that opens the gate.
        const { evaluateRepositoryDeliveryReceipt } = await import(
          "../../services/repository-delivery.js"
        );
        const evaluation = evaluateRepositoryDeliveryReceipt({
          resultJson: { repositoryDeliveryReceipt: deliveryReceipt() },
        });
        expect(evaluation.status).toBe("delivered");
        for (const ref of evaluation.refs) {
          await seed.commitments.appendEvidence(
            seed.record.id,
            { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
            { dedupe: true },
          );
        }

        const beforeSnapshot = await proxyCompanyState(seed.company.id);
        expect(beforeSnapshot.taskCounts.inReview).toBe(1);
        expect(beforeSnapshot.taskCounts.open).toBe(1);
        expect(
          beforeSnapshot.activeIssues.some((row) => row.identifier === seed.issue.identifier),
        ).toBe(true);
        expect(beforeSnapshot.recentlyDoneIssues).toHaveLength(0);

        await clickReviewed(seed);

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("done");
        // completedAt is the hinge: the upward projection selects recently-done
        // work by it, so a done row without it never surfaces anywhere.
        expect(after.completedAt).not.toBeNull();
        // Ownership cleanup: finished work belongs to nobody. Leaving it parked
        // on the founder keeps it in their queue forever.
        expect(after.assigneeUserId).toBeNull();
        expect(after.assigneeAgentId).toBeNull();

        const afterSnapshot = await proxyCompanyState(seed.company.id);
        expect(afterSnapshot.taskCounts.inReview).toBe(0);
        expect(afterSnapshot.taskCounts.open).toBe(0);
        expect(
          afterSnapshot.activeIssues.some((row) => row.identifier === seed.issue.identifier),
        ).toBe(false);
        expect(
          afterSnapshot.recentlyDoneIssues.some((row) => row.identifier === seed.issue.identifier),
        ).toBe(true);
      });

      it("propagates NOTHING upward when the delivery gate kept the task open", async () => {
        // The mirror image, and the one that protects the founder: an
        // unverified delivery must not reach Proxy's view as finished work.
        const seed = await seedFinishedRunAwaitingReview("nopropagate", { issuePrefix: "NPR" });

        await clickReviewed(seed);

        const snapshot = await proxyCompanyState(seed.company.id);
        expect(snapshot.taskCounts.inReview).toBe(1);
        expect(snapshot.taskCounts.open).toBe(1);
        expect(snapshot.recentlyDoneIssues).toHaveLength(0);
        expect(
          snapshot.activeIssues.some((row) => row.identifier === seed.issue.identifier),
        ).toBe(true);
      });

      it("wakes the manager holding the parent when its last child lands", async () => {
        // Upward propagation, the half that used to stop at the issues table: the
        // rollup wake lived in routes/issues.ts, so a task closed by the founder's
        // "Reviewed" click told nobody upstream. It now runs through the shared
        // completion-propagation service, from every caller that completes a task.
        const seed = await seedFinishedRunAwaitingReview("parentwake", { issuePrefix: "PWK" });
        const michael = await getAgentByName(db, seed.company.id, "MichaelDavis");
        const parent = await db
          .insert(issues)
          .values({
            companyId: seed.company.id,
            identifier: "PWK-100",
            title: "Ship the organization view fix",
            status: "in_progress",
            assigneeAgentId: michael.id,
          })
          .returning()
          .then((rows) => rows[0]!);
        await db.update(issues).set({ parentId: parent.id }).where(eq(issues.id, seed.issue.id));
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "delivery_verified",
          refId: seed.issue.id,
          tier: "verified_result",
          label: "shipped work product on the record",
        });

        await clickReviewed(seed);

        expect((await readIssue(seed.issue.id)).status).toBe("done");
        // Parent itself is NOT auto-closed: upward propagation wakes the manager
        // holding it. Auto-done would manufacture a different work object's
        // completion (ruling B). The durable signal is the wake row.
        expect((await readIssue(parent.id)).status).toBe("in_progress");
        const parentWakes = await listWakeRequests(db, {
          agentId: michael.id,
          reason: "issue_children_completed",
          companyId: seed.company.id,
        });
        expect(parentWakes).toHaveLength(1);
        // Real enqueueWakeup may claim the row immediately; skipped would mean
        // the accept path never durably notified the manager.
        expect(parentWakes[0]!.status).not.toBe("skipped");
        expect(parentWakes[0]!.source).toBe("automation");
        expect(parentWakes[0]!.payload).toMatchObject({
          issueId: parent.id,
          completedChildIssueId: seed.issue.id,
        });
        await cancelOpenHeartbeatRuns(seed.company.id);
      });

      it("wakes a blocked dependent when its last blocker lands", async () => {
        const seed = await seedFinishedRunAwaitingReview("dependentwake", { issuePrefix: "DEP" });
        const michael = await getAgentByName(db, seed.company.id, "MichaelDavis");
        const dependent = await db
          .insert(issues)
          .values({
            companyId: seed.company.id,
            identifier: "DEP-200",
            title: "Roll the fix out to the org view",
            status: "blocked",
            assigneeAgentId: michael.id,
          })
          .returning()
          .then((rows) => rows[0]!);
        await db.insert(issueRelations).values({
          companyId: seed.company.id,
          issueId: seed.issue.id,
          relatedIssueId: dependent.id,
          type: "blocks",
        });
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "delivery_verified",
          refId: seed.issue.id,
          tier: "verified_result",
          label: "shipped work product on the record",
        });

        await clickReviewed(seed);

        expect((await readIssue(seed.issue.id)).status).toBe("done");
        const dependentWakes = await listWakeRequests(db, {
          agentId: michael.id,
          reason: "issue_blockers_resolved",
          companyId: seed.company.id,
        });
        expect(dependentWakes).toHaveLength(1);
        expect(dependentWakes[0]!.status).not.toBe("skipped");
        expect(dependentWakes[0]!.payload).toMatchObject({
          issueId: dependent.id,
          resolvedBlockerIssueId: seed.issue.id,
        });
        // The wake carries the idempotency key the dependency lane keys on, so a
        // replay of the completion cannot run the dependent twice.
        expect(dependentWakes[0]!.idempotencyKey).toBe(
          `issue_blockers_resolved:${dependent.id}:${seed.issue.id}`,
        );
        await cancelOpenHeartbeatRuns(seed.company.id);
      });

      it("plans exactly one wake per upstream party, and suppresses one already queued", async () => {
        // The plan itself, against real rows and with NOTHING mocked: this is the
        // production function both the routes and the accept path call.
        const seed = await seedFinishedRunAwaitingReview("plan", { issuePrefix: "PLN" });
        const michael = await getAgentByName(db, seed.company.id, "MichaelDavis");
        const sophia = await getAgentByName(db, seed.company.id, "SophiaGarcia");
        const parent = await db
          .insert(issues)
          .values({
            companyId: seed.company.id,
            identifier: "PLN-100",
            title: "Ship it",
            status: "in_progress",
            assigneeAgentId: sophia.id,
          })
          .returning()
          .then((rows) => rows[0]!);
        const dependent = await db
          .insert(issues)
          .values({
            companyId: seed.company.id,
            identifier: "PLN-200",
            title: "Roll it out",
            status: "blocked",
            assigneeAgentId: michael.id,
          })
          .returning()
          .then((rows) => rows[0]!);
        await db.insert(issueRelations).values({
          companyId: seed.company.id,
          issueId: seed.issue.id,
          relatedIssueId: dependent.id,
          type: "blocks",
        });
        await db
          .update(issues)
          .set({ parentId: parent.id, status: "done", completedAt: new Date() })
          .where(eq(issues.id, seed.issue.id));

        const { collectIssueCompletionPropagationWakeups } = await import(
          "../../services/issue-completion-propagation.js"
        );
        const planned = await collectIssueCompletionPropagationWakeups(db, {
          issue: { id: seed.issue.id, companyId: seed.company.id, parentId: parent.id },
          becameDone: true,
          becameTerminal: true,
        });
        expect(planned.map((entry) => entry.agentId).sort()).toEqual(
          [michael.id, sophia.id].sort(),
        );

        // A wake already queued for this (dependent, blocker) pair is the same
        // event: the plan must not raise it twice.
        await db.insert(agentWakeupRequests).values({
          companyId: seed.company.id,
          agentId: michael.id,
          source: "automation",
          triggerDetail: "system",
          reason: "issue_blockers_resolved",
          status: "queued",
          idempotencyKey: `issue_blockers_resolved:${dependent.id}:${seed.issue.id}`,
          payload: { issueId: dependent.id },
        });
        const replanned = await collectIssueCompletionPropagationWakeups(db, {
          issue: { id: seed.issue.id, companyId: seed.company.id, parentId: parent.id },
          becameDone: true,
          becameTerminal: true,
        });
        expect(replanned.map((entry) => entry.agentId)).toEqual([sophia.id]);
      });

      it("closes the task when delivery is verified AFTER the review was accepted", async () => {
        // Ordering independence. The founder reviewed while delivery was
        // unverified (the gate correctly held), and the push is confirmed a minute
        // later. That used to strand shipped work in review with no card left to
        // click. Approval-then-evidence must now close exactly like
        // evidence-then-approval.
        const seed = await seedFinishedRunAwaitingReview("lateevidence", { issuePrefix: "LTE" });

        await clickReviewed(seed);
        expect((await readIssue(seed.issue.id)).status).toBe("in_review");
        const commentsBefore = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));

        // The push is confirmed, through the REAL evaluator.
        const { evaluateRepositoryDeliveryReceipt } = await import(
          "../../services/repository-delivery.js"
        );
        const evaluation = evaluateRepositoryDeliveryReceipt({
          resultJson: { repositoryDeliveryReceipt: deliveryReceipt() },
        });
        expect(evaluation.status).toBe("delivered");
        for (const ref of evaluation.refs) {
          await seed.commitments.appendEvidence(
            seed.record.id,
            { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
            { dedupe: true },
          );
        }

        // The seam the run finalizer calls when trusted evidence lands.
        await expect(
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
        ).resolves.toBe("closed");

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("done");
        expect(after.completedAt).not.toBeNull();
        expect(after.assigneeUserId).toBeNull();
        // The founder gets a receipt for the state change they did not trigger.
        const commentsAfter = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));
        expect(commentsAfter.length).toBe(commentsBefore.length + 1);
        // And it reaches Proxy's view, exactly like the in-order close.
        const snapshot = await proxyCompanyState(seed.company.id);
        expect(snapshot.taskCounts.open).toBe(0);
        expect(
          snapshot.recentlyDoneIssues.some((row) => row.identifier === seed.issue.identifier),
        ).toBe(true);

        // Idempotent: running it again closes nothing and says nothing.
        await expect(
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
        ).resolves.toBe("already_terminal");
        const commentsFinal = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));
        expect(commentsFinal.length).toBe(commentsAfter.length);
      });

      it("late evidence does NOT close a task whose review was never accepted", async () => {
        // Approval is a precondition, never inferred from evidence. Shipping code
        // is not the founder saying they accept it.
        const seed = await seedFinishedRunAwaitingReview("neverreviewed", { issuePrefix: "NVR" });
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "repository_pushed",
          refId: `${seed.issue.id}@refs/heads/ship`,
          tier: "verified_result",
          label: "confirmed by ls-remote",
        });

        await expect(
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
        ).resolves.toBe("no_accepted_review");
        expect((await readIssue(seed.issue.id)).status).toBe("in_review");
      });

      it("the settlement re-check applies the SAME gate: untrusted evidence closes nothing", async () => {
        const seed = await seedFinishedRunAwaitingReview("settleuntrusted", { issuePrefix: "STU" });
        await clickReviewed(seed);
        const { evaluateRepositoryDeliveryReceipt } = await import(
          "../../services/repository-delivery.js"
        );
        const evaluation = evaluateRepositoryDeliveryReceipt({
          resultJson: { repositoryDeliveryReceipt: deliveryReceipt({ pushedRefs: [] }) },
        });
        expect(evaluation.status).toBe("committed_not_pushed");
        for (const ref of evaluation.refs) {
          await seed.commitments.appendEvidence(
            seed.record.id,
            { refType: ref.refType, refId: ref.refId, tier: "verified_result", label: ref.label },
            { dedupe: true },
          );
        }

        await expect(
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
        ).resolves.toBe("delivery_unverified");
        expect((await readIssue(seed.issue.id)).status).toBe("in_review");
      });

      it("concurrent settlement closes the task once and posts one receipt", async () => {
        // Two evidence writers can land at the same instant; the CAS on the
        // accepted review row decides which one performs the closure.
        const seed = await seedFinishedRunAwaitingReview("settlerace", { issuePrefix: "STR" });
        await clickReviewed(seed);
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "repository_pushed",
          refId: `${seed.issue.id}@refs/heads/ship`,
          tier: "verified_result",
          label: "confirmed by ls-remote",
        });
        const commentsBefore = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));

        const outcomes = await Promise.all([
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
          seed.interactions.settleAcceptedReviewOnTrustedDelivery({
            id: seed.issue.id,
            companyId: seed.company.id,
          }),
        ]);
        expect(outcomes.filter((outcome) => outcome === "closed")).toHaveLength(1);
        expect((await readIssue(seed.issue.id)).status).toBe("done");
        const commentsAfter = await db
          .select()
          .from(issueComments)
          .where(eq(issueComments.issueId, seed.issue.id));
        expect(commentsAfter.length).toBe(commentsBefore.length + 1);
      });

      it("leaves the executing worker free: a closed task holds no agent assignment", async () => {
        // Assignment cleanup at the other end. The commitment record keeps the
        // executor (the briefing needs the name); the ISSUE must not, or the
        // worker looks busy on work that finished.
        const seed = await seedFinishedRunAwaitingReview("freeworker", { issuePrefix: "FRW" });
        await seed.commitments.appendEvidence(seed.record.id, {
          refType: "delivery_verified",
          refId: seed.issue.id,
          tier: "verified_result",
          label: "shipped work product on the record",
        });

        await clickReviewed(seed);

        const after = await readIssue(seed.issue.id);
        expect(after.status).toBe("done");
        expect(after.assigneeAgentId).toBeNull();
        const stillOwned = await db
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.companyId, seed.company.id),
              eq(issues.assigneeAgentId, seed.shirley.id),
            ),
          );
        expect(stillOwned).toHaveLength(0);
        // The record still knows WHO did it — provenance is not cleanup.
        const record = await db
          .select()
          .from(commitmentRecords)
          .where(eq(commitmentRecords.id, seed.record.id))
          .then((rows) => rows[0]!);
        expect(record.executorAgentId).toBe(seed.shirley.id);
        const executor = await db
          .select()
          .from(agents)
          .where(eq(agents.id, seed.shirley.id))
          .then((rows) => rows[0]!);
        expect(executor.id).toBe(seed.shirley.id);
      });
    });
  },
);
