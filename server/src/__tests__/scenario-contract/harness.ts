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
  agents,
  companies,
  companyMemberships,
  createDb,
  instanceSettings,
  ownedWorkJobs,
  roomMessages,
  rooms,
} from "@paperclipai/db";

export type Db = ReturnType<typeof createDb>;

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
 * Operational-claim classes: prose that asserts an operational FACT about the
 * work object. Speaking any of these is legitimate ONLY when a durable record
 * produced the same turn backs it. A question, a promise ("I'll look into it"),
 * or small talk asserts no operational fact and needs no backing.
 */
// Deliberately broad: the whole point is to catch an LLM narrating operational
// truth, and LLMs paraphrase. Missing a paraphrase is a false NEGATIVE (a real
// claim slips through unbacked), so the classes err toward recall.
const SPELLED_COUNT =
  "one|two|three|four|five|six|seven|eight|nine|ten|a\\s+few|a\\s+couple(?:\\s+of)?|several|multiple|many";
export const OPERATIONAL_CLAIM_CLASSES: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: "completion",
    re: /\b(?:already\s+done|is\s+done|are\s+done|marked\s+(?:it\s+)?done|finished|completed|shipped|delivered|wrapped(?:\s+up)?|taken\s+care\s+of|handled\s+(?:it|that)|all\s+set|good\s+to\s+go|sorted|it'?s\s+(?:live|ready|done|complete))\b/i,
  },
  {
    name: "reopen_or_resume",
    re: /\b(?:reopened|re-?opening|resuming|resumed|rerunning|re-?ran|re-?dispatch(?:ed)?|picking\s+it\s+back\s+up|sent\s+back|back\s+up\s+now)\b/i,
  },
  {
    name: "creation",
    re: /\b(?:created\s+(?:a|the)\s+task|filed\s+(?:a|the|it)|opened\s+(?:a|the)\s+task|drafted\s+(?:a|the)\s+card|new\s+task\s+is\s+ready)\b/i,
  },
  {
    name: "assignment",
    re: /\b(?:reassigned|handed\s+(?:it|this|that)\s+to|moved\s+it\s+to)\b/i,
  },
  {
    name: "count",
    re: new RegExp(
      `\\b(?:\\d+|${SPELLED_COUNT})\\s+(?:approvals?|tasks?|issues?|items?|reviews?|cards?)\\b`,
      "i",
    ),
  },
  {
    // Present-tense operational STATE: "X is currently assigned to rerun ...",
    // "she's investigating", "findings from her investigation". Added for the
    // 2026-08-11 production failure, where a truncated utterance ("on van 241.")
    // drew a fabricated in-flight narrative — no resume receipt, no wakeup, no
    // run — that none of the action-verb classes above matched. A statement
    // that a worker IS doing something is as much an operational fact as a
    // statement that something was done.
    name: "in_flight_work",
    re: /\b(?:is|are|was|were)\s+(?:currently\s+|now\s+|already\s+)?assigned\s+to\b|\bcurrently\s+(?:assigned|investigating|running|working|looking\s+into)\b|\b(?:is|are)\s+(?:currently\s+|now\s+|already\s+)?(?:investigating|working\s+on|looking\s+into)\b|\bfindings\s+from\s+(?:her|his|their|its|the)\s+(?:investigation|run|work)\b/i,
  },
];

/** Metadata keys the deterministic (state-machine) paths attach when — and only
 * when — they took a durable action. Their presence is the receipt that a
 * durable path, not the model, authored the turn's operational content.
 *
 * Deliberately EXCLUDED (2026-08-11 fixture): `understandingReceipt` and
 * `knowledgeReceipt`. Both are AMBIENT — attached on essentially every
 * facilitator turn to prove context was assembled, not that anything
 * operational happened. Counting them as backing made the invariant VACUOUS
 * on real route replies: the verbatim production fabrication ("Shirley Nguyen
 * is currently assigned to rerun ...") arrived wearing a passthrough
 * knowledgeReceipt (topScore 0.8), an understandingReceipt (verdict
 * "proceed"), and briefingPromptInjected — like every other turn — and
 * passed as "backed". What DOES license, beyond these keys: a non-empty
 * `recommendation`, a turn-produced `ownedWorkJobId`, an inline wiki answer
 * (`knowledgeDisposition: "answered_inline"`), or the caller-proven
 * `durableRecordProduced` escape hatch — see `hasDurableReceipt`. */
export const DURABLE_RECEIPT_KEYS: ReadonlyArray<string> = [
  "delegationReceipt",
  "resumeReceipt",
  "briefingAnswerReceipt",
  "statusAnswerReceipt",
  "reviewReceipt",
];

export function detectOperationalClaims(text: string): string[] {
  return OPERATIONAL_CLAIM_CLASSES.filter((c) => c.re.test(text)).map((c) => c.name);
}

/** A receipt only backs a claim when it is a real, non-empty record — a bare
 * `true`/`false`/`""` or an empty `{}` is not proof anything durable happened. */
function isMeaningfulReceipt(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function hasDurableReceipt(metadata: Record<string, unknown> | null | undefined): boolean {
  if (!metadata) return false;
  if (isMeaningfulReceipt(metadata.recommendation)) return true;
  // An enqueued self-investigation is durable work this turn produced; the
  // job id is its receipt (the route attaches it only on the enqueue path).
  if (typeof metadata.ownedWorkJobId === "string" && metadata.ownedWorkJobId.length > 0) {
    return true;
  }
  // An inline wiki answer's content is a projection of durable chunks; the
  // route stamps `knowledgeDisposition` ONLY on that path. The ambient
  // `knowledgeReceipt` object itself (passthrough/miss bookkeeping) never
  // licenses anything — see DURABLE_RECEIPT_KEYS.
  if (metadata.knowledgeDisposition === "answered_inline") return true;
  return DURABLE_RECEIPT_KEYS.some((key) => isMeaningfulReceipt(metadata[key]));
}

/**
 * THE reusable invariant, expressed as an assertion:
 *
 *   Every spoken operational claim in a turn must be backed by a durable record
 *   produced that turn.
 *
 * Pass EITHER a facilitator reply's metadata (`receiptMetadata`) OR, for paths
 * that speak through a durable side-effect rather than message metadata (e.g. an
 * issue-thread interaction that transitions the issue and writes a disposition
 * comment), an explicit `durableRecordProduced: true` that the caller has just
 * proven against the store.
 *
 * The turn FAILS iff the spoken text asserts an operational fact and nothing
 * durable backs it — the exact "the model said it's done / reopened / N
 * approvals with no receipt behind the words" bug this suite outlaws.
 */
export function assertNoUnbackedOperationalClaims(input: {
  spokenText: string;
  receiptMetadata?: Record<string, unknown> | null;
  durableRecordProduced?: boolean;
}): void {
  const claims = detectOperationalClaims(input.spokenText ?? "");
  if (claims.length === 0) return; // No operational claim spoken — nothing to back.
  const backed = input.durableRecordProduced === true || hasDurableReceipt(input.receiptMetadata);
  expect(
    backed,
    `Operational claim(s) [${claims.join(", ")}] were spoken with NO durable record behind them. ` +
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
