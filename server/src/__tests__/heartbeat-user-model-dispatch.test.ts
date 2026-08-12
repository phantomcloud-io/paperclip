/**
 * S5 production-wiring proof: the ONE dispatch call site, not the builder.
 *
 * user-model-dispatch-context.test.ts proves the selection seam and calls
 * buildPaperclipTaskMarkdown directly with a hand-passed userModelMarkdown, so
 * it cannot tell whether heartbeat's executeRun actually forwards the compiled
 * block. This suite drives the real assembly: heartbeat.wakeup -> executeRun ->
 * loadUserModelMarkdownForDispatch -> buildPaperclipTaskMarkdown -> the context
 * the adapter receives and the row persisted in heartbeat_runs.contextSnapshot.
 *
 * Deleting `userModelMarkdown,` from the buildPaperclipTaskMarkdown call in
 * services/heartbeat.ts fails "delivers the compiled user model to the
 * dispatched adapter and the persisted run snapshot" here.
 *
 * Only the adapter process boundary is faked (the run must not spawn a real
 * agent). Everything from the wake through the selection seam, the audience
 * derivation, the receipt write, the renderer, and the markdown assembly is
 * real, against a real database.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companySkills,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  projectCompanyGrants,
  projects,
  userModelItems,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

type AdapterInvocation = { runId: string; context: Record<string, unknown> };

const adapterInvocations = vi.hoisted(() => [] as AdapterInvocation[]);
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (input: { runId: string; context: Record<string, unknown> }) => {
    // Snapshot the context: executeRun keeps mutating the same object after
    // the adapter returns, so a live reference would not prove what was sent.
    // Keyed by runId because a finished run can leave a follow-up wake behind;
    // every assertion below reads the invocation for its own run.
    adapterInvocations.push({ runId: input.runId, context: { ...input.context } });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "User-model dispatch wiring test run.",
      provider: "test",
      model: "test-model",
    };
  }),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres user-model dispatch wiring tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const USER_MODEL_HEADING = "## What is known about this user (approved)";
const STATEMENT = "Commits fastest against hard external deadlines";
const IMPLICATION = "Propose a concrete date when planning work";

describeEmbeddedPostgres("heartbeat dispatch user-model wiring", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-user-model-dispatch-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    adapterInvocations.length = 0;
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // executeRun keeps writing (runtime state, run events) after the run row
    // reaches a terminal status, so "no running rows" alone is not quiescence:
    // deleting agents too early produces FK teardown errors unrelated to the
    // assertions. Require several consecutive idle polls before truncating.
    let idlePolls = 0;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const activeRuns = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.status, "running"));
      if (activeRuns.length === 0) {
        idlePolls += 1;
        if (idlePolls >= 8) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await db.delete(heartbeatRunEvents);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(userModelItems);
    await db.delete(projectCompanyGrants);
    await db.delete(projects);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function waitForRun(runId: string) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const run = await db
        .select()
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .then((rows) => rows[0] ?? null);
  }

  /**
   * Seed a company whose only active human member is the issue creator, one
   * approved (active) insight for that subject, and an agent assigned the
   * issue. Extra active humans are added by the caller when the multi-human
   * refusal is what is being proven.
   *
   * `identityOnIssue: "none"` writes the issue with NULL createdByUserId AND
   * NULL responsibleUserId, so the dispatch subject can only be resolved from
   * what executeRun's responsibleUserId backfill wrote onto issueContext. That
   * is the ordering invariant the third test pins.
   */
  async function seedSoleHumanDispatch(
    options: { identityOnIssue?: "creator" | "none"; withProject?: boolean } = {},
  ) {
    const identityOnIssue = options.identityOnIssue ?? "creator";
    const projectId = options.withProject ? randomUUID() : null;
    const companyId = randomUUID();
    const subjectUserId = `subject-${randomUUID()}`;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const insightId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `U${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: subjectUserId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: subjectUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    if (projectId) {
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Shared Project",
        status: "active",
      });
    }
    await db.insert(issues).values({
      id: issueId,
      companyId,
      ...(projectId ? { projectId } : {}),
      title: "Ship the dispatch wiring",
      status: "todo",
      assigneeAgentId: agentId,
      ...(identityOnIssue === "creator"
        ? { createdByUserId: subjectUserId, responsibleUserId: subjectUserId }
        : { createdByUserId: null, responsibleUserId: null }),
    });
    await db.insert(userModelItems).values({
      id: insightId,
      companyId,
      userId: subjectUserId,
      kind: "insight",
      status: "active",
      payload: {
        statement: STATEMENT,
        category: "decision_pattern",
        temporalScope: "evolving",
        evidenceIds: ["obs-1"],
        implication: IMPLICATION,
        falsifier: "The pattern stops appearing",
        tier: "confirmed",
        firstObservedAt: "2026-08-01T00:00:00.000Z",
        approvedAt: "2026-08-02T00:00:00.000Z",
      },
    });

    return { companyId, subjectUserId, agentId, issueId, insightId, projectId };
  }

  async function dispatchIssue(agentId: string, issueId: string) {
    const run = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    });
    expect(run).not.toBeNull();
    const completed = await waitForRun(run!.id);
    expect(completed?.status).toBe("succeeded");
    const invocations = adapterInvocations.filter((entry) => entry.runId === run!.id);
    expect(invocations).toHaveLength(1);
    return { run: completed!, context: invocations[0]!.context };
  }

  async function readDispatchReceipt(companyId: string, userId: string) {
    const rows = await db
      .select()
      .from(userModelItems)
      .where(
        and(
          eq(userModelItems.companyId, companyId),
          eq(userModelItems.userId, userId),
          eq(userModelItems.kind, "receipt"),
        ),
      );
    return rows.map((row) => row.payload as Record<string, unknown>);
  }

  /**
   * Assert the dispatch receipts for a subject, without racing the follow-up
   * wake.
   *
   * A finished dispatch leaves a follow-up wake behind (see afterEach's drain
   * loop), and that wake compiles a selection of its own and writes a SECOND
   * receipt for the same subject. Receipt payloads carry taskHint but no runId,
   * so the read cannot be scoped to one run: asserting `toHaveLength(1)` is a
   * race that goes red whenever the follow-up lands before the read, which is a
   * matter of machine speed and DB contention, not of correctness. These are
   * the assertions guarding the privacy boundary this whole slice exists to
   * enforce, so they must not be the kind of test someone later relaxes or
   * mutes to get CI green.
   *
   * Asserting the shape of EVERY receipt is both race-proof and strictly
   * stronger than pinning the first one: every dispatch for this subject and
   * issue must reach the same audience verdict, so a follow-up or retry run
   * that compiled something different (a leak on a path the test never
   * explicitly drove) fails here too.
   */
  async function expectEveryDispatchReceipt(
    companyId: string,
    userId: string,
    shape: Record<string, unknown>,
  ) {
    const receipts = await readDispatchReceipt(companyId, userId);
    expect(receipts.length).toBeGreaterThanOrEqual(1);
    for (const receipt of receipts) expect(receipt).toMatchObject(shape);
    return receipts;
  }

  it("delivers the compiled user model to the dispatched adapter and the persisted run snapshot", async () => {
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch();

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    // 1. What the dispatched runtime actually received.
    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).toContain(`- ${STATEMENT} How to act: ${IMPLICATION}`);
    // Assembled into the ONE task-context block, before the assignment footer.
    expect((adapterTaskMarkdown as string).indexOf(USER_MODEL_HEADING)).toBeLessThan(
      (adapterTaskMarkdown as string).indexOf("Use this task context as the current assignment."),
    );

    // 2. The company-readable surface the v1 audience rule is reasoning about.
    const persistedContext = completed.contextSnapshot as Record<string, unknown>;
    expect(persistedContext.paperclipTaskMarkdown).toBe(adapterTaskMarkdown);

    // 3. The receipt the real call site produced (subject, audience, taskHint).
    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      surface: "dispatch",
      includedIds: [insightId],
      omissions: [],
      context: { dispatchAudience: "sole_human_subject", taskHint: issueId },
    });
  }, 30_000);

  it("resolves the dispatch subject from the responsibleUserId backfill, so the call site cannot move above it", async () => {
    // ORDERING INVARIANT. executeRun backfills issues.responsibleUserId (and
    // the in-memory issueContext) from the run's resolved responsible user
    // BEFORE it assembles the task markdown. The S5 call site reads
    // issueContext.responsibleUserId as its subject fallback, so it is only
    // correct downstream of that backfill.
    //
    // This issue carries NEITHER identity field on the row: with the current
    // order the backfill supplies the subject and the model compiles; move the
    // loadUserModelMarkdownForDispatch call above the backfill (or make the
    // backfill a no-op) and the subject resolves to null, dispatch refuses
    // "subject_unresolved", and every assertion below fails. Nothing else in
    // the suite notices that move, which is why this case exists.
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch({
      identityOnIssue: "none",
    });
    const seededIssue = await db
      .select({
        createdByUserId: issues.createdByUserId,
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    // Guard the premise: if either field were seeded, the subject could resolve
    // without the backfill and this test would prove nothing about ordering.
    expect(seededIssue).toMatchObject({ createdByUserId: null, responsibleUserId: null });

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    // The backfill ran, and it ran first.
    expect(completed.responsibleUserId).toBe(subjectUserId);
    const backfilledIssue = await db
      .select({ responsibleUserId: issues.responsibleUserId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(backfilledIssue?.responsibleUserId).toBe(subjectUserId);

    // Subject resolved from the backfilled value, so the model compiled.
    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).toContain(`- ${STATEMENT} How to act: ${IMPLICATION}`);

    // The receipt names the person the backfill supplied, not a guess.
    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      surface: "dispatch",
      includedIds: [insightId],
      context: { dispatchAudience: "sole_human_subject", taskHint: issueId },
    });
  }, 30_000);

  it("compiles nothing into the dispatched task when a second active human joins the company", async () => {
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: `coworker-${randomUUID()}`,
      membershipRole: "member",
      status: "active",
    });

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    // The task block still assembles; only the person context is withheld.
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain("Ship the dispatch wiring");
    expect(adapterTaskMarkdown as string).not.toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).not.toContain(STATEMENT);

    const persistedContext = completed.contextSnapshot as Record<string, unknown>;
    expect(persistedContext.paperclipTaskMarkdown as string).not.toContain(STATEMENT);

    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      surface: "dispatch",
      includedIds: [],
      omissions: [{ id: insightId, rule: "multi_human_company" }],
      context: { dispatchAudience: "multi_human_company", taskHint: issueId },
    });
  }, 30_000);

  it("compiles nothing when the issue's project is shared with another company", async () => {
    // The reach the company-membership audience cannot see: an active
    // project_company_grants row lets a user in ANOTHER company read this
    // issue's comments, documents and approvals with no membership here
    // (routes/issues.ts assertCompanyAccessOrProjectGrant). The compiled block
    // does not itself cross that line, but the agent output it shapes does.
    const { companyId, subjectUserId, agentId, issueId, insightId, projectId } =
      await seedSoleHumanDispatch({ withProject: true });
    const granteeCompanyId = randomUUID();
    await db.insert(companies).values({
      id: granteeCompanyId,
      name: "Collaborator Co",
      issuePrefix: `G${granteeCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projectCompanyGrants).values({
      projectId: projectId!,
      grantedToCompanyId: granteeCompanyId,
      userId: `outsider-${randomUUID()}`,
      role: "collaborator",
      status: "active",
    });

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain("Ship the dispatch wiring");
    expect(adapterTaskMarkdown as string).not.toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).not.toContain(STATEMENT);
    expect((completed.contextSnapshot as Record<string, unknown>).paperclipTaskMarkdown as string)
      .not.toContain(STATEMENT);

    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      surface: "dispatch",
      includedIds: [],
      omissions: [{ id: insightId, rule: "cross_company_grant" }],
      context: { dispatchAudience: "cross_company_grant", taskHint: issueId },
    });
  }, 30_000);

  it("still compiles for a project-bound issue when no grant shares the project", async () => {
    // Guards against the narrowing becoming a blanket refusal for every issue
    // that happens to sit in a project.
    const { companyId, subjectUserId, agentId, issueId, insightId, projectId } =
      await seedSoleHumanDispatch({ withProject: true });
    expect(projectId).toBeTruthy();

    const { context: adapterContext } = await dispatchIssue(agentId, issueId);

    expect(adapterContext.paperclipTaskMarkdown as string).toContain(USER_MODEL_HEADING);
    expect(adapterContext.paperclipTaskMarkdown as string).toContain(STATEMENT);

    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      includedIds: [insightId],
      context: { dispatchAudience: "sole_human_subject", taskHint: issueId },
    });
  }, 30_000);

  it("does not narrow when the only grant on the OWN company's project was revoked", async () => {
    // Scope note: seedSoleHumanDispatch creates the project inside the
    // subject's own company. Revoking the only grant genuinely returns reach to
    // that company here. It does NOT generalise to a project owned elsewhere:
    // see the foreign-owned case below, where revoke changes nothing.
    const { companyId, subjectUserId, agentId, issueId, insightId, projectId } =
      await seedSoleHumanDispatch({ withProject: true });
    const granteeCompanyId = randomUUID();
    await db.insert(companies).values({
      id: granteeCompanyId,
      name: "Former Collaborator Co",
      issuePrefix: `R${granteeCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projectCompanyGrants).values({
      projectId: projectId!,
      grantedToCompanyId: granteeCompanyId,
      userId: `outsider-${randomUUID()}`,
      role: "collaborator",
      status: "revoked",
      revokedAt: new Date(),
    });

    const { context: adapterContext } = await dispatchIssue(agentId, issueId);

    expect(adapterContext.paperclipTaskMarkdown as string).toContain(USER_MODEL_HEADING);
    expect(adapterContext.paperclipTaskMarkdown as string).toContain(STATEMENT);

    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      includedIds: [insightId],
      context: { dispatchAudience: "sole_human_subject" },
    });
  }, 30_000);

  it("compiles nothing when the issue sits on another company's project, even after the grant is revoked", async () => {
    // The fail-open that grant-row checking alone left open. services/issues.ts
    // lets company A create issues on company B's project while A holds a
    // grant, so issues.companyId = A with a B-owned projectId is a normal
    // state. B then reads every issue on its own project through an ownership
    // branch with NO grant predicate, and the lean revoke policy lets in-flight
    // issues keep running, so revoking A's grant does not take B's read away.
    // Checking only grant rows would see one "revoked" row, report no reach,
    // and open the compile while B still reads everything the agent writes.
    const { companyId, subjectUserId, agentId, issueId, insightId } = await seedSoleHumanDispatch();
    const owningCompanyId = randomUUID();
    const foreignProjectId = randomUUID();
    await db.insert(companies).values({
      id: owningCompanyId,
      name: "Project Owner Co",
      issuePrefix: `O${owningCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projects).values({
      id: foreignProjectId,
      companyId: owningCompanyId,
      name: "Owner's Project",
      status: "active",
    });
    // The grant that once permitted this issue, now revoked. The subject's
    // company keeps the in-flight issue; the owner keeps the read.
    await db.insert(projectCompanyGrants).values({
      projectId: foreignProjectId,
      grantedToCompanyId: companyId,
      userId: subjectUserId,
      role: "collaborator",
      status: "revoked",
      revokedAt: new Date(),
    });
    // in_progress on purpose, and the reason is not the one it first looks
    // like. Seeding this as `todo` does NOT quietly pass: the lean revoke
    // policy blocks STARTING work on a revoked project, so the first run fails
    // and the fixture goes red at the status assertion, under both pre-fix and
    // post-fix code. It is a false RED, useless either way.
    //
    // The leak window is also wider than "the continuation the lean policy
    // permits". A blocked `todo` wake still gets a retry run, and that retry
    // DOES reach the selection seam; against pre-fix code it compiles
    // sole_human_subject on the foreign project. So the seam is reachable from
    // both paths, and the fix refuses on both. This fixture drives the
    // in-flight continuation because it is the one that reaches dispatch
    // deterministically, on a run whose success the test can assert.
    await db
      .update(issues)
      .set({ projectId: foreignProjectId, status: "in_progress", updatedAt: new Date() })
      .where(eq(issues.id, issueId));

    const { run: completed, context: adapterContext } = await dispatchIssue(agentId, issueId);

    const adapterTaskMarkdown = adapterContext.paperclipTaskMarkdown;
    expect(typeof adapterTaskMarkdown).toBe("string");
    expect(adapterTaskMarkdown as string).toContain("Ship the dispatch wiring");
    expect(adapterTaskMarkdown as string).not.toContain(USER_MODEL_HEADING);
    expect(adapterTaskMarkdown as string).not.toContain(STATEMENT);
    expect((completed.contextSnapshot as Record<string, unknown>).paperclipTaskMarkdown as string)
      .not.toContain(STATEMENT);

    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      surface: "dispatch",
      includedIds: [],
      omissions: [{ id: insightId, rule: "cross_company_project" }],
      context: { dispatchAudience: "cross_company_project", taskHint: issueId },
    });
  }, 30_000);

  it("names the company refusal, not the grant refusal, when both would refuse", async () => {
    // Pins the precedence between the two reach checks. Inverting the order so
    // project reach outranks the company audience passes every other case in
    // the suite, because no other fixture combines a company-level refusal with
    // a shared project.
    const { companyId, subjectUserId, agentId, issueId, insightId, projectId } =
      await seedSoleHumanDispatch({ withProject: true });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: `coworker-${randomUUID()}`,
      membershipRole: "member",
      status: "active",
    });
    const granteeCompanyId = randomUUID();
    await db.insert(companies).values({
      id: granteeCompanyId,
      name: "Collaborator Co",
      issuePrefix: `C${granteeCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projectCompanyGrants).values({
      projectId: projectId!,
      grantedToCompanyId: granteeCompanyId,
      userId: `outsider-${randomUUID()}`,
      role: "collaborator",
      status: "active",
    });

    const { context: adapterContext } = await dispatchIssue(agentId, issueId);

    expect(adapterContext.paperclipTaskMarkdown as string).not.toContain(STATEMENT);
    await expectEveryDispatchReceipt(companyId, subjectUserId, {
      omissions: [{ id: insightId, rule: "multi_human_company" }],
      context: { dispatchAudience: "multi_human_company" },
    });
  }, 30_000);
});
