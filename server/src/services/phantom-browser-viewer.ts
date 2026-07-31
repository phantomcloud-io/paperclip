/**
 * Server-side Phantom browser viewer mint — same application credentials as
 * stream-via-phantom.ts (LLM chat). Does not reuse the chat stream endpoint.
 *
 * Mint uses Application JWT. Nest stream auth is relayToken-only (capability);
 * Paperclip proxies that path in realtime/browser-session-viewer-stream-ws.ts.
 */

import type { Db } from "@paperclipai/db";
import {
  authenticatePhantomApplicationClient,
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
  phantomApplicationId,
} from "./phantom-application-auth.js";

export type PhantomViewerMintInput = {
  db: Db;
  companyId: string;
  sessionId: string;
  profileId: string;
  host: string;
  siteBindingIds: string[];
  /**
   * Optional Access Browser start URL.
   * WHY: host alone yields https://{host}/; explicit startUrl lets dogfood open
   * google.com while siteLabel remains a product label. Not HydrationGrant.
   */
  startUrl?: string;
  /** Optional Proxy device CSS metrics/UA forwarded to Nest → supervisor. */
  viewport?: unknown;
};

export type PhantomViewerMintResult =
  | {
      ok: true;
      /** Opaque relay token — never a Phantom host URL. */
      relayToken: string;
      expiresAt: string;
    }
  | {
      ok: false;
      reason:
        | "phantom_not_configured"
        | "phantom_viewer_not_available"
        | "phantom_viewer_error";
      detail?: string;
    };

type PhantomViewerResponse = {
  relayToken?: unknown;
  viewerToken?: unknown;
  expiresAt?: unknown;
  streamUrl?: unknown;
};

function pickRelayToken(body: PhantomViewerResponse): string | null {
  if (typeof body.relayToken === "string" && body.relayToken.trim()) {
    return body.relayToken.trim();
  }
  if (typeof body.viewerToken === "string" && body.viewerToken.trim()) {
    return body.viewerToken.trim();
  }
  return null;
}

/**
 * Attempt POST /v1/applications/{applicationClientId}/browser-sessions/viewer on Phantom.
 * Returns null-safe unavailable result when the API is absent or misconfigured.
 */
export async function attemptPhantomBrowserViewerMint(
  input: PhantomViewerMintInput,
): Promise<PhantomViewerMintResult> {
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
      reason: "phantom_viewer_error",
      detail: err instanceof Error ? err.message : "Phantom application auth failed",
    };
  }

  const baseUrl = phantomApiBaseUrl(config);
  const applicationId = phantomApplicationId(config);
  const requestBody = {
    applicationId,
    tenantId: input.companyId,
    sessionId: input.sessionId,
    profileId: input.profileId,
    host: input.host,
    siteBindingIds: input.siteBindingIds,
    ...(input.startUrl?.trim() ? { startUrl: input.startUrl.trim() } : {}),
    ...(input.viewport && typeof input.viewport === "object" && !Array.isArray(input.viewport)
      ? { viewport: input.viewport }
      : {}),
  };

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/applications/${encodeURIComponent(applicationId)}/browser-sessions/viewer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-browser-viewer",
      },
      body: JSON.stringify(requestBody),
    });
  } catch (err) {
    return {
      ok: false,
      reason: "phantom_viewer_error",
      detail: err instanceof Error ? err.message : "Phantom viewer request failed",
    };
  }

  if (response.status === 404 || response.status === 501 || response.status === 405) {
    return {
      ok: false,
      reason: "phantom_viewer_not_available",
      detail: `Phantom viewer API returned ${response.status}`,
    };
  }

  if (!response.ok) {
    let detail = `Phantom viewer mint failed with status ${response.status}`;
    try {
      const errBody = (await response.json()) as { message?: string; error?: string };
      detail = errBody.message ?? errBody.error ?? detail;
    } catch {
      // ignore parse errors
    }
    return { ok: false, reason: "phantom_viewer_error", detail };
  }

  let body: PhantomViewerResponse;
  try {
    body = (await response.json()) as PhantomViewerResponse;
  } catch {
    return {
      ok: false,
      reason: "phantom_viewer_error",
      detail: "Phantom viewer mint returned non-JSON body",
    };
  }

  const relayToken = pickRelayToken(body);
  if (!relayToken) {
    return {
      ok: false,
      reason: "phantom_viewer_not_available",
      detail: "Phantom viewer mint returned no relay token",
    };
  }

  const expiresAt =
    typeof body.expiresAt === "string" && body.expiresAt.trim()
      ? body.expiresAt.trim()
      : new Date(Date.now() + 15 * 60 * 1000).toISOString();

  return { ok: true, relayToken, expiresAt };
}
