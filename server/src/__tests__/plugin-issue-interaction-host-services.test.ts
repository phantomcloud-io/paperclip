import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockHeartbeat = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeat,
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const pluginId = "test-plugin-record-id";
const pluginKey = "test.plugin-paperclip";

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

describeEmbeddedPostgres("plugin issue interaction host services (Slice 1)", () => {
  let db!: ReturnType<typeof createDb>;
  let buildHostServices!: typeof import("../services/plugin-host-services.js").buildHostServices;
  let createPluginEventBus!: typeof import("../services/plugin-event-bus.js").createPluginEventBus;
  let setPluginEventBus!: typeof import("../services/activity-log.js").setPluginEventBus;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-issue-interactions-");
    db = createDb(tempDb.connectionString);
    ({ buildHostServices } = await import("../services/plugin-host-services.js"));
    ({ createPluginEventBus } = await import("../services/plugin-event-bus.js"));
    ({ setPluginEventBus } = await import("../services/activity-log.js"));
  }, 30_000);

  afterEach(async () => {
    vi.clearAllMocks();
    await db.delete(activityLog);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  async function seedCompanyIssue() {
    const boardUserId = `board-user-${randomUUID()}`;
    const company = await db
      .insert(companies)
      .values({
        name: `Interaction Co ${randomUUID()}`,
        issuePrefix: `T${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      })
      .returning()
      .then((rows) => rows[0]!);

    // WHY: confirmation create hands agent-owned issues to an assignable human
    // (createdByUserId/responsibleUserId + active company membership).
    await seedActiveCompanyMember(db, company.id, boardUserId);

    const assignee = await db
      .insert(agents)
      .values({
        companyId: company.id,
        name: "Assignee agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
        status: "idle",
      })
      .returning()
      .then((rows) => rows[0]!);

    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        title: "Ship the plugin approvals surface",
        status: "in_progress",
        workMode: "standard",
        priority: "medium",
        assigneeAgentId: assignee.id,
        assigneeUserId: null,
        createdByUserId: boardUserId,
      })
      .returning()
      .then((rows) => rows[0]!);

    return { company, assignee, issue, boardUserId };
  }

  it("creates a request_confirmation interaction with a governed notification category, fires the mapped plugin event, and resolving it wakes the assignee via the existing continuation path", async () => {
    const { company, assignee, issue } = await seedCompanyIssue();

    const bus = createPluginEventBus();
    setPluginEventBus(bus);
    const receivedEvents: PluginEvent[] = [];
    bus.forPlugin("test-subscriber").subscribe("issue.thread_interaction.created", async (event) => {
      receivedEvents.push(event);
    });
    bus.forPlugin("test-subscriber").subscribe("issue.thread_interaction.resolved", async (event) => {
      receivedEvents.push(event);
    });

    const services = buildHostServices(db, pluginId, pluginKey, bus);

    // 1. Test plugin calls a host capability to create an interaction.
    const created = await services.issues.createInteraction({
      issueId: issue.id,
      companyId: company.id,
      interaction: {
        kind: "request_confirmation",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          prompt: "Approve the deploy?",
        },
      },
      authorAgentId: assignee.id,
    });

    expect(created.status).toBe("pending");
    // Governed default: request_confirmation -> action_confirmation, never client-set.
    expect((created as { notificationCategory?: string }).notificationCategory).toBe("action_confirmation");
    expect((created as { notificationUrgency?: string }).notificationUrgency).toBe("normal");

    // 2. Event fired: the activity-log -> plugin event bus mapping added in Slice 1
    // means an unrelated subscriber sees the interaction without any new emit call site.
    await vi.waitFor(() => {
      expect(receivedEvents.some((event) => event.eventType === "issue.thread_interaction.created")).toBe(true);
    });
    const createdEvent = receivedEvents.find((event) => event.eventType === "issue.thread_interaction.created");
    expect(createdEvent?.payload).toMatchObject({
      notificationCategory: "action_confirmation",
      notificationUrgency: "normal",
    });

    // 3. Resolve it via the new issues.acceptInteraction host capability (not the REST route).
    const boardUserId = "board-user-1";
    const accepted = await services.issues.acceptInteraction({
      issueId: issue.id,
      companyId: company.id,
      interactionId: created.id,
      input: {},
      actorUserId: boardUserId,
    });

    expect(accepted.status).toBe("accepted");

    await vi.waitFor(() => {
      expect(receivedEvents.some((event) => event.eventType === "issue.thread_interaction.resolved")).toBe(true);
    });

    // 4. Existing continuation wakeup still works: continuationPolicy "wake_assignee"
    // on an accepted interaction must wake the parent issue's assignee agent, via the
    // exact same queueResolvedInteractionContinuationWakeup the REST route already uses.
    expect(mockHeartbeat.wakeup).toHaveBeenCalledTimes(1);
    expect(mockHeartbeat.wakeup).toHaveBeenCalledWith(
      assignee.id,
      expect.objectContaining({
        requestedByActorType: "user",
        requestedByActorId: boardUserId,
      }),
    );

    services.dispose();
  });

  it("lists pending interactions scoped by the parent issue's assignee, and reject/respond resolve without a client-supplied notification category", async () => {
    const { company, assignee, issue } = await seedCompanyIssue();
    const bus = createPluginEventBus();
    setPluginEventBus(bus);
    const services = buildHostServices(db, pluginId, pluginKey, bus);

    const questionInteraction = await services.issues.createInteraction({
      issueId: issue.id,
      companyId: company.id,
      interaction: {
        kind: "ask_user_questions",
        continuationPolicy: "wake_assignee",
        payload: {
          version: 1,
          questions: [
            {
              id: "q1",
              prompt: "Which environment?",
              selectionMode: "single",
              options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Prod" }],
            },
          ],
        },
      },
      authorAgentId: assignee.id,
    });
    expect((questionInteraction as { notificationCategory?: string }).notificationCategory).toBe("info_needed");

    const pending = await services.issues.listPendingInteractions({
      companyId: company.id,
      assigneeUserId: null,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      id: questionInteraction.id,
      issueId: issue.id,
      issueTitle: issue.title,
      notificationCategory: "info_needed",
    });

    const scopedToWrongUser = await services.issues.listPendingInteractions({
      companyId: company.id,
      assigneeUserId: "someone-else",
    });
    expect(scopedToWrongUser).toHaveLength(0);

    const responded = await services.issues.respondInteraction({
      issueId: issue.id,
      companyId: company.id,
      interactionId: questionInteraction.id,
      input: { answers: [{ questionId: "q1", optionIds: ["staging"] }] },
      actorUserId: "board-user-2",
    });
    expect(responded.status).toBe("answered");

    const stillPending = await services.issues.listPendingInteractions({
      companyId: company.id,
    });
    expect(stillPending).toHaveLength(0);

    services.dispose();
  });
});
