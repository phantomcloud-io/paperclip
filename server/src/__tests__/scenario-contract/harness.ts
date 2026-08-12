/**
 * Scenario Contract Suite — shared harness.
 *
 * These helpers back a PERMANENT, language-level acceptance suite whose cases
 * are the ACTUAL phrases the founder speaks to Proxy. The suite exists so the
 * bug class this week kept rediscovering by manual dogfood — the LLM owning
 * operational truth ("it's done", "reopened", "N approvals") that only durable
 * state should own — is caught structurally, in CI, forever.
 *
 * Doctrine (see docs/PROXY_OPERATING_DOCTRINE.md):
 *   LLMs decide; state machines execute; receipts prove; projections present.
 *   If the system cannot PROVE an operational claim from durable state, that
 *   claim must NOT be spoken.
 *
 * Every case here therefore asserts DURABLE OUTCOMES — the right durable object
 * changed, exactly one task exists, the right worker woke (wakeup queued), the
 * session closed (voiceDisposition idle), a notification/approval row armed —
 * and NEVER asserts on wording. Wording is the model's; durable state is the
 * contract.
 *
 * The harness drives the REAL conference-rooms route against REAL embedded
 * Postgres rows; only the model transports are faked (by the importing suite,
 * because vi.mock is file-scoped). No behavior under test lives here.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { expect } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  collectOperationalClaimEvidence,
  detectOperationalClaims,
  DURABLE_RECEIPT_KEYS,
  findUnlicensedOperationalClaims,
  OPERATIONAL_CLAIM_CLASSES,
} from "../../services/operational-claims.js";
import {
  agents,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  instanceSettings,
  ownedWorkJobs,
  roomMessages,
  rooms,
} from "@paperclipai/db";

export type Db = ReturnType<typeof createDb>;

/** Durable wake rows for an agent+reason (optionally scoped to a company). */
export async function listWakeRequests(
  db: Db,
  filter: { agentId: string; reason: string; companyId?: string },
) {
  const clauses = [
    eq(agentWakeupRequests.agentId, filter.agentId),
    eq(agentWakeupRequests.reason, filter.reason),
  ];
  if (filter.companyId) {
    clauses.push(eq(agentWakeupRequests.companyId, filter.companyId));
  }
  return db.select().from(agentWakeupRequests).where(and(...clauses));
}

/** The four engineers the delegation materializer can resolve an assignee to. */
export const SEED_ENGINEER_NAMES = [
  "MichaelDavis",
  "ShirleyNguyen",
  "SophiaGarcia",
  "JamesSmith",
] as const;

export function boardActor(input: {
  userId: string;
  companyIds: string[];
}): Express.Request["actor"] {
  return {
    type: "board",
    userId: input.userId,
    companyIds: input.companyIds,
    source: "session",
    isInstanceAdmin: false,
    memberships: input.companyIds.map((companyId) => ({
      companyId,
      status: "active",
      membershipRole: "owner",
    })),
  };
}

/** Mounts the REAL conference-rooms router with a fixed board actor. */
export async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { conferenceRoomRoutes } = await import("../../routes/conference-rooms.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", conferenceRoomRoutes(db));
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error" });
    },
  );
  return app;
}

/** Turns the conference-room multiplayer experiment on for the whole DB. */
export async function enableConferenceRooms(db: Db) {
  await db
    .update(instanceSettings)
    .set({ experimental: { enableConferenceRoomMultiplayer: true } });
}

export interface SeededScenario {
  app: express.Express;
  company: { id: string; issuePrefix: string };
  room: { id: string };
  userId: string;
}

/**
 * Seeds a founder + a Proxy conference room + a bench of idle engineers, then
 * opens the room once (which auto-creates the CEO facilitator). Returns an app
 * bound to that founder's board actor. `issuePrefix` lets a case pin the prefix
 * that the STT ID resolvers ("rerun VAN-241", "status of VAN-241") trust.
 */
export async function seedScenarioCompany(
  db: Db,
  label: string,
  opts: { issuePrefix?: string } = {},
): Promise<SeededScenario> {
  const userId = `user-${randomUUID()}`;
  // Default mirrors the PRODUCTION shape: cloud tenants are minted as "PC" +
  // 4 hex chars (middleware/auth.ts issuePrefixForCloudStack), i.e. usually
  // DIGIT-BEARING. Seeding all-letter prefixes here once hid a ship-blocking
  // inversion in the fabrication gate's prefix-scoped identifier signal.
  // 6 hex, not 4: `companies_issue_prefix_idx` is UNIQUE and this insert has no
  // conflict retry (unlike production's createCompanyWithUniquePrefix), so 4
  // hex cuts the space 256x (16.7M -> 65k) and collides. It did, in CI, within
  // one run: "duplicate key (issue_prefix)=(SC0637)". 6 hex is already
  // digit-bearing 99.8% of the time, so it exercises the production shape
  // anyway — the shorter form bought nothing and cost a flake.
  const issuePrefix =
    opts.issuePrefix ?? `SC${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const company = await db
    .insert(companies)
    .values({ name: `Scenario ${label}`, issuePrefix })
    .returning()
    .then((rows) => rows[0]!);
  await db.insert(companyMemberships).values({
    companyId: company.id,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "owner",
  });
  const room = await db
    .insert(rooms)
    .values({
      companyId: company.id,
      title: "Proxy",
      kind: "conference",
      status: "active",
      createdByUserId: userId,
    })
    .returning()
    .then((rows) => rows[0]!);
  for (const name of SEED_ENGINEER_NAMES) {
    await db.insert(agents).values({
      companyId: company.id,
      name,
      role: "engineer",
      title: "Engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      budgetMonthlyCents: 5000,
      spentMonthlyCents: 0,
    });
  }
  const actor = boardActor({ userId, companyIds: [company.id] });
  const app = await createApp(db, actor);
  // First room open auto-creates the CEO facilitator (Proxy).
  const roomRes = await request(app).get(`/api/conference-rooms/${room.id}`);
  expect(roomRes.status).toBe(200);
  return { app, company: { id: company.id, issuePrefix }, room: { id: room.id }, userId };
}

/** POST a founder utterance to the REAL facilitator stream. */
export async function speakToProxy(app: express.Express, roomId: string, body: string) {
  return request(app).post(`/api/conference-rooms/${roomId}/facilitator/stream`).send({ body });
}

export interface AgentReply {
  id: string;
  body: string;
  metadata: Record<string, unknown>;
}

/** The most recent thing Proxy actually said in the room, from durable rows. */
export async function latestAgentReply(db: Db, roomId: string): Promise<AgentReply | null> {
  const rows = await db.select().from(roomMessages).where(eq(roomMessages.roomId, roomId));
  const agentRows = rows
    .filter((row) => row.authorType === "agent")
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  const latest = agentRows[agentRows.length - 1];
  if (!latest) return null;
  return {
    id: latest.id,
    body: latest.body ?? "",
    metadata: (latest.metadata ?? {}) as Record<string, unknown>,
  };
}

/** How many Proxy-owned self-investigation jobs exist (delegation dominance:
 * a delegation turn must create ZERO). */
export async function ownedWorkRowCount(db: Db, companyId: string): Promise<number> {
  const rows = await db.select().from(ownedWorkJobs).where(eq(ownedWorkJobs.companyId, companyId));
  return rows.length;
}

export async function getCeoAgentId(db: Db, companyId: string): Promise<string> {
  const rows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const ceo = rows[0];
  if (!ceo) throw new Error("CEO facilitator was not auto-created for the room");
  return ceo.id;
}

export async function getAgentByName(db: Db, companyId: string, name: string) {
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.name, name)))
    .then((rows) => rows[0]!);
}

// ---------------------------------------------------------------------------
// The reusable invariant.
// ---------------------------------------------------------------------------

/**
 * The operational-claim CLASSIFIER and its LICENSING MAP live in the runtime
 * module `server/src/services/operational-claims.ts` — the same module the
 * receipts-or-silence gate enforces at the conference-rooms reply boundary.
 * The harness re-exports and consumes that single source of truth, so the
 * suite and the runtime cannot drift: a class added here is enforced there,
 * and vice versa. This file only adds the vitest assertion wrapper plus the
 * caller-proven `durableRecordProduced` escape hatch for surfaces that speak
 * through a durable side-effect instead of message metadata.
 *
 * Licensing semantics (per-class, see CLAIM_LICENSES in the module):
 * ambient bookkeeping (`understandingReceipt`, `knowledgeReceipt`,
 * `briefingPromptInjected`, `voiceDisposition`) licenses NOTHING — the
 * 2026-08-11 fabrication shipped wearing exactly those keys. What licenses:
 * resumeReceipt (resumed/already_running), delegationReceipt
 * (primary/materialized), briefingAnswerReceipt, statusAnswerReceipt,
 * reviewReceipt, a non-empty recommendation card (offer-shaped promises
 * only), a turn-produced ownedWorkJobId, an inline wiki answer's
 * `knowledgeDisposition: "answered_inline"` stamp (descriptive state only),
 * or a matching canonical approvals projection (counts only).
 */
export {
  collectOperationalClaimEvidence,
  detectOperationalClaims,
  DURABLE_RECEIPT_KEYS,
  findUnlicensedOperationalClaims,
  OPERATIONAL_CLAIM_CLASSES,
};

/**
 * THE reusable invariant, expressed as an assertion:
 *
 *   Every spoken operational claim in a turn must be LICENSED by durable
 *   evidence produced that turn — per claim CLASS, via the same
 *   findUnlicensedOperationalClaims the runtime gate enforces.
 *
 * Pass EITHER a facilitator reply's metadata (`receiptMetadata`) OR, for paths
 * that speak through a durable side-effect rather than message metadata (e.g. an
 * issue-thread interaction that transitions the issue and writes a disposition
 * comment), an explicit `durableRecordProduced: true` that the caller has just
 * proven against the store.
 *
 * The turn FAILS iff the spoken text asserts an operational fact and nothing
 * durable licenses that fact's class — the exact "the model said it's done /
 * reopened / N approvals with no receipt behind the words" bug this suite
 * outlaws.
 */
export function assertNoUnbackedOperationalClaims(input: {
  spokenText: string;
  receiptMetadata?: Record<string, unknown> | null;
  durableRecordProduced?: boolean;
}): void {
  const claims = detectOperationalClaims(input.spokenText ?? "");
  if (claims.length === 0) return; // No operational claim spoken — nothing to back.
  if (input.durableRecordProduced === true) return; // Caller proved the store.
  const unlicensed = findUnlicensedOperationalClaims({
    spokenText: input.spokenText ?? "",
    evidence: collectOperationalClaimEvidence(input.receiptMetadata ?? null),
  });
  expect(
    unlicensed.length === 0,
    `Operational claim(s) [${unlicensed.join(", ")}] were spoken with NO durable record behind them. ` +
      `Doctrine: if the system cannot prove an operational claim from durable state, it must not be ` +
      `spoken. Spoken text: ${JSON.stringify(input.spokenText)}`,
  ).toBe(true);
}

/** Convenience wrapper for the common case: a facilitator room-message reply. */
export function assertReplyClaimsAreBacked(reply: Pick<AgentReply, "body" | "metadata">): void {
  assertNoUnbackedOperationalClaims({
    spokenText: reply.body,
    receiptMetadata: reply.metadata,
  });
}
