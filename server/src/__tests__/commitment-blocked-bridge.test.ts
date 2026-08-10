/**
 * Blocked-outcome return bridge (founder doctrine 2026-08-10):
 * "'I'll update you when there's a result' includes blocked as a result."
 *
 * Pins the live VAN-241 failure end to end: worker records a blocker on the
 * task -> record transitions to blocked with the worker's comment as blocker
 * evidence -> delivery RE-ARMS so the next greeting briefs the blocker ->
 * exactly ONE notification event (CAS-gated) -> renderers scrub backend
 * terms before anything is spoken.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  commitmentRecords,
  heartbeatRuns,
  companies,
  createDb,
  issueComments,
  issues,
  roomMessages,
  rooms,
} from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { bridgeBlockedRunOutcome } from "../services/commitment-blocked-bridge.js";
import { commitmentRecordService } from "../services/commitment-records.js";
import {
  loadReturnBriefs,
  renderCommitmentBriefingMarkdown,
  renderReturnBriefGreetingLine,
} from "../services/commitment-briefing.js";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping blocked-bridge db tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("structural pins: the bridge is wired and cannot be deleted quietly", () => {
  const read = (rel: string) =>
    readFileSync(new URL(rel, import.meta.url), "utf8");

  it("heartbeat fires the bridge on blocked issues BEFORE the corrective-guard early return", () => {
    const heartbeat = read("../services/heartbeat.ts");
    expect(heartbeat).toMatch(
      /if \(issue && issue\.status === "blocked"\) \{\s*await observeCommitment\(\s*bridgeBlockedRunOutcome\(db,[\s\S]{0,400}?\)\s*;\s*\}\s*if \(decision\.kind !== "enqueue" \|\| !issue\) return;/,
    );
  });

  it("the work.blocked event exists and the push worker handles it", () => {
    const constants = read("../../../packages/shared/src/constants.ts");
    expect(constants).toContain('"conference_room.work.blocked"');
    const worker = read(
      "../../../packages/plugins/phantomagent-plugin-paperclip/src/worker.ts",
    );
    expect(worker).toMatch(
      /ctx\.events\.on\("conference_room\.work\.blocked", async \(event\) => \{\s*await handleWorkBlockedPush\(event, pushDeps\);/,
    );
  });

  it("the push copy never recites raw titles or worker text — subject + fixed copy only", () => {
    const pushSend = read(
      "../../../packages/plugins/phantomagent-plugin-paperclip/src/push-send.ts",
    );
    expect(pushSend).toContain(
      "hit a blocker on ${workSubject}. I have the details when you're ready.",
    );
    // Blocked honors the same Results-ready preference: blocked IS a result.
    expect(pushSend).toMatch(
      /planWorkBlockedPushMessages[\s\S]{0,1600}?preferences\.work_ready/,
    );
  });
});

describeEmbeddedPostgres("bridgeBlockedRunOutcome (real rows)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let roomId!: string;
  let shirley!: { id: string; name: string };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-bridge-");
    db = createDb(tempDb.connectionString);
    const company = await db
      .insert(companies)
      .values({ name: "Bridge Co", issuePrefix: "BL" })
      .returning()
      .then((rows) => rows[0]!);
    companyId = company.id;
    const room = await db
      .insert(rooms)
      .values({ companyId, title: "Proxy", kind: "conference", status: "active", createdByUserId: "founder-1" })
      .returning()
      .then((rows) => rows[0]!);
    roomId = room.id;
    const agent = await db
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
    shirley = { id: agent.id, name: agent.name };
  }, 30_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedRun(createdAt: Date): Promise<{ id: string; createdAt: Date }> {
    const row = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: shirley.id,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "succeeded",
        contextSnapshot: {},
        createdAt,
      })
      .returning()
      .then((rows) => rows[0]!);
    return { id: row.id, createdAt };
  }

  async function seedDeliveredCommitment(identifier: string) {
    const origin = await db
      .insert(roomMessages)
      .values({
        roomId,
        companyId,
        authorType: "user",
        authorUserId: "founder-1",
        body: "have the team look into it",
      })
      .returning()
      .then((rows) => rows[0]!);
    const issue = await db
      .insert(issues)
      .values({
        companyId,
        identifier,
        title: "Look into why the organization view doesn’t refresh after new agents are created",
        status: "blocked",
      })
      .returning()
      .then((rows) => rows[0]!);
    const svc = commitmentRecordService(db);
    const record = await svc.create({
      companyId,
      kind: "delegation",
      idempotencyKey: `bridge-test:${issue.id}`,
      originRoomId: roomId,
      originMessageId: origin.id,
      requestExcerpt: "have the team look into it",
      requestedAt: new Date(),
      executorAgentId: shirley.id,
    });
    await svc.linkIssue(record.id, issue.id, shirley.id);
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue", refId: issue.id, tier: "verified_result", label: identifier,
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run", refId: randomUUID(), tier: "verified_result", label: "worker run",
    });
    await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output", refId: randomUUID(), tier: "unverified_worker_claim",
      label: "found the cache invalidation path",
    });
    await svc.transitionDelivery(record.id, "delivery_pending", {
      refType: "issue_thread_interaction", refId: randomUUID(),
    });
    await svc.transitionDelivery(record.id, "delivered", {
      refType: "room_message", refId: randomUUID(),
    });
    return { issue, record };
  }

  it("the live VAN-241 shape: blocker comment -> blocked record, re-armed delivery, ONE notification, scrubbed speech", async () => {
    const { issue, record } = await seedDeliveredCommitment("BL-1");
    const run = await seedRun(new Date(Date.now() - 60_000));
    await db.insert(issueComments).values({
      companyId,
      issueId: issue.id,
      authorAgentId: shirley.id,
      body:
        "Infrastructure blocker confirmed in this heartbeat. This runtime delivered an empty workspace " +
        "with no repository checkout; the PAPERCLIP_* variables were also omitted from the process environment.",
    });

    const outcome = await bridgeBlockedRunOutcome(db, {
      issue: {
        id: issue.id,
        companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: "blocked",
        responsibleUserId: "founder-1",
      },
      run,
      agent: shirley,
    });
    expect(outcome).toMatchObject({ kind: "bridged", notified: true });

    const after = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.id, record.id))
      .then((rows) => rows[0]!);
    // Founder invariant: the newer blocked receipt supersedes "reports finishing".
    expect(after.completionState).toBe("blocked");
    expect(after.deliveryState).toBe("delivery_pending");
    expect(after.runIds).toContain(run.id);
    const blocker = after.evidence.find((e) => e.tier === "blocker");
    expect(blocker?.refType).toBe("issue_comment");
    expect(blocker?.label).toContain("Infrastructure blocker confirmed");

    // Exactly ONE notification event, carrying the spoken subject — never
    // the raw title, never worker text.
    const events = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.action, "conference_room.work.blocked"),
          eq(activityLog.entityId, issue.id),
        ),
      );
    expect(events).toHaveLength(1);
    const details = events[0]!.details as Record<string, unknown>;
    expect(details.userId).toBe("founder-1");
    expect(details.roomId).toBe(roomId);
    expect(details.workSubject).toBe("the organization view refresh issue");

    // Idempotency: a second finalizer pass loses the CAS and notifies nobody.
    const second = await bridgeBlockedRunOutcome(db, {
      issue: {
        id: issue.id,
        companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: "blocked",
        responsibleUserId: "founder-1",
      },
      run,
      agent: shirley,
    });
    expect(second.kind).toBe("skipped");
    expect(
      await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.action, "conference_room.work.blocked"),
            eq(activityLog.entityId, issue.id),
          ),
        ),
    ).toHaveLength(1);

    // The re-armed record is briefed on the next open, blocked-first, with
    // backend terms scrubbed everywhere Proxy speaks or prompts.
    const briefs = await loadReturnBriefs(db, { companyId });
    const brief = briefs.find((b) => b.issueId === issue.id)!;
    expect(brief.completionState).toBe("blocked");
    const line = renderReturnBriefGreetingLine(brief);
    expect(line).toContain("Shirley Nguyen hit a blocker on the organization view refresh issue");
    expect(line).toContain("One blocker was reported:");
    expect(line).not.toMatch(/paperclip/i);
    // The markdown's wider label cap reaches the backend-term zone: the
    // worker's "PAPERCLIP_* variables" is spoken as "workspace variables".
    const markdown = renderCommitmentBriefingMarkdown([brief])!;
    expect(markdown).not.toMatch(/paperclip/i);
    expect(markdown).toContain("workspace variables");
  });

  it("no commitment record: bridge stands down without inventing anything", async () => {
    const bare = await db
      .insert(issues)
      .values({ companyId, identifier: "BL-2", title: "Fix exports", status: "blocked" })
      .returning()
      .then((rows) => rows[0]!);
    const outcome = await bridgeBlockedRunOutcome(db, {
      issue: {
        id: bare.id,
        companyId,
        identifier: "BL-2",
        title: bare.title,
        status: "blocked",
        responsibleUserId: "founder-1",
      },
      run: await seedRun(new Date()),
      agent: shirley,
    });
    expect(outcome).toEqual({ kind: "skipped", reason: "no commitment record" });
  });

  it("no worker report in the run window: the bridge stands down — never misattributes a manual block (review P2)", async () => {
    const { issue, record } = await seedDeliveredCommitment("BL-4");
    const outcome = await bridgeBlockedRunOutcome(db, {
      issue: {
        id: issue.id,
        companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: "blocked",
        responsibleUserId: "founder-1",
      },
      run: await seedRun(new Date()),
      agent: shirley,
    });
    expect(outcome).toEqual({ kind: "skipped", reason: "no worker blocker report in the run window" });
    const after = await db
      .select()
      .from(commitmentRecords)
      .where(eq(commitmentRecords.id, record.id))
      .then((rows) => rows[0]!);
    // Untouched: still the delivered "reports finishing" state, no blocker
    // evidence invented, and nobody was told a worker hit a blocker.
    expect(after.completionState).toBe("work_completed");
    expect(after.deliveryState).toBe("delivered");
    expect(after.evidence.some((e) => e.tier === "blocker")).toBe(false);
    expect(
      await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.action, "conference_room.work.blocked"),
            eq(activityLog.entityId, issue.id),
          ),
        ),
    ).toHaveLength(0);
  });

  it("no notify target: record still transitions, notification honestly skipped", async () => {
    const { issue } = await seedDeliveredCommitment("BL-3");
    const targetlessRun = await seedRun(new Date());
    await db.insert(issueComments).values({
      companyId,
      issueId: issue.id,
      authorAgentId: shirley.id,
      body: "Blocker: repository delivery is still broken; cannot verify the fix.",
    });
    // Strip the origin author so no target can be resolved.
    await db
      .update(roomMessages)
      .set({ authorUserId: null })
      .where(eq(roomMessages.roomId, roomId));
    const outcome = await bridgeBlockedRunOutcome(db, {
      issue: {
        id: issue.id,
        companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: "blocked",
        responsibleUserId: null,
      },
      run: targetlessRun,
      agent: shirley,
    });
    expect(outcome).toMatchObject({ kind: "bridged", notified: false });
    expect(
      await db
        .select()
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, companyId),
            eq(activityLog.action, "conference_room.work.blocked"),
            eq(activityLog.entityId, issue.id),
          ),
        ),
    ).toHaveLength(0);
  });
});
