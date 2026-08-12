/**
 * CommitmentRecord P1 service contract (design §2, founder rulings §9).
 * Real Postgres rows; the state machines, evidence gating, idempotency, and
 * tier preservation are the invariants a later phase will lean on.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  companies,
  createDb,
  roomMessages,
  rooms,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { commitmentRecordService } from "../services/commitment-records.js";

vi.setConfig({ testTimeout: 30_000 });

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping commitment record tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("commitment record service contract", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let roomId!: string;
  let originMessageId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-commitment-records-");
    db = createDb(tempDb.connectionString);
    const company = await db
      .insert(companies)
      .values({ name: "Commitment Co", issuePrefix: "CR" })
      .returning()
      .then((rows) => rows[0]!);
    companyId = company.id;
    const room = await db
      .insert(rooms)
      .values({
        companyId,
        title: "Proxy",
        kind: "conference",
        status: "active",
        createdByUserId: "user-1",
      })
      .returning()
      .then((rows) => rows[0]!);
    roomId = room.id;
    const message = await db
      .insert(roomMessages)
      .values({
        roomId,
        companyId,
        authorType: "user",
        authorUserId: "user-1",
        body: "Have the engineering team look into the refresh bug",
      })
      .returning()
      .then((rows) => rows[0]!);
    originMessageId = message.id;
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup(db);
  });

  function baseCreate(key: string) {
    return commitmentRecordService(db).create({
      companyId,
      kind: "delegation",
      idempotencyKey: key,
      originRoomId: roomId,
      originMessageId,
      requestExcerpt: "Have the engineering team look into the refresh bug",
      requestedAt: new Date(),
    });
  }

  it("create is idempotent on idempotencyKey", async () => {
    const a = await baseCreate("idem-1");
    const b = await baseCreate("idem-1");
    expect(b.id).toBe(a.id);
    expect(a.completionState).toBe("promised");
    expect(a.deliveryState).toBe("undelivered");
    expect(a.returnAddress.originMessageId).toBe(originMessageId);
  });

  it("walks the legal completion chain, appending tiered evidence at every step", async () => {
    const svc = commitmentRecordService(db);
    const record = await baseCreate("chain-1");
    const created = await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: randomUUID(),
      tier: "verified_result",
      label: "CR-1",
    });
    expect(created?.completionState).toBe("work_created");
    const executing = await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: randomUUID(),
      tier: "verified_result",
    });
    expect(executing?.completionState).toBe("executing");
    const done = await svc.transitionCompletion(record.id, "work_completed", {
      refType: "heartbeat_run_output",
      refId: randomUUID(),
      tier: "unverified_worker_claim",
      label: "worker report",
    });
    expect(done?.completionState).toBe("work_completed");
    expect(done?.evidence).toHaveLength(3);
    // Tier preservation: the worker claim is stored at its tier, never promoted.
    expect(done?.evidence[2]?.tier).toBe("unverified_worker_claim");
    expect(done?.evidence.map((e) => e.tier)).toEqual([
      "verified_result",
      "verified_result",
      "unverified_worker_claim",
    ]);
  });

  it("records delivery evidence the accept-path gate will trust", async () => {
    // The other half of the delivery lane's contract. issue-thread-interactions.ts's
    // hasTrustedDeliveryEvidence scans evidence[] for a `verified_result` ref whose refType
    // is one of repository_pushed / commit_created / pull_request / delivery_verified. That
    // gate has been correct since it was written and has never once matched, because nothing
    // produced these refTypes (they trace to a single commit in this repo's history: the
    // contract definition itself). This asserts the row shape the producer now writes.
    const svc = commitmentRecordService(db);
    const record = await baseCreate("delivery-evidence-1");

    await svc.appendEvidence(record.id, {
      refType: "commit_created",
      refId: "1d78e06936656b31ec72e2b5230247f02bef6671",
      tier: "verified_result",
      label: "1d78e069 fix(ui): refresh org after agent creation",
    });
    await svc.appendEvidence(record.id, {
      refType: "repository_pushed",
      refId: "Org/paperclip@refs/heads/fix/org-refresh-after-agent-creation",
      tier: "verified_result",
      label: "1d78e069 on refs/heads/fix/org-refresh-after-agent-creation (confirmed by ls-remote)",
    });

    const after = await svc.getById(record.id);
    const delivery = (after?.evidence ?? []).filter((e) =>
      ["repository_pushed", "commit_created"].includes(e.refType),
    );
    expect(delivery).toHaveLength(2);
    // refType, tier AND label survive verbatim. transitionDelivery would have overwritten
    // label with the constant "delivery receipt", which is why the producer uses
    // appendEvidence — and why it leaves deliveryState (which means "the founder has been
    // briefed", not "the code shipped") entirely alone.
    expect(delivery.every((e) => e.tier === "verified_result")).toBe(true);
    expect(delivery.find((e) => e.refType === "repository_pushed")?.label).toContain("ls-remote");

    // The predicate the accept path evaluates, asserted directly.
    expect(
      (after?.evidence ?? []).some(
        (e) => e.tier === "verified_result" && e.refType === "repository_pushed",
      ),
    ).toBe(true);
    // Recording shipped code must NOT move deliveryState: that lane means "briefed".
    expect(after?.deliveryState).toBe("undelivered");

    // Idempotent on (refType, refId). Run finalization is re-entrant — the
    // delegated-run-review interaction is idempotent and RETURNS the existing row rather
    // than throwing, so a re-finalized run reaches these writes a second time. Unguarded,
    // the jsonb array grew without bound and duplicates crowded the genuinely distinct
    // facts out of the founder's briefing, which renders only the first few labels.
    // A real replay re-runs the same evaluator over the same resultJson, so it produces a
    // byte-identical entry. The delivery seam opts into dedupe; nothing else does.
    await svc.appendEvidence(
      record.id,
      {
        refType: "repository_pushed",
        refId: "Org/paperclip@refs/heads/fix/org-refresh-after-agent-creation",
        tier: "verified_result",
        label: "1d78e069 on refs/heads/fix/org-refresh-after-agent-creation (confirmed by ls-remote)",
      },
      { dedupe: true },
    );
    const afterReplay = await svc.getById(record.id);
    expect(
      (afterReplay?.evidence ?? []).filter((e) => e.refType === "repository_pushed"),
    ).toHaveLength(1);
    expect(
      (afterReplay?.evidence ?? []).find((e) => e.refType === "repository_pushed")?.label,
    ).toContain("ls-remote");
  });

  it("does not dedupe by default, so genuinely repeated events all survive", async () => {
    // The resume lane appends issue_reopened / issue_resumed / issue_resume_wake_failed
    // against the SAME issue id every time they occur, and issue_resume_wake_failed's
    // label is a CONSTANT — so any content-based guard erases the second and every later
    // occurrence. A repeated wake failure is exactly what an operator needs to see twice.
    const svc = commitmentRecordService(db);
    const record = await baseCreate("repeat-evidence-1");
    const issueId = randomUUID();

    for (const label of ["resumed by Shirley", "resumed by Dana", "resumed by Dana"]) {
      await svc.appendEvidence(record.id, {
        refType: "issue_resumed",
        refId: issueId,
        tier: "verified_result",
        label,
      });
    }
    // Identical label, repeated: still a real second failure, not a replay.
    for (let i = 0; i < 2; i++) {
      await svc.appendEvidence(record.id, {
        refType: "issue_resume_wake_failed",
        refId: issueId,
        tier: "blocker",
        label: "wake failed",
      });
    }

    const after = await svc.getById(record.id);
    expect(
      (after?.evidence ?? []).filter((e) => e.refType === "issue_resumed").map((e) => e.label),
    ).toEqual(["resumed by Shirley", "resumed by Dana", "resumed by Dana"]);
    expect(
      (after?.evidence ?? []).filter((e) => e.refType === "issue_resume_wake_failed"),
    ).toHaveLength(2);
  });

  it("refuses illegal completion transitions and appends nothing", async () => {
    const svc = commitmentRecordService(db);
    const record = await baseCreate("illegal-1");
    const skipped = await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: randomUUID(),
      tier: "verified_result",
    });
    expect(skipped).toBeNull();
    const after = await svc.getById(record.id);
    expect(after?.completionState).toBe("promised");
    expect(after?.evidence).toHaveLength(0);

    // Terminal states are terminal.
    await svc.transitionCompletion(record.id, "cannot", {
      refType: "note",
      refId: randomUUID(),
      tier: "blocker",
    });
    const revived = await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: randomUUID(),
      tier: "verified_result",
    });
    expect(revived).toBeNull();
  });

  it("delivery is a separate machine with its own legal chain", async () => {
    const svc = commitmentRecordService(db);
    const record = await baseCreate("delivery-1");
    // Cannot jump to delivered.
    expect(
      await svc.transitionDelivery(record.id, "delivered", {
        refType: "room_message",
        refId: randomUUID(),
      }),
    ).toBeNull();
    const pending = await svc.transitionDelivery(record.id, "delivery_pending", {
      refType: "issue_thread_interaction",
      refId: randomUUID(),
    });
    expect(pending?.deliveryState).toBe("delivery_pending");
    // Completion state untouched by delivery transitions.
    expect(pending?.completionState).toBe("promised");
    const delivered = await svc.transitionDelivery(record.id, "delivered", {
      refType: "room_message",
      refId: randomUUID(),
    });
    expect(delivered?.deliveryState).toBe("delivered");
  });

  it("CAS: concurrent transitions from the same state let exactly ONE win (review S1 race shape)", async () => {
    const svc = commitmentRecordService(db);
    const record = await baseCreate("race-1");
    await svc.transitionCompletion(record.id, "work_created", {
      refType: "issue",
      refId: randomUUID(),
      tier: "verified_result",
    });
    await svc.transitionCompletion(record.id, "executing", {
      refType: "heartbeat_run",
      refId: randomUUID(),
      tier: "verified_result",
    });
    // Two IDENTICAL transitions racing: the CAS lets exactly one apply its
    // evidence. (Since the blocked-return lane, work_completed -> blocked is
    // a LEGAL sequential supersession — no longer a race shape.)
    const [a, b] = await Promise.all([
      svc.transitionCompletion(record.id, "work_completed", {
        refType: "heartbeat_run_output",
        refId: randomUUID(),
        tier: "unverified_worker_claim",
      }),
      svc.transitionCompletion(record.id, "work_completed", {
        refType: "heartbeat_run_output",
        refId: randomUUID(),
        tier: "unverified_worker_claim",
      }),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1);
    const finalRow = await svc.getById(record.id);
    expect(finalRow?.completionState).toBe("work_completed");
    // The loser appended no evidence: 2 chain steps + exactly 1 winner ref.
    expect(finalRow?.evidence).toHaveLength(3);

    // Founder invariant (blocked-return): a newer blocked outcome SUPERSEDES
    // the reported completion — sequentially legal, never a race artifact.
    const superseded = await svc.transitionCompletion(record.id, "blocked", {
      refType: "issue_comment",
      refId: randomUUID(),
      tier: "blocker",
      label: "worker environment still missing the repository",
    });
    expect(superseded?.completionState).toBe("blocked");

    // Same guarantee on the delivery machine.
    const [c, d] = await Promise.all([
      svc.transitionDelivery(record.id, "delivery_pending", {
        refType: "issue_thread_interaction",
        refId: randomUUID(),
      }),
      svc.transitionDelivery(record.id, "delivery_pending", {
        refType: "issue_thread_interaction",
        refId: randomUUID(),
      }),
    ]);
    expect([c, d].filter(Boolean)).toHaveLength(1);
  });

  it("appendRun and appendInteraction deduplicate and set the disposition", async () => {
    const svc = commitmentRecordService(db);
    const record = await baseCreate("links-1");
    const runId = randomUUID();
    await svc.appendRun(record.id, runId);
    await svc.appendRun(record.id, runId);
    const interactionId = randomUUID();
    await svc.appendInteraction(record.id, interactionId);
    const row = await svc.getById(record.id);
    expect(row?.runIds).toEqual([runId]);
    expect(row?.interactionIds).toEqual([interactionId]);
    expect(row?.dispositionInteractionId).toBe(interactionId);
  });
});

describe("structural pins: the observe-only seams cannot be deleted quietly", () => {
  const here = new URL(".", import.meta.url).pathname;

  it("the heartbeat handoff seam attaches run, tiers, disposition, and delivery_pending", () => {
    const heartbeat = readFileSync(`${here}../services/heartbeat.ts`, "utf-8");
    const seam = heartbeat.slice(heartbeat.indexOf("delegated-run-review:"));
    expect(seam).toContain("appendRun(record.id, run.id)");
    expect(seam).toContain('"unverified_worker_claim"');
    expect(seam).toContain('transitionDelivery(record.id, "delivery_pending"');
    expect(seam).toContain("appendInteraction(record.id, reviewNotice.id)");
  });

  it("the accept seam links the issue with the real executor and platform-fact evidence", () => {
    const service = readFileSync(`${here}../services/conference-rooms.ts`, "utf-8");
    expect(service).toMatch(
      /findByRecommendationMessageId\(message\.id\)[\s\S]{0,600}linkIssue\(record\.id, issue\.id, issue\.assigneeAgentId \?\? null\)[\s\S]{0,400}"work_created"/,
    );
  });

  it("the route seams create delegation, offer, and self_investigation records", () => {
    const route = readFileSync(`${here}../routes/conference-rooms.ts`, "utf-8");
    expect(route).toContain('idempotencyKey: `delegation:${userMessage.id}`');
    expect(route).toContain('idempotencyKey: `offer:${userMessage.id}`');
    expect(route).toContain("idempotencyKey: `self_investigation:${jobId}`");
  });
});
