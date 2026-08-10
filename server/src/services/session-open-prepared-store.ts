/**
 * Authoritative in-memory store for prepare → commit session-open.
 * Prepare never writes room messages or marks briefs delivered.
 */
import { createHash, randomUUID } from "node:crypto";
import type { GreetingKind, SessionOpenBrief, SessionOpenWorkRef } from "./conference-room-session-open.js";
import type { ReturnBrief } from "./commitment-briefing.js";

export const PREPARE_TTL_MS = 45_000;
/** Soft host-side dedupe: ignore prepare storms from the same principal/room. */
export const PREPARE_MIN_INTERVAL_MS = 2_000;

export type PreparedSessionOpenRecord = {
  briefingId: string;
  companyId: string;
  roomId: string;
  principalId: string;
  text: string;
  textHash: string;
  greetingKind: GreetingKind;
  snapshotVersion: string;
  preparedAt: number;
  expiresAt: number;
  /** Material needed to post on commit without re-asking the client. */
  referencedWork?: SessionOpenWorkRef;
  deliveredBriefs?: readonly ReturnBrief[];
  channel: "voice" | "text";
  consumedAt?: number;
  committedMessageId?: string;
  committedText?: string;
  committedTextHash?: string;
  committedGreetingKind?: GreetingKind;
  committedOutcome?: "prepared" | "regenerated";
};

const byId = new Map<string, PreparedSessionOpenRecord>();
/** Latest briefingId per room+principal for idempotent prepare refresh. */
const latestKey = new Map<string, string>();
const lastPrepareAt = new Map<string, number>();

function roomPrincipalKey(roomId: string, principalId: string): string {
  return `${roomId}\0${principalId}`;
}

export function hashSessionOpenText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

/**
 * Fingerprint of store-backed inputs that change greeting copy.
 * Commit regenerates when this drifts from prepare.
 */
export function computeSessionOpenSnapshotVersion(input: {
  greetingKind: GreetingKind;
  brief: SessionOpenBrief;
  firstUseIntroDelivered: boolean;
  unansweredGreeting: boolean;
}): string {
  const payload = {
    greetingKind: input.greetingKind,
    firstUseIntroDelivered: input.firstUseIntroDelivered,
    unansweredGreeting: input.unansweredGreeting,
    body: input.brief.body,
    referencedWork: input.brief.referencedWork ?? null,
    deliveredBriefIds: (input.brief.deliveredBriefs ?? []).map((b) => b.recordId),
    usedSignals: input.brief.usedSignals,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function putPreparedSessionOpen(input: {
  companyId: string;
  roomId: string;
  principalId: string;
  brief: SessionOpenBrief;
  snapshotVersion: string;
  channel: "voice" | "text";
  now?: number;
}): PreparedSessionOpenRecord {
  const now = input.now ?? Date.now();
  const key = roomPrincipalKey(input.roomId, input.principalId);
  const priorId = latestKey.get(key);
  if (priorId) {
    const prior = byId.get(priorId);
    if (prior && !prior.consumedAt && prior.expiresAt > now) {
      byId.delete(priorId);
    }
  }

  const text = input.brief.body;
  const record: PreparedSessionOpenRecord = {
    briefingId: randomUUID(),
    companyId: input.companyId,
    roomId: input.roomId,
    principalId: input.principalId,
    text,
    textHash: hashSessionOpenText(text),
    greetingKind: input.brief.greetingKind,
    snapshotVersion: input.snapshotVersion,
    preparedAt: now,
    expiresAt: now + PREPARE_TTL_MS,
    referencedWork: input.brief.referencedWork,
    deliveredBriefs: input.brief.deliveredBriefs,
    channel: input.channel,
  };
  byId.set(record.briefingId, record);
  latestKey.set(key, record.briefingId);
  lastPrepareAt.set(key, now);
  return record;
}

export function getPreparedSessionOpen(briefingId: string): PreparedSessionOpenRecord | undefined {
  return byId.get(briefingId);
}

/** True when prepare should be skipped / coalesced due to recent prepare. */
export function isPrepareRateLimited(
  roomId: string,
  principalId: string,
  now = Date.now(),
): boolean {
  const at = lastPrepareAt.get(roomPrincipalKey(roomId, principalId));
  if (at == null) return false;
  return now - at < PREPARE_MIN_INTERVAL_MS;
}

export function getLatestPreparedForPrincipal(
  roomId: string,
  principalId: string,
): PreparedSessionOpenRecord | undefined {
  const id = latestKey.get(roomPrincipalKey(roomId, principalId));
  return id ? byId.get(id) : undefined;
}

export function markPreparedConsumed(
  briefingId: string,
  input: {
    messageId: string;
    text: string;
    textHash: string;
    greetingKind: GreetingKind;
    outcome: "prepared" | "regenerated";
    now?: number;
  },
): PreparedSessionOpenRecord | undefined {
  const record = byId.get(briefingId);
  if (!record) return undefined;
  record.consumedAt = input.now ?? Date.now();
  record.committedMessageId = input.messageId;
  record.committedText = input.text;
  record.committedTextHash = input.textHash;
  record.committedGreetingKind = input.greetingKind;
  record.committedOutcome = input.outcome;
  return record;
}

/** Drop unconsumed prepares for a room (chat / world-state invalidation). */
export function invalidatePreparedForRoom(roomId: string): void {
  for (const [id, record] of byId) {
    if (record.roomId !== roomId) continue;
    if (record.consumedAt) continue;
    byId.delete(id);
    const key = roomPrincipalKey(record.roomId, record.principalId);
    if (latestKey.get(key) === id) latestKey.delete(key);
  }
}

/** Test helper */
export function clearPreparedSessionOpenStoreForTests(): void {
  byId.clear();
  latestKey.clear();
  lastPrepareAt.clear();
}
