import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentRuntimeState,
  agents,
  companies,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  executionWorkspaces,
  goals,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  instanceSettings,
  issueRelations,
  issueThreadInteractions,
  issues,
  projectWorkspaces,
  projects,
  rooms,
  roomMessages,
  commitmentRecords,
  sensitiveInteractionInputs,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import {
  issueThreadInteractionService,
  DELEGATED_RUN_REVIEW_CARD_TITLE,
  delegatedRunReviewCardPrompt,
} from "../services/issue-thread-interactions.js";
import { commitmentRecordService } from "../services/commitment-records.js";
import { sensitiveInteractionInputService } from "../services/sensitive-interaction-inputs.js";

describe("delegated-run review card copy (founder dogfood 2026-08-10)", () => {
  it("title distinguishes 'run ended' from 'work shipped' — never overclaims delivery", () => {
    expect(DELEGATED_RUN_REVIEW_CARD_TITLE).toBe("Worker run finished: review outcome");
    // Must not claim the WORK is finished/done/shipped/delivered (delivery is
    // frequently still unverified when this card is minted).
    expect(DELEGATED_RUN_REVIEW_CARD_TITLE).not.toMatch(/work (finished|done|shipped|delivered|complete)/i);
    // Em-dash policy (#266/#281): founder-facing copy uses a colon, not — or –.
    expect(DELEGATED_RUN_REVIEW_CARD_TITLE).not.toMatch(/[—–]/);
  });

  it("prompt says a RUN finished, not the work, and never names the backend", () => {
    const prompt = delegatedRunReviewCardPrompt("Shirley Nguyen");
    expect(prompt).toContain("Shirley Nguyen finished a run on this work");
    expect(prompt).toContain("Review the run summary and confirm the outcome.");
    expect(prompt).not.toMatch(/finished this work/i);
    expect(prompt).not.toMatch(/paperclip/i);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function seedActiveCompanyMember(
  db: ReturnType<typeof createDb>,
  companyId: string,
  userId: string,
) {
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "member",
  });
}

describeEmbeddedPostgres("issueThreadInteractionService", () => {
  let db!: ReturnType<typeof createDb>;
  let issuesSvc!: ReturnType<typeof issueService>;
  let interactionsSvc!: ReturnType<typeof issueThreadInteractionService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-thread-interactions-");
    db = createDb(tempDb.connectionString);
    issuesSvc = issueService(db);
    interactionsSvc = issueThreadInteractionService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(sensitiveInteractionInputs);
    await db.delete(issueThreadInteractions);
    await db.delete(issueComments);
    await db.delete(commitmentRecords);
    await db.delete(roomMessages);
    await db.delete(rooms);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueRelations);
    await db.delete(heartbeatRuns);
    await db.delete(workspaceOperations);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(goals);
    // FK: agent_runtime_state_agent_id_agents_id_fk
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function seedConfirmationIssue(title = "Comment supersede") {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title,
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
    });

    return { companyId, goalId, issueId };
  }

  async function seedDelegatedReview(opts: { withDelivery: boolean; ordinary?: boolean; withExecutor?: boolean; executorTerminated?: boolean }) {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const founderId = randomUUID();
    const executorAgentId = randomUUID();
    const sourceRunId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await seedActiveCompanyMember(db, companyId, founderId);
    await db.insert(goals).values({ id: goalId, companyId, title: "g", level: "task", status: "active" });
    if (opts.withExecutor) {
      await db.insert(agents).values({
        id: executorAgentId,
        companyId,
        name: "ShirleyNguyen",
        role: "engineer",
        status: opts.executorTerminated ? "terminated" : "idle",
        adapterType: "codex_phantom_agent",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values({
        id: sourceRunId,
        companyId,
        agentId: executorAgentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: {},
      });
    }
    // Finalizer state: in_review, owned by the founder-reviewer, no agent.
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Look into why the organization view doesn’t refresh",
      status: "in_review",
      priority: "medium",
      assigneeUserId: founderId,
      responsibleUserId: founderId,
    });
    if (opts.withDelivery) {
      const roomId = randomUUID();
      const msgId = randomUUID();
      await db.insert(rooms).values({ id: roomId, companyId, title: "Proxy", kind: "conference", status: "active", createdByUserId: founderId });
      await db.insert(roomMessages).values({ id: msgId, roomId, companyId, authorType: "user", authorUserId: founderId, body: "x" });
      const svc = commitmentRecordService(db);
      const rec = await svc.create({
        companyId,
        kind: "delegation",
        idempotencyKey: `adopt:${issueId}`,
        originRoomId: roomId,
        originMessageId: msgId,
        requestExcerpt: "x",
        requestedAt: new Date(),
      });
      await svc.linkIssue(rec.id, issueId, null);
      await svc.transitionCompletion(rec.id, "work_created", {
        refType: "issue", refId: issueId, tier: "verified_result", label: "VAN",
      });
      await svc.appendEvidence(rec.id, {
        refType: "repository_pushed", refId: randomUUID(), tier: "verified_result", label: "pushed abc123",
      });
    }
    const created = await interactionsSvc.create(
      { id: issueId, companyId },
      {
        kind: "request_confirmation",
        idempotencyKey: opts.ordinary ? `board-approve:${randomUUID()}` : `delegated-run-review:${randomUUID()}`,
        continuationPolicy: "none",
        title: "Worker run finished: review outcome",
        ...(opts.withExecutor ? { sourceRunId } : {}),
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
    return { companyId, issueId, founderId, executorAgentId, interactionId: created.id };
  }

  it("delegated-run review REJECT ('Needs more work') returns the task to its executor (todo + reassign)", async () => {
    const { companyId, issueId, founderId, executorAgentId, interactionId } = await seedDelegatedReview({ withDelivery: false, withExecutor: true });
    const result = await interactionsSvc.rejectInteraction(
      { id: issueId, companyId },
      interactionId,
      { kind: "request_confirmation", reason: "not done" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    expect(issue.status).toBe("todo");
    expect(issue.assigneeAgentId).toBe(executorAgentId);
    expect(issue.assigneeUserId).toBeNull();
    // The wake TARGET is returned so the caller re-dispatches the worker — the
    // reconciler skips a todo issue whose last run succeeded, so reassignment
    // alone is not dispatch (review #282). This is the missing proof.
    expect(result.continuationIssue).not.toBeNull();
    expect(result.continuationIssue?.assigneeAgentId).toBe(executorAgentId);
    expect(result.continuationIssue?.status).toBe("todo");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.some((c) => /Sent back for another cycle/i.test(c.body ?? ""))).toBe(true);
  });

  it("delegated-run review REJECT with a TERMINATED executor surfaces a who-should-continue decision, does not strand", async () => {
    const { companyId, issueId, founderId, interactionId } = await seedDelegatedReview({ withDelivery: false, withExecutor: true, executorTerminated: true });
    const result = await interactionsSvc.rejectInteraction(
      { id: issueId, companyId },
      interactionId,
      { kind: "request_confirmation", reason: "more" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    // Not reassigned to a dead worker; no wake target; stays founder-owned.
    expect(issue.assigneeAgentId).toBeNull();
    expect(result.continuationIssue).toBeNull();
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.some((c) => /who should pick it back up/i.test(c.body ?? ""))).toBe(true);
  });

  it("ORDINARY request_confirmation reject is unchanged (soft, no reassignment) — regression guard", async () => {
    const { companyId, issueId, founderId, interactionId } = await seedDelegatedReview({ withDelivery: false, ordinary: true, withExecutor: true });
    await interactionsSvc.rejectInteraction(
      { id: issueId, companyId },
      interactionId,
      { kind: "request_confirmation", reason: "no" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    expect(issue.status).toBe("in_review");
    expect(issue.assigneeUserId).toBe(founderId);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.length).toBe(0);
  }); 

  it("delegated-run review accept WITHOUT delivery evidence: review recorded, task stays non-terminal, founder told (ruling B fail-closed)", async () => {
    const { companyId, issueId, founderId, interactionId } = await seedDelegatedReview({ withDelivery: false });
    await interactionsSvc.acceptInteraction(
      { id: issueId, companyId, projectId: null, goalId: null },
      interactionId,
      { kind: "request_confirmation" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    // NOT done, and still non-terminal — acceptance did not manufacture completion.
    expect(issue.status).toBe("in_review");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.some((c) => /Delivery is still unverified/i.test(c.body ?? ""))).toBe(true);
    expect(comments.some((c) => /delivery is verified/i.test(c.body ?? ""))).toBe(false);
  });

  it("delegated-run review accept WITH verified delivery evidence: task moves to done, founder ownership clears", async () => {
    const { companyId, issueId, founderId, interactionId } = await seedDelegatedReview({ withDelivery: true });
    await interactionsSvc.acceptInteraction(
      { id: issueId, companyId, projectId: null, goalId: null },
      interactionId,
      { kind: "request_confirmation" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    expect(issue.status).toBe("done");
    expect(issue.assigneeUserId).toBeNull();
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.some((c) => /delivery is verified.*marked done/i.test(c.body ?? ""))).toBe(true);
  });

  it("an ORDINARY request_confirmation is unchanged (soft accept, no disposition comment) — regression guard", async () => {
    const { companyId, issueId, founderId, interactionId } = await seedDelegatedReview({ withDelivery: false, ordinary: true });
    await interactionsSvc.acceptInteraction(
      { id: issueId, companyId, projectId: null, goalId: null },
      interactionId,
      { kind: "request_confirmation" },
      { userId: founderId },
    );
    const issue = await db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0]!);
    expect(issue.status).toBe("in_review");
    expect(issue.assigneeUserId).toBe(founderId);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments.length).toBe(0);
  });

  it("accepts suggested tasks by creating a rooted issue tree under the current issue", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const assigneeAgentId = randomUUID();
    const responsibleUserId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Persist thread interactions",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: assigneeAgentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      requestDepth: 2,
      responsibleUserId,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "suggest_tasks",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        tasks: [
          {
            clientKey: "root",
            title: "Create the root follow-up",
            workMode: "planning",
            assigneeAgentId,
          },
          {
            clientKey: "child",
            parentClientKey: "root",
            title: "Create the nested follow-up",
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    expect(created.status).toBe("pending");

    const accepted = await interactionsSvc.acceptSuggestedTasks({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "local-board",
    });

    expect(accepted.interaction.kind).toBe("suggest_tasks");
    expect(accepted.interaction.status).toBe("accepted");
    expect(accepted.interaction.result).toMatchObject({
      version: 1,
      createdTasks: [
        expect.objectContaining({ clientKey: "root", parentIssueId: issueId }),
        expect.objectContaining({ clientKey: "child" }),
      ],
    });
    expect(accepted.createdIssues).toEqual([
      expect.objectContaining({
        assigneeAgentId,
        status: "todo",
      }),
      expect.objectContaining({
        assigneeAgentId: null,
        status: "todo",
      }),
    ]);
    const createdIssueRows = await db
      .select({
        title: issues.title,
        workMode: issues.workMode,
        responsibleUserId: issues.responsibleUserId,
      })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    expect(createdIssueRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Create the root follow-up", workMode: "planning" }),
        expect.objectContaining({ title: "Create the nested follow-up", workMode: "standard" }),
      ]),
    );
    expect(createdIssueRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Create the root follow-up", responsibleUserId }),
        expect.objectContaining({ title: "Create the nested follow-up", responsibleUserId }),
      ]),
    );

    const children = await issuesSvc.list(companyId, { parentId: issueId });
    expect(children).toHaveLength(1);
    expect(children[0]?.title).toBe("Create the root follow-up");

    const nestedChildren = await issuesSvc.list(companyId, { parentId: children[0]!.id });
    expect(nestedChildren).toHaveLength(1);
    expect(nestedChildren[0]?.title).toBe("Create the nested follow-up");
    expect(nestedChildren[0]?.requestDepth).toBe(4);

    const listed = await interactionsSvc.listForIssue(issueId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("accepted");

    await expect(interactionsSvc.acceptSuggestedTasks({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "local-board",
    })).rejects.toThrow("Interaction has already been resolved");

    const childrenAfterDuplicateAccept = await issuesSvc.list(companyId, { parentId: issueId });
    expect(childrenAfterDuplicateAccept).toHaveLength(1);
  });

  it("accepts a selected subset of suggested tasks and records the skipped drafts", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Selectively persist thread interactions",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
      requestDepth: 2,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "suggest_tasks",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        tasks: [
          {
            clientKey: "root",
            title: "Create the root follow-up",
          },
          {
            clientKey: "child",
            parentClientKey: "root",
            title: "Create the nested follow-up",
          },
          {
            clientKey: "sibling",
            title: "Create the sibling follow-up",
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    const accepted = await interactionsSvc.acceptSuggestedTasks({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedClientKeys: ["root"],
    }, {
      userId: "local-board",
    });

    expect(accepted.interaction.result).toMatchObject({
      version: 1,
      createdTasks: [
        expect.objectContaining({ clientKey: "root", parentIssueId: issueId }),
      ],
      skippedClientKeys: ["child", "sibling"],
    });

    const children = await issuesSvc.list(companyId, { parentId: issueId });
    expect(children).toHaveLength(1);
    expect(children[0]?.title).toBe("Create the root follow-up");
  });

  it("rejects partial acceptance when a selected task omits its selected-tree parent", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Validate selective acceptance",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "suggest_tasks",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        tasks: [
          {
            clientKey: "root",
            title: "Create the root follow-up",
          },
          {
            clientKey: "child",
            parentClientKey: "root",
            title: "Create the nested follow-up",
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    await expect(
      interactionsSvc.acceptSuggestedTasks({
        id: issueId,
        companyId,
        goalId,
        projectId: null,
      }, created.id, {
        selectedClientKeys: ["child"],
      }, {
        userId: "local-board",
      }),
    ).rejects.toThrow("requires its parent");
  });

  it("persists validated answers for ask_user_questions interactions", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Persist question answers",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Question parent",
      status: "todo",
      priority: "medium",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        questions: [
          {
            id: "scope",
            prompt: "Choose the scope",
            selectionMode: "single",
            required: true,
            options: [
              { id: "phase-1", label: "Phase 1" },
              { id: "phase-2", label: "Phase 2" },
            ],
          },
          {
            id: "extras",
            prompt: "Optional extras",
            selectionMode: "multi",
            options: [
              { id: "tests", label: "Tests" },
              { id: "docs", label: "Docs" },
            ],
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    const { interaction: answered } = await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [
        { questionId: "scope", optionIds: [], otherText: "Custom Phase 1" },
        {
          questionId: "extras",
          optionIds: ["docs", "tests", "docs"],
          otherText: "  Pair with release notes  ",
        },
      ],
      summaryMarkdown: "Ship Phase 1 with tests and docs.",
    }, {
      userId: "local-board",
    });

    expect(answered.status).toBe("answered");
    expect(answered.result).toEqual({
      version: 1,
      answers: [
        { questionId: "scope", optionIds: [], otherText: "Custom Phase 1" },
        { questionId: "extras", optionIds: ["docs", "tests"], otherText: "Pair with release notes" },
      ],
      summaryMarkdown: "Ship Phase 1 with tests and docs.",
    });

    await expect(interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [
        { questionId: "scope", optionIds: ["phase-2"] },
      ],
    }, {
      userId: "local-board",
    })).rejects.toThrow("Interaction has already been resolved");
  });

  it("persists cancelled ask_user_questions interactions without answer data", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Cancel question answers",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Question parent",
      status: "in_review",
      priority: "medium",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Choose the scope",
          selectionMode: "single",
          required: true,
          options: [
            { id: "phase-1", label: "Phase 1" },
            { id: "phase-2", label: "Phase 2" },
          ],
        }],
      },
    }, {
      userId: "local-board",
    });

    const cancelled = await interactionsSvc.cancelQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      reason: "Not needed anymore",
    }, {
      userId: "local-board",
    });

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.result).toEqual({
      version: 1,
      answers: [],
      cancelled: true,
      cancellationReason: "Not needed anymore",
      summaryMarkdown: null,
    });

    await expect(interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "scope", optionIds: ["phase-1"] }],
    }, {
      userId: "local-board",
    })).rejects.toThrow("Interaction has already been resolved");
  });

  it("expires ask_user_questions interactions by default when a user comments after creation", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Question supersede");
    const commentId = randomUUID();

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      payload: {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Choose the scope",
          selectionMode: "single",
          options: [{ id: "phase-1", label: "Phase 1" }],
        }],
      },
    }, {
      userId: "local-board",
    });

    expect(created).toMatchObject({
      kind: "ask_user_questions",
      payload: {
        supersedeOnUserComment: true,
      },
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: commentId,
      createdAt: new Date(new Date(created.createdAt).getTime() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      id: created.id,
      kind: "ask_user_questions",
      status: "expired",
      result: {
        version: 1,
        answers: [],
        expirationReason: "superseded_by_comment",
        commentId,
        summaryMarkdown: null,
      },
      resolvedByUserId: "local-board",
    });
  });

  it("keeps ask_user_questions pending when user-comment supersede is explicitly disabled", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Question supersede opt-out");

    await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      payload: {
        version: 1,
        supersedeOnUserComment: false,
        questions: [{
          id: "scope",
          prompt: "Choose the scope",
          selectionMode: "single",
          options: [{ id: "phase-1", label: "Phase 1" }],
        }],
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(Date.now() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(0);
    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
  });

  it("does not supersede ask_user_questions for agent, system, or older user comments", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Question supersede exclusions");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      payload: {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Choose the scope",
          selectionMode: "single",
          options: [{ id: "phase-1", label: "Phase 1" }],
        }],
      },
    }, {
      userId: "local-board",
    });
    const createdAtMs = new Date(created.createdAt).getTime();

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs + 1_000),
      authorUserId: null,
    }, {
      agentId: randomUUID(),
    })).resolves.toHaveLength(0);

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs + 1_000),
      authorUserId: null,
    }, {})).resolves.toHaveLength(0);

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs - 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    })).resolves.toHaveLength(0);

    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
  });

  it("repairs historical ask_user_questions superseded by later user comments idempotently", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Historical question supersede");
    const commentId = randomUUID();
    const createdAt = new Date("2026-05-18T12:00:00.000Z");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      payload: {
        version: 1,
        questions: [{
          id: "scope",
          prompt: "Choose the scope",
          selectionMode: "single",
          options: [{ id: "phase-1", label: "Phase 1" }],
        }],
      },
    }, {
      userId: "local-board",
    });
    await db
      .update(issueThreadInteractions)
      .set({ createdAt, updatedAt: createdAt })
      .where(eq(issueThreadInteractions.id, created.id));

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId,
      issueId,
      authorType: "system",
      body: "System-side progress note.",
      createdAt: new Date("2026-05-18T12:00:30.000Z"),
      updatedAt: new Date("2026-05-18T12:00:30.000Z"),
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: "local-board",
      authorType: "user",
      body: "Please revise this first.",
      createdAt: new Date("2026-05-18T12:01:00.000Z"),
      updatedAt: new Date("2026-05-18T12:01:00.000Z"),
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByHistoricalComments({
      id: issueId,
      companyId,
    });

    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      id: created.id,
      kind: "ask_user_questions",
      status: "expired",
      result: {
        version: 1,
        answers: [],
        expirationReason: "superseded_by_comment",
        commentId,
        summaryMarkdown: null,
      },
      resolvedByAgentId: null,
      resolvedByUserId: "local-board",
    });

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByHistoricalComments({
      id: issueId,
      companyId,
    })).resolves.toEqual([]);
  });

  it("reuses the existing interaction when the same idempotency key is submitted twice", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });

    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Interaction dedupe",
      level: "task",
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
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      startedAt: new Date("2026-04-20T12:00:00.000Z"),
    });

    const input = {
      kind: "ask_user_questions" as const,
      idempotencyKey: "run-1:questionnaire",
      sourceRunId: runId,
      continuationPolicy: "wake_assignee" as const,
      payload: {
        version: 1 as const,
        questions: [
          {
            id: "scope",
            prompt: "Pick a scope",
            selectionMode: "single" as const,
            options: [{ id: "phase-2", label: "Phase 2" }],
          },
        ],
      },
    };

    const first = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, input, {
      agentId,
    });

    const second = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, input, {
      agentId,
    });

    expect(second.id).toBe(first.id);
    expect(second.sourceRunId).toBe(runId);

    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.idempotencyKey).toBe("run-1:questionnaire");
  });

  it("creates browser_takeover request_confirmation with governed security_sensitive category (M2.0 task-side origin)", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user-1",
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:drive`,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      agentId: null,
      userId: null,
    });

    expect(created).toMatchObject({
      kind: "request_confirmation",
      status: "pending",
      notificationCategory: "security_sensitive",
      notificationUrgency: "time_sensitive",
      title: "Company Drive sign-in approval",
      payload: {
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        siteLabel: "Company Drive",
      },
    });
  });

  it("hands agent-owned issue to createdByUserId when minting browser_takeover confirmation", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const boardUserId = "board-user-handoff-1";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await seedActiveCompanyMember(db, companyId, boardUserId);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByUserId: boardUserId,
      responsibleUserId: "responsible-should-not-win",
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:handoff-creator`,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      agentId,
      userId: null,
    });

    expect(created).toMatchObject({
      kind: "request_confirmation",
      status: "pending",
      createdByAgentId: agentId,
      createdByUserId: null,
      notificationCategory: "security_sensitive",
      payload: { actionType: "browser_takeover" },
    });

    const updatedIssue = (await db.select().from(issues)).find((row) => row.id === issueId);
    expect(updatedIssue).toMatchObject({
      assigneeUserId: boardUserId,
      assigneeAgentId: null,
    });

    const pendingForHuman = await interactionsSvc.listPendingForCompany(companyId, {
      assigneeUserId: boardUserId,
    });
    expect(pendingForHuman.map((row) => row.id)).toEqual([created.id]);

    const pendingForOther = await interactionsSvc.listPendingForCompany(companyId, {
      assigneeUserId: "someone-else",
    });
    expect(pendingForOther).toEqual([]);
  });

  it("hands agent-owned issue to responsibleUserId when createdByUserId is absent", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const responsibleUserId = "responsible-user-handoff-1";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await seedActiveCompanyMember(db, companyId, responsibleUserId);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Checkbox confirm",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByUserId: null,
      responsibleUserId,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_checkbox_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Pick scopes",
        options: [
          { id: "read", label: "Read" },
          { id: "write", label: "Write" },
        ],
      },
    }, {
      agentId,
      userId: null,
    });

    expect(created.createdByAgentId).toBe(agentId);

    const updatedIssue = (await db.select().from(issues)).find((row) => row.id === issueId);
    expect(updatedIssue).toMatchObject({
      assigneeUserId: responsibleUserId,
      assigneeAgentId: null,
    });

    const pending = await interactionsSvc.listPendingForCompany(companyId, {
      assigneeUserId: responsibleUserId,
    });
    expect(pending.map((row) => row.id)).toEqual([created.id]);
  });

  it("fails closed with 422 when agent-owned confirmation has no handoff human", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Orphan agent work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByUserId: null,
      responsibleUserId: null,
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:no-human`,
    });

    await expect(interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      agentId,
      userId: null,
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({
        code: "confirmation_handoff_human_unresolved",
      }),
    });

    expect(await db.select().from(issueThreadInteractions)).toHaveLength(0);
    const unchangedIssue = (await db.select().from(issues)).find((row) => row.id === issueId);
    expect(unchangedIssue).toMatchObject({
      assigneeAgentId: agentId,
      assigneeUserId: null,
    });
  });

  it("fails closed with 422 when handoff human is not an active company member", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const ghostUserId = "ghost-non-member-handoff";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Ghost creator work",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByUserId: ghostUserId,
      responsibleUserId: null,
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:non-member`,
    });

    await expect(interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      agentId,
      userId: null,
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({
        code: "confirmation_handoff_human_unresolved",
        candidateUserId: ghostUserId,
      }),
    });

    expect(await db.select().from(issueThreadInteractions)).toHaveLength(0);
    const unchangedIssue = (await db.select().from(issues)).find((row) => row.id === issueId);
    expect(unchangedIssue).toMatchObject({
      assigneeAgentId: agentId,
      assigneeUserId: null,
    });
  });

  it("accept after create handoff still reassigns to createdByAgentId on grant accept", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const creatorAgentId = randomUUID();
    const boardUserId = "board-user-handoff-accept";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await seedActiveCompanyMember(db, companyId, boardUserId);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: creatorAgentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: creatorAgentId,
      assigneeUserId: null,
      createdByUserId: boardUserId,
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:handoff-then-accept`,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      agentId: creatorAgentId,
      userId: null,
    });

    expect(created.createdByAgentId).toBe(creatorAgentId);
    expect((await db.select().from(issues)).find((row) => row.id === issueId)).toMatchObject({
      assigneeUserId: boardUserId,
      assigneeAgentId: null,
    });

    const grant = {
      grantId: randomUUID(),
      issuer: "paperclip" as const,
      deviceId: "device-1",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      companyId,
      projectId: null,
      allowedRuntimeRegion: null,
      allowedCapabilities: ["navigate"] as string[],
      issuedAt: "2026-07-23T00:00:00.000Z",
      notBefore: "2026-07-23T00:00:00.000Z",
      expiresAt: "2026-07-30T00:00:00.000Z",
      maxActivations: null,
      policyVersion: 1,
      nonce: "nonce-handoff-accept",
      signature: "c2lnbmF0dXJl",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
      issuerMac: "test-issuer-mac",
    };

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: boardUserId,
    }, { hydrationGrant: grant });

    expect(accepted.continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: creatorAgentId,
      assigneeUserId: null,
      status: "todo",
    });
    expect((await db.select().from(issues)).find((row) => row.id === issueId)).toMatchObject({
      assigneeAgentId: creatorAgentId,
      assigneeUserId: null,
    });
  });

  it("persists hydrationGrant on browser_takeover accept (Lane E / P6)", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const creatorAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: creatorAgentId,
      companyId,
      name: "Worker Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user-1",
    });

    const { buildBrowserTakeoverInteractionCreate } = await import("@paperclipai/shared");
    const createInput = buildBrowserTakeoverInteractionCreate({
      siteLabel: "Company Drive",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      hydrationReason: "SENSITIVE_ACTION_APPROVAL",
      riskTier: "high",
      idempotencyKey: `browser-access:${issueId}:drive-grant`,
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, createInput, {
      // Product /browser-access path — agent creator; grant accept returns to creator.
      agentId: creatorAgentId,
      userId: null,
    });

    const grant = {
      grantId: randomUUID(),
      issuer: "paperclip" as const,
      deviceId: "device-1",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      companyId,
      projectId: null,
      allowedRuntimeRegion: null,
      allowedCapabilities: ["navigate"] as string[],
      issuedAt: "2026-07-23T00:00:00.000Z",
      notBefore: "2026-07-23T00:00:00.000Z",
      expiresAt: "2026-07-30T00:00:00.000Z",
      maxActivations: null,
      policyVersion: 1,
      nonce: "nonce-lane-e",
      signature: "c2lnbmF0dXJl",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
      // SEC-DEC-712 pair: must survive the acceptInteraction persist parse
      // (hydrationGrantSchema, zod strip mode) — stripping MAC-bound fields
      // here would break Nest MAC verification for every flag-ON grant.
      type: "hydration" as const,
      v: 1,
      issuerMac: "test-issuer-mac",
    };

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    }, { hydrationGrant: grant });

    expect(accepted.interaction).toMatchObject({
      status: "accepted",
      result: {
        version: 1,
        outcome: "accepted",
        hydrationGrant: {
          grantId: grant.grantId,
          issuer: "paperclip",
          profileId: "profile-drive-demo",
          type: "hydration",
          v: 1,
          issuerMac: "test-issuer-mac",
        },
      },
    });
    expect(accepted.continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: creatorAgentId,
      assigneeUserId: null,
      status: "todo",
    });
  });

  it("accepts request_confirmation interactions without creating child issues", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Confirm a request",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Apply this plan?",
        acceptLabel: "Apply",
        rejectLabel: "Keep editing",
        detailsMarkdown: "Creates follow-up work after acceptance.",
      },
    }, {
      userId: "local-board",
    });

    expect(created.kind).toBe("request_confirmation");
    expect(created.status).toBe("pending");

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "local-board",
    });

    expect(accepted.createdIssues).toEqual([]);
    expect(accepted.interaction).toMatchObject({
      kind: "request_confirmation",
      status: "accepted",
      result: {
        version: 1,
        outcome: "accepted",
      },
      resolvedByUserId: "local-board",
    });

    const requiresReason = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Decline only with a reason?",
        rejectRequiresReason: true,
      },
    }, {
      userId: "local-board",
    });

    await expect(interactionsSvc.rejectInteraction({
      id: issueId,
      companyId,
    }, requiresReason.id, {}, {
      userId: "local-board",
    })).rejects.toThrow("A decline reason is required for this confirmation");
  });

  it("accepts request_checkbox_confirmation interactions with selected option ids", async () => {
    const { companyId, goalId, issueId } = await seedConfirmationIssue("Checkbox confirmation accept");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_checkbox_confirmation",
      payload: {
        version: 1,
        prompt: "Which files should be deleted?",
        options: [
          { id: "file-a", label: "a.txt" },
          { id: "file-b", label: "b.txt" },
          { id: "file-c", label: "c.txt" },
        ],
        defaultSelectedOptionIds: ["file-a"],
        minSelected: 0,
        maxSelected: 2,
      },
    }, {
      userId: "local-board",
    });

    expect(created).toMatchObject({
      kind: "request_checkbox_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      payload: {
        supersedeOnUserComment: true,
        allowDeclineReason: true,
      },
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedOptionIds: ["file-c", "file-a"],
    }, {
      userId: "local-board",
    });

    expect(accepted.createdIssues).toEqual([]);
    expect(accepted.interaction).toMatchObject({
      kind: "request_checkbox_confirmation",
      status: "accepted",
      result: {
        version: 1,
        outcome: "accepted",
        selectedOptionIds: ["file-a", "file-c"],
      },
      resolvedByUserId: "local-board",
    });
  });

  it("enforces request_checkbox_confirmation selected option references and bounds", async () => {
    const { companyId, goalId, issueId } = await seedConfirmationIssue("Checkbox confirmation bounds");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_checkbox_confirmation",
      payload: {
        version: 1,
        prompt: "Pick one or two options.",
        options: [
          { id: "one", label: "One" },
          { id: "two", label: "Two" },
          { id: "three", label: "Three" },
        ],
        defaultSelectedOptionIds: ["one"],
        minSelected: 1,
        maxSelected: 2,
      },
    }, {
      userId: "local-board",
    });

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedOptionIds: [],
    }, {
      userId: "local-board",
    })).rejects.toThrow("Select at least 1 checkbox confirmation option(s)");

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedOptionIds: ["missing"],
    }, {
      userId: "local-board",
    })).rejects.toThrow("Unknown checkbox confirmation optionId: missing");

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {
      selectedOptionIds: ["one", "two", "three"],
    }, {
      userId: "local-board",
    })).rejects.toThrow("Select no more than 2 checkbox confirmation option(s)");
  });

  it("expires request_checkbox_confirmation interactions when a user comments after creation", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Checkbox confirmation supersede");
    const commentId = randomUUID();

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_checkbox_confirmation",
      payload: {
        version: 1,
        prompt: "Which files should be deleted?",
        options: [{ id: "file-a", label: "a.txt" }],
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: commentId,
      createdAt: new Date(new Date(created.createdAt).getTime() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      id: created.id,
      kind: "request_checkbox_confirmation",
      status: "expired",
      result: {
        version: 1,
        outcome: "superseded_by_comment",
        commentId,
      },
    });
  });

  it("returns agent-authored request confirmations to the creating agent when a board user accepts", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Confirm a request",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Senior Product Engineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Review the plan",
      status: "in_review",
      priority: "medium",
      assigneeUserId: "local-board",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee_on_accept",
      payload: {
        version: 1,
        prompt: "Approve this plan?",
        acceptLabel: "Approve plan",
        rejectLabel: "Ask for changes",
      },
    }, {
      agentId,
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "local-board",
    });

    expect(accepted.continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: agentId,
      assigneeUserId: null,
      status: "todo",
    });

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      id: issueId,
      status: "todo",
      assigneeAgentId: agentId,
      assigneeUserId: null,
    });
  });

  function sampleHydrationGrant(companyId: string) {
    return {
      grantId: randomUUID(),
      issuer: "paperclip" as const,
      deviceId: "device-1",
      profileId: "profile-drive-demo",
      siteBindingIds: ["binding-drive"],
      companyId,
      projectId: null,
      allowedRuntimeRegion: null,
      allowedCapabilities: ["navigate"] as string[],
      issuedAt: "2026-07-23T00:00:00.000Z",
      notBefore: "2026-07-23T00:00:00.000Z",
      expiresAt: "2026-07-30T00:00:00.000Z",
      maxActivations: null,
      policyVersion: 1,
      nonce: "nonce-lane-e",
      signature: "c2lnbmF0dXJl",
      applicationClientId: "app-client",
      browserRuntimeId: "runtime-1",
      executionId: null,
      allowedOperation: "hydrate_profile",
      issuerMac: "test-issuer-mac",
    };
  }

  it("returns ask_user_questions to the creating agent when a board user responds under wake_assignee_on_respond", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Sign in with a provider",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Provider Sign-in Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // Ceremony issue is human-owned for push visibility; answering hands it back
    // to the agent that minted the interaction.
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Finish signing in",
      status: "in_review",
      priority: "medium",
      assigneeUserId: "local-board",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee_on_respond",
      payload: {
        version: 1,
        questions: [
          {
            id: "code",
            prompt: "Paste the code from the provider",
            selectionMode: "single",
            options: [{ id: "ack", label: "Pasted" }],
          },
        ],
      },
    }, {
      agentId,
    });

    const { interaction: answered, continuationIssue } = await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "code", optionIds: ["ack"] }],
    }, {
      userId: "local-board",
    });

    expect(answered.status).toBe("answered");
    expect(continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: agentId,
      assigneeUserId: null,
      status: "todo",
    });

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      id: issueId,
      status: "todo",
      assigneeAgentId: agentId,
      assigneeUserId: null,
    });
  });

  it("does not reassign the issue on respond when the policy is wake_assignee (not on_respond)", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Ask something",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Asking Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Answer a question",
      status: "in_review",
      priority: "medium",
      assigneeUserId: "local-board",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        questions: [
          {
            id: "q",
            prompt: "Pick one",
            selectionMode: "single",
            options: [{ id: "a", label: "A" }],
          },
        ],
      },
    }, {
      agentId,
    });

    const { continuationIssue } = await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "q", optionIds: ["a"] }],
    }, {
      userId: "local-board",
    });

    // wake_assignee wakes the existing assignee on resolution; it must not
    // reassign the ceremony issue away from the human on respond.
    expect(continuationIssue).toBeNull();

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      id: issueId,
      assigneeUserId: "local-board",
      assigneeAgentId: null,
    });
  });

  it("diverts a sensitive authorization response to the sink, never persisting it, and still wakes the minting agent", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Sign in with a provider",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Provider Sign-in Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // Ceremony issue is human-owned for push visibility; answering hands it back
    // to the agent that minted the interaction.
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Finish signing in",
      status: "in_review",
      priority: "medium",
      assigneeUserId: "local-board",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee_on_respond",
      payload: {
        version: 1,
        sensitiveResponse: true,
        questions: [
          {
            id: "oauth_code",
            prompt: "Paste the one-time code from the provider",
            selectionMode: "single",
            options: [{ id: "ack", label: "Pasted" }],
          },
        ],
      },
    }, {
      agentId,
    });

    const { interaction: answered, continuationIssue } = await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "oauth_code", optionIds: [], otherText: "SECRET-CODE-123" }],
      // Even a summary that echoes the code must not be persisted.
      summaryMarkdown: "The code is SECRET-CODE-123",
    }, {
      userId: "local-board",
    });

    // (a) The persisted result records only that a response arrived — no otherText,
    // no summary that could carry the code.
    expect(answered.status).toBe("answered");
    expect(answered.kind).toBe("ask_user_questions");
    if (answered.kind !== "ask_user_questions") throw new Error("expected ask_user_questions");
    expect(answered.result?.authorizationResponseReceived).toBe(true);
    expect(answered.result?.summaryMarkdown).toBeNull();
    expect(answered.result?.answers).toEqual([{ questionId: "oauth_code", optionIds: [] }]);
    for (const answer of answered.result?.answers ?? []) {
      expect(answer).not.toHaveProperty("otherText");
    }

    // (b) The raw persisted result JSON does not contain the secret anywhere.
    const [persistedRow] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, created.id));
    expect(JSON.stringify(persistedRow.result)).not.toContain("SECRET-CODE-123");

    // (c) The value is retrievable exactly once from the sink, then destroyed.
    const sink = sensitiveInteractionInputService(db);
    const consumed = await sink.consumeOnce({ companyId, interactionId: created.id });
    expect(consumed).toBe("SECRET-CODE-123");
    const secondConsume = await sink.consumeOnce({ companyId, interactionId: created.id });
    expect(secondConsume).toBeNull();

    // (d) The wake_assignee_on_respond reassignment still handed the issue back.
    expect(continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: agentId,
      assigneeUserId: null,
      status: "todo",
    });
    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      id: issueId,
      status: "todo",
      assigneeAgentId: agentId,
      assigneeUserId: null,
    });
  });

  it("still persists otherText for a NON-sensitive ask_user_questions (no regression)", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Non-sensitive answers");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "ask_user_questions",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        questions: [
          {
            id: "scope",
            prompt: "Which scope?",
            selectionMode: "single",
            options: [{ id: "custom", label: "Custom" }],
          },
        ],
      },
    }, {
      userId: "local-board",
    });

    const { interaction: answered } = await interactionsSvc.answerQuestions({
      id: issueId,
      companyId,
    }, created.id, {
      answers: [{ questionId: "scope", optionIds: [], otherText: "Custom Phase 1" }],
      summaryMarkdown: "Chose custom",
    }, {
      userId: "local-board",
    });

    expect(answered.kind).toBe("ask_user_questions");
    if (answered.kind !== "ask_user_questions") throw new Error("expected ask_user_questions");
    expect(answered.result?.answers).toEqual([
      { questionId: "scope", optionIds: [], otherText: "Custom Phase 1" },
    ]);
    expect(answered.result?.authorizationResponseReceived).toBeUndefined();
    expect(answered.result?.summaryMarkdown).toBe("Chose custom");

    // Nothing was diverted to the sink for a non-sensitive interaction.
    const sink = sensitiveInteractionInputService(db);
    expect(await sink.consumeOnce({ companyId, interactionId: created.id })).toBeNull();
  });

  async function seedBrowserTakeoverIssue(args?: {
    assigneeUserId?: string;
    continuationAgentId?: string;
    createdByAgentId?: string | null;
  }) {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const continuationAgentId = args?.continuationAgentId ?? randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: continuationAgentId,
      companyId,
      name: "Continuation Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: args?.assigneeUserId ?? "board-user-1",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Authorize browser session?",
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        siteLabel: "Company Drive",
        ...(args?.continuationAgentId ? { continuationAgentId: args.continuationAgentId } : {}),
      },
    }, {
      agentId: args?.createdByAgentId ?? null,
      userId: null,
    });

    return {
      companyId,
      goalId,
      issueId,
      continuationAgentId,
      created,
    };
  }

  it("reassigns browser_takeover to continuationAgentId when grant accept has human assignee and no creator", async () => {
    const { companyId, goalId, issueId, continuationAgentId, created } = await seedBrowserTakeoverIssue({
      continuationAgentId: randomUUID(),
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    }, { hydrationGrant: sampleHydrationGrant(companyId) });

    expect(accepted.continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: continuationAgentId,
      assigneeUserId: null,
      status: "todo",
    });

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      assigneeAgentId: continuationAgentId,
      assigneeUserId: null,
    });
  });

  it("does not reassign browser_takeover on board accept without hydrationGrant even when continuationAgentId is set", async () => {
    const { companyId, goalId, issueId, continuationAgentId, created } = await seedBrowserTakeoverIssue({
      continuationAgentId: randomUUID(),
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    });

    expect(accepted.continuationIssue).toBeNull();

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: "board-user-1",
    });
    expect(updatedIssue?.assigneeAgentId).not.toBe(continuationAgentId);
  });

  it("rejects grant accept when continuationAgentId is invalid or foreign-company", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const foreignAgentId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other Co",
        issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values({
      id: foreignAgentId,
      companyId: otherCompanyId,
      name: "Foreign Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user-1",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Authorize browser session?",
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        continuationAgentId: foreignAgentId,
      },
    }, {
      agentId: null,
      userId: null,
    });

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    }, { hydrationGrant: sampleHydrationGrant(companyId) })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/continuationAgentId is not a company-scoped agent/),
    });

    await db.delete(issueThreadInteractions);

    const createdInvalid = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Authorize browser session?",
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        continuationAgentId: randomUUID(),
      },
    }, {
      agentId: null,
      userId: null,
    });

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, createdInvalid.id, {}, {
      userId: "board-user-1",
    }, { hydrationGrant: sampleHydrationGrant(companyId) })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/continuationAgentId is not a company-scoped agent/),
    });

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue).toMatchObject({
      assigneeAgentId: null,
      assigneeUserId: "board-user-1",
    });

    const stillPending = (await db.select().from(issueThreadInteractions))
      .find((row) => row.id === createdInvalid.id);
    expect(stillPending?.status).toBe("pending");
  });

  it("rejects grant accept for browser_takeover when continuationAgentId is missing", async () => {
    const { companyId, goalId, issueId, created } = await seedBrowserTakeoverIssue();

    await expect(interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    }, { hydrationGrant: sampleHydrationGrant(companyId) })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/requires payload\.continuationAgentId/),
    });
  });

  it("prefers createdByAgentId over continuationAgentId on accept without grant", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const creatorAgentId = randomUUID();
    const continuationAgentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Need access",
      level: "task",
      status: "active",
    });
    await db.insert(agents).values([
      {
        id: creatorAgentId,
        companyId,
        name: "Creator Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: continuationAgentId,
        companyId,
        name: "Continuation Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Fetch Drive file",
      status: "in_progress",
      priority: "medium",
      assigneeUserId: "board-user-1",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Authorize browser session?",
        actionType: "browser_takeover",
        hydrationReason: "SENSITIVE_ACTION_APPROVAL",
        riskTier: "high",
        profileId: "profile-drive-demo",
        siteBindingIds: ["binding-drive"],
        continuationAgentId,
      },
    }, {
      agentId: creatorAgentId,
      userId: null,
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "board-user-1",
    });

    expect(accepted.continuationIssue).toEqual({
      id: issueId,
      assigneeAgentId: creatorAgentId,
      assigneeUserId: null,
      status: "todo",
    });

    const updatedIssue = (await db.select().from(issues)).find((issue) => issue.id === issueId);
    expect(updatedIssue?.assigneeAgentId).toBe(creatorAgentId);
    expect(updatedIssue?.assigneeAgentId).not.toBe(continuationAgentId);
  });

  it("expires request confirmations by default when a user comments after creation", async () => {
    const { companyId, issueId } = await seedConfirmationIssue();
    const commentId = randomUUID();

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Proceed with the current draft?",
      },
    }, {
      userId: "local-board",
    });

    expect(created).toMatchObject({
      payload: {
        supersedeOnUserComment: true,
      },
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: commentId,
      createdAt: new Date(new Date(created.createdAt).getTime() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      id: created.id,
      status: "expired",
      result: {
        version: 1,
        outcome: "superseded_by_comment",
        commentId,
      },
      resolvedByUserId: "local-board",
    });
  });

  it("keeps request confirmations pending when user-comment supersede is explicitly disabled", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Comment supersede opt-out");

    await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Proceed with the current draft?",
        supersedeOnUserComment: false,
      },
    }, {
      userId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(Date.now() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(0);
    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
  });

  it("keeps legacy request confirmations pending when comment supersede was not stored", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Legacy confirmation without comment supersede flag");

    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: { kind: "none" },
      payload: {
        version: 1,
        prompt: "Proceed with the current draft?",
      },
      createdByUserId: "local-board",
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(Date.now() + 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    });

    expect(expired).toHaveLength(0);
    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
  });

  it("does not supersede request confirmations for agent, system, or older user comments", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Comment supersede exclusions");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Proceed with the current draft?",
      },
    }, {
      userId: "local-board",
    });
    const createdAtMs = new Date(created.createdAt).getTime();

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs + 1_000),
      authorUserId: null,
    }, {
      agentId: randomUUID(),
    })).resolves.toHaveLength(0);

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs + 1_000),
      authorUserId: null,
    }, {})).resolves.toHaveLength(0);

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByComment({
      id: issueId,
      companyId,
    }, {
      id: randomUUID(),
      createdAt: new Date(createdAtMs - 1_000),
      authorUserId: "local-board",
    }, {
      userId: "local-board",
    })).resolves.toHaveLength(0);

    const rows = await db.select().from(issueThreadInteractions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
  });

  it("repairs historical request confirmations superseded by later user comments idempotently", async () => {
    const { companyId, issueId } = await seedConfirmationIssue("Historical comment supersede");
    const commentId = randomUUID();
    const createdAt = new Date("2026-05-18T12:00:00.000Z");

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      payload: {
        version: 1,
        prompt: "Proceed with the current draft?",
      },
    }, {
      userId: "local-board",
    });
    await db
      .update(issueThreadInteractions)
      .set({ createdAt, updatedAt: createdAt })
      .where(eq(issueThreadInteractions.id, created.id));

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId,
      issueId,
      authorType: "system",
      body: "System-side progress note.",
      createdAt: new Date("2026-05-18T12:00:30.000Z"),
      updatedAt: new Date("2026-05-18T12:00:30.000Z"),
    });
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorUserId: "local-board",
      authorType: "user",
      body: "Please revise this first.",
      createdAt: new Date("2026-05-18T12:01:00.000Z"),
      updatedAt: new Date("2026-05-18T12:01:00.000Z"),
    });

    const expired = await interactionsSvc.expireRequestConfirmationsSupersededByHistoricalComments({
      id: issueId,
      companyId,
    });

    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      id: created.id,
      status: "expired",
      result: {
        version: 1,
        outcome: "superseded_by_comment",
        commentId,
      },
      resolvedByAgentId: null,
      resolvedByUserId: "local-board",
    });

    await expect(interactionsSvc.expireRequestConfirmationsSupersededByHistoricalComments({
      id: issueId,
      companyId,
    })).resolves.toEqual([]);
  });

  it("expires request confirmations when the watched issue document revision changes", async () => {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const documentId = randomUUID();
    const revisionId = randomUUID();
    const nextRevisionId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
    await db.insert(goals).values({
      id: goalId,
      companyId,
      title: "Document target confirmation",
      level: "task",
      status: "active",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      goalId,
      title: "Parent issue",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(documents).values({
      id: documentId,
      companyId,
      title: "Plan",
      format: "markdown",
      latestBody: "v1",
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId,
      documentId,
      key: "plan",
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId,
      documentId,
      revisionNumber: 1,
      title: "Plan",
      format: "markdown",
      body: "v1",
    });

    const created = await interactionsSvc.create({
      id: issueId,
      companyId,
    }, {
      kind: "request_confirmation",
      continuationPolicy: "wake_assignee",
      payload: {
        version: 1,
        prompt: "Apply the plan document?",
        target: {
          type: "issue_document",
          issueId,
          documentId,
          key: "plan",
          revisionId,
          revisionNumber: 1,
        },
      },
    }, {
      userId: "local-board",
    });

    await db.insert(documentRevisions).values({
      id: nextRevisionId,
      companyId,
      documentId,
      revisionNumber: 2,
      title: "Plan",
      format: "markdown",
      body: "v2",
    });
    await db.update(documents).set({
      latestBody: "v2",
      latestRevisionId: nextRevisionId,
      latestRevisionNumber: 2,
    });

    const accepted = await interactionsSvc.acceptInteraction({
      id: issueId,
      companyId,
      goalId,
      projectId: null,
    }, created.id, {}, {
      userId: "local-board",
    });

    expect(accepted.interaction).toMatchObject({
      id: created.id,
      status: "expired",
      payload: {
        target: {
          type: "issue_document",
          key: "plan",
          revisionId: nextRevisionId,
          revisionNumber: 2,
        },
      },
      result: {
        version: 1,
        outcome: "stale_target",
        staleTarget: {
          type: "issue_document",
          key: "plan",
          revisionId,
        },
      },
    });
  });

  describe("workspace_finalize accept gate", () => {
    type AcceptGateInteractionKind = "request_confirmation" | "request_checkbox_confirmation";

    async function seedAcceptGateFixture(options?: {
      kind?: AcceptGateInteractionKind;
      sourceRunId?: string | null;
    }) {
      const companyId = randomUUID();
      const projectId = randomUUID();
      const projectWorkspaceId = randomUUID();
      const executionWorkspaceId = randomUUID();
      const issueId = randomUUID();
      const goalId = randomUUID();
      const agentId = randomUUID();
      const sourceRunId =
        options?.sourceRunId === null ? null : options?.sourceRunId ?? randomUUID();
      const foreignRunId = randomUUID();
      const kind = options?.kind ?? "request_confirmation";

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Project",
        status: "in_progress",
      });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Workspace",
        sourceType: "local_path",
        visibility: "default",
        isPrimary: true,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values([
        ...(sourceRunId
          ? [
              {
                id: sourceRunId,
                companyId,
                agentId,
                invocationSource: "manual",
                status: "succeeded",
                startedAt: new Date("2026-05-23T21:55:00.000Z"),
                finishedAt: new Date("2026-05-23T22:05:00.000Z"),
              },
            ]
          : []),
        {
          id: foreignRunId,
          companyId,
          agentId,
          invocationSource: "manual",
          status: "running",
          startedAt: new Date("2026-05-23T22:10:00.000Z"),
        },
      ]);
      await db.insert(executionWorkspaces).values({
        id: executionWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "exec",
        status: "active",
        providerType: "git_worktree",
      });
      await db.insert(goals).values({
        id: goalId,
        companyId,
        title: "Accept gate fixture",
        level: "task",
        status: "active",
      });
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        goalId,
        title: "Issue with execution workspace",
        status: "in_progress",
        priority: "medium",
        executionWorkspaceId,
      });

      const payload = kind === "request_checkbox_confirmation"
        ? {
            version: 1 as const,
            prompt: "Which files should be accepted?",
            options: [
              { id: "file-a", label: "a.txt" },
              { id: "file-b", label: "b.txt" },
            ],
            minSelected: 0,
            maxSelected: 2,
          }
        : {
            version: 1 as const,
            prompt: "Mark this issue done?",
          };

      const created = await interactionsSvc.create({
        id: issueId,
        companyId,
      }, {
        kind,
        continuationPolicy: "wake_assignee",
        sourceRunId,
        payload,
      }, {
        userId: "local-board",
      });

      return {
        companyId,
        projectId,
        executionWorkspaceId,
        issueId,
        goalId,
        interactionId: created.id,
        sourceRunId,
        foreignRunId,
      };
    }

    it("allows request_confirmation accept when the source run finalized but a foreign run is mid-flight", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, sourceRunId, foreignRunId } =
        await seedAcceptGateFixture();

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:00:00.000Z"),
      });
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: foreignRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:10:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        {},
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_confirmation",
        status: "accepted",
      });
    });

    it("refuses request_confirmation accept until the source run records a successful workspace_finalize", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, sourceRunId } =
        await seedAcceptGateFixture();

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:00:00.000Z"),
      });

      await expect(
        interactionsSvc.acceptInteraction(
          { id: issueId, companyId, goalId, projectId: null },
          interactionId,
          {},
          { userId: "local-board" },
        ),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining(
          "the run that created this interaction has not finished syncing its workspace",
        ),
        details: { executionWorkspaceId, sourceRunId },
      });

      const row = await db
        .select()
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interactionId))
        .then((rows) => rows[0]);
      expect(row?.status).toBe("pending");

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:05:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        {},
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_confirmation",
        status: "accepted",
      });
    });

    it("allows request_confirmation accept when sourceRunId is null", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, foreignRunId } =
        await seedAcceptGateFixture({ sourceRunId: null });

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: foreignRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:10:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        {},
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_confirmation",
        status: "accepted",
      });
    });

    it("allows request_checkbox_confirmation accept when the source run finalized but a foreign run is mid-flight", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, sourceRunId, foreignRunId } =
        await seedAcceptGateFixture({ kind: "request_checkbox_confirmation" });

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:00:00.000Z"),
      });
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: foreignRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:10:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        { selectedOptionIds: ["file-b"] },
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_checkbox_confirmation",
        status: "accepted",
        result: {
          selectedOptionIds: ["file-b"],
        },
      });
    });

    it("refuses request_checkbox_confirmation accept until the source run records a successful workspace_finalize", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, sourceRunId } =
        await seedAcceptGateFixture({ kind: "request_checkbox_confirmation" });

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:00:00.000Z"),
      });

      await expect(
        interactionsSvc.acceptInteraction(
          { id: issueId, companyId, goalId, projectId: null },
          interactionId,
          { selectedOptionIds: ["file-a"] },
          { userId: "local-board" },
        ),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining(
          "the run that created this interaction has not finished syncing its workspace",
        ),
        details: { executionWorkspaceId, sourceRunId },
      });

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: sourceRunId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:10:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        { selectedOptionIds: ["file-a"] },
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_checkbox_confirmation",
        status: "accepted",
      });
    });

    it("allows request_checkbox_confirmation accept when sourceRunId is null", async () => {
      const { companyId, executionWorkspaceId, issueId, goalId, interactionId, foreignRunId } =
        await seedAcceptGateFixture({ kind: "request_checkbox_confirmation", sourceRunId: null });

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: foreignRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-23T22:10:00.000Z"),
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        interactionId,
        { selectedOptionIds: ["file-a"] },
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: interactionId,
        kind: "request_checkbox_confirmation",
        status: "accepted",
      });
    });

    it("allows accept of suggest_tasks even when no successful workspace_finalize has landed", async () => {
      // suggest_tasks acceptance only creates follow-up issues; it does not
      // approve code state or move the source workspace forward, so the
      // workspace_finalize gate (PAPA-440) must not apply here. Without this
      // carve-out the board cannot triage suggested tasks on an issue whose
      // latest workspace op is still worktree_prepare.
      const { companyId, executionWorkspaceId, issueId, goalId, foreignRunId } = await seedAcceptGateFixture();

      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId,
        heartbeatRunId: foreignRunId,
        phase: "worktree_prepare",
        status: "succeeded",
        startedAt: new Date("2026-05-28T22:00:00.000Z"),
      });

      const created = await interactionsSvc.create({
        id: issueId,
        companyId,
      }, {
        kind: "suggest_tasks",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          tasks: [
            {
              clientKey: "follow-up",
              title: "Created from suggest_tasks accept under prepare-only workspace",
            },
          ],
        },
      }, {
        userId: "local-board",
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId, projectId: null },
        created.id,
        {},
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: created.id,
        kind: "suggest_tasks",
        status: "accepted",
      });
    });

    it("allows accept when the issue has no execution workspace attached", async () => {
      const { companyId, issueId } = await seedConfirmationIssue("No execution workspace accept");

      const created = await interactionsSvc.create({
        id: issueId,
        companyId,
      }, {
        kind: "request_confirmation",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          prompt: "Mark this issue done?",
        },
      }, {
        userId: "local-board",
      });

      const accepted = await interactionsSvc.acceptInteraction(
        { id: issueId, companyId, goalId: null, projectId: null },
        created.id,
        {},
        { userId: "local-board" },
      );

      expect(accepted.interaction).toMatchObject({
        id: created.id,
        status: "accepted",
      });
    });
  });
});
