/**
 * Nest LiveSessionSummary inventory broker — Proxy Live Sessions wire.
 *
 * Reuses Access Browser Application JWT mint (`phantom-application-auth`):
 *   POST {phantomApiUrl}/v1/auth/application/token
 *   GET  {phantomApiUrl}/v1/applications/{applicationId}/browser-sessions/live
 *
 * Contract: docs/engineering/BROWSER_SESSION_LIVE_SESSION_SUMMARY_CONTRACT.md
 * Call path: Proxy → Paperclip → Nest → supervisor (Proxy never dials supervisor).
 * Option 2: Live Sessions ≠ Authorized Applications.
 * ≠ readyForRealSite.
 */

import type { Db } from "@paperclipai/db";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  phantomApplicationId,
  readPhantomPluginConfig,
} from "./phantom-application-auth.js";

export type LiveSessionStatus =
  | "HYDRATING"
  | "ACTIVE"
  | "TAKEOVER"
  | "PARKING"
  | "REVOKING";

export type LiveSessionSummary = {
  logicalSessionId: string;
  profileId: string;
  applicationClientId?: string;
  siteBindingId?: string;
  status: LiveSessionStatus;
  startedAt: string;
  lastActivityAt: string;
  viewerConnected: boolean;
  agentAttached: boolean;
  runtimeId: string;
  source: "supervisor";
};

export type LiveSessionInventoryResponse = {
  sessions: LiveSessionSummary[];
  listedAt: string;
};

export type PhantomLiveSessionsResult =
  | {
      ok: true;
      sessions: LiveSessionSummary[];
      listedAt: string;
    }
  | {
      ok: false;
      reason: "phantom_not_configured" | "phantom_live_sessions_error";
      detail?: string;
      status?: number;
    };

const LIVE_STATUSES = new Set<LiveSessionStatus>([
  "HYDRATING",
  "ACTIVE",
  "TAKEOVER",
  "PARKING",
  "REVOKING",
]);

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function mapSummary(raw: unknown): LiveSessionSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const logicalSessionId = asTrimmedString(row.logicalSessionId);
  const profileId = asTrimmedString(row.profileId);
  const runtimeId = asTrimmedString(row.runtimeId);
  const startedAt = asTrimmedString(row.startedAt);
  const lastActivityAt = asTrimmedString(row.lastActivityAt);
  const statusRaw = asTrimmedString(row.status);
  if (!logicalSessionId || !profileId || !runtimeId || !startedAt || !lastActivityAt) {
    return null;
  }
  if (!statusRaw || !LIVE_STATUSES.has(statusRaw as LiveSessionStatus)) return null;
  // Contract: Nest inventory is always supervisor-backed. Reject forged proxy_local_ws.
  if (row.source !== "supervisor") return null;

  const summary: LiveSessionSummary = {
    logicalSessionId,
    profileId,
    status: statusRaw as LiveSessionStatus,
    startedAt,
    lastActivityAt,
    viewerConnected: row.viewerConnected === true,
    agentAttached: row.agentAttached === true,
    runtimeId,
    source: "supervisor",
  };
  const applicationClientId = asTrimmedString(row.applicationClientId);
  if (applicationClientId) summary.applicationClientId = applicationClientId;
  const siteBindingId = asTrimmedString(row.siteBindingId);
  if (siteBindingId) summary.siteBindingId = siteBindingId;
  return summary;
}

/**
 * WHY coalesce: Proxy Live Sessions fans into this endpoint. Under dogfood, Nest saw
 * ~5+ req/s of GET …/browser-sessions/live, each rebuilding a K8s client + reading
 * supervisor secrets — starving web BFF org-units (ConnectTimeout to api:8000).
 * Short TTL + in-flight share collapses N concurrent clients to one Nest trip.
 */
const LIVE_SESSIONS_COALESCE_TTL_MS = 3_000;

type LiveSessionsCacheEntry = {
  expiresAt: number;
  result: PhantomLiveSessionsResult;
};

const liveSessionsResultCache = new Map<string, LiveSessionsCacheEntry>();
const liveSessionsInflight = new Map<string, Promise<PhantomLiveSessionsResult>>();

function liveSessionsCacheKey(profileId?: string, siteBindingId?: string): string {
  return `${profileId?.trim() ?? ""}|${siteBindingId?.trim() ?? ""}`;
}

/** Test-only — clears coalesce caches between cases. */
export function resetPhantomLiveSessionsListCacheForTests(): void {
  liveSessionsResultCache.clear();
  liveSessionsInflight.clear();
}

export async function attemptPhantomLiveSessionsList(input: {
  db: Db;
  profileId?: string;
  siteBindingId?: string;
}): Promise<PhantomLiveSessionsResult> {
  const key = liveSessionsCacheKey(input.profileId, input.siteBindingId);
  const now = Date.now();
  const cached = liveSessionsResultCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  const pending = liveSessionsInflight.get(key);
  if (pending) {
    return pending;
  }

  const promise = fetchPhantomLiveSessionsList(input)
    .then((result) => {
      liveSessionsResultCache.set(key, {
        expiresAt: Date.now() + LIVE_SESSIONS_COALESCE_TTL_MS,
        result,
      });
      return result;
    })
    .finally(() => {
      liveSessionsInflight.delete(key);
    });

  liveSessionsInflight.set(key, promise);
  return promise;
}

async function fetchPhantomLiveSessionsList(input: {
  db: Db;
  profileId?: string;
  siteBindingId?: string;
}): Promise<PhantomLiveSessionsResult> {
  const config = await readPhantomPluginConfig(input.db);
  if (!isPhantomConfigReady(config)) {
    return { ok: false, reason: "phantom_not_configured" };
  }

  let token: string;
  try {
    token = await authenticatePhantomApplicationClient(config);
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_live_sessions_error",
      detail: err instanceof Error ? err.message : "Phantom application auth failed",
      status: 502,
    };
  }

  const baseUrl = phantomApiBaseUrl(config);
  const applicationId = phantomApplicationId(config);
  const qs = new URLSearchParams();
  if (input.profileId?.trim()) qs.set("profileId", input.profileId.trim());
  if (input.siteBindingId?.trim()) qs.set("siteBindingId", input.siteBindingId.trim());
  const query = qs.toString();
  const url =
    `${baseUrl}/v1/applications/${encodeURIComponent(applicationId)}/browser-sessions/live` +
    (query ? `?${query}` : "");

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Cache-Control": "no-store",
        "X-Phantom-Source": "paperclip-browser-live-sessions",
      },
    });
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_live_sessions_error",
      detail: err instanceof Error ? err.message : "Phantom live sessions request failed",
      status: 502,
    };
  }

  if (!response.ok) {
    let detail = `Phantom live sessions failed with status ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string; code?: string };
      detail = errBody.message ?? errBody.error ?? errBody.code ?? detail;
    } catch {
      // keep status text
    }
    return {
      ok: false,
      reason: "phantom_live_sessions_error",
      detail,
      status: response.status,
    };
  }

  let body: { sessions?: unknown; listedAt?: unknown };
  try {
    body = (await response.json()) as { sessions?: unknown; listedAt?: unknown };
  } catch {
    return {
      ok: false,
      reason: "phantom_live_sessions_error",
      detail: "Phantom live sessions returned non-JSON body",
      status: 502,
    };
  }

  if (!Array.isArray(body.sessions)) {
    return {
      ok: false,
      reason: "phantom_live_sessions_error",
      detail: "Phantom live sessions missing sessions array",
      status: 502,
    };
  }

  const sessions = body.sessions
    .map(mapSummary)
    .filter((row): row is LiveSessionSummary => row !== null);
  const listedAt =
    asTrimmedString(body.listedAt) ?? new Date().toISOString();

  return { ok: true, sessions, listedAt };
}
