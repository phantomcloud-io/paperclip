/**
 * Access Browser viewer mint — grant-store session authz + Phantom gateway attempt.
 * Returns Paperclip-origin streamUrl only; never exposes Phantom hosts to clients.
 *
 * Stream WS: realtime/browser-session-viewer-stream-ws.ts → Nest
 * GET /v1/browser-sessions/viewer/:relayToken/stream (api#279).
 * Blocked on api#279 merge for e2e against real Nest.
 */

import type { Db } from "@paperclipai/db";
import { attemptPhantomBrowserViewerMint } from "./phantom-browser-viewer.js";
import { resolvePhantomViewerStreamTarget } from "./phantom-browser-viewer-stream.js";
import { browserSessionService, type BrowserSessionDto } from "./browser-sessions.js";

export type BrowserSessionViewerStatus = "ready" | "unavailable" | "session_inactive";

export type BrowserSessionViewerResponse = {
  streamUrl: string | null;
  /** Same relayToken as streamUrl; Steel cast hop (D2). Do not open with stream at once. */
  castUrl?: string | null;
  status: BrowserSessionViewerStatus;
  expiresAt?: string;
  reason?: string;
};

function resolvePublicBaseUrl(override?: string): string | null {
  const candidate =
    override?.trim()
    || process.env.PAPERCLIP_PUBLIC_URL?.trim()
    || "";
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.hostname === "127.0.0.1") url.hostname = "localhost";
    return url.origin;
  } catch {
    return null;
  }
}

function paperclipStreamUrl(publicBaseUrl: string, relayToken: string): string {
  return `${publicBaseUrl.replace(/\/+$/, "")}/api/browser-sessions/viewer/${encodeURIComponent(relayToken)}/stream`;
}

function paperclipCastUrl(publicBaseUrl: string, relayToken: string): string {
  return `${publicBaseUrl.replace(/\/+$/, "")}/api/browser-sessions/viewer/${encodeURIComponent(relayToken)}/cast`;
}

function reasonFromPhantom(
  reason: "phantom_not_configured" | "phantom_viewer_not_available" | "phantom_viewer_error",
  _detail?: string,
): string {
  // User-facing only — never interpolate internal gateway names or HTTP details.
  switch (reason) {
    case "phantom_not_configured":
      return "Live browser stream isn't set up on this workspace yet.";
    case "phantom_viewer_not_available":
      return "Live browser stream isn't available yet — you'll see it here when it's ready.";
    case "phantom_viewer_error":
      return "Couldn't start the live browser stream. Try again in a moment.";
    default:
      return "Live browser stream isn't available.";
  }
}

export function browserSessionViewerService(db: Db) {
  const sessions = browserSessionService(db);

  async function mintViewer(input: {
    sessionId: string;
    companyId: string;
    publicBaseUrl?: string;
    /** Optional https URL for Access Browser navigate (siteLabel stays separate). */
    startUrl?: string;
    /** Optional Proxy device CSS metrics/UA for supervisor Emulation. */
    viewport?: unknown;
  }): Promise<BrowserSessionViewerResponse> {
    let row: BrowserSessionDto;
    try {
      const raw = await sessions.getOrThrow(input.sessionId);
      if (raw.companyId !== input.companyId) {
        return {
          streamUrl: null,
          status: "unavailable",
          reason: "Session belongs to another company.",
        };
      }
      row = sessions.toDto(raw);
    } catch {
      return {
        streamUrl: null,
        status: "unavailable",
        reason: "Browser session not found.",
      };
    }

    if (row.status === "revoked") {
      return {
        streamUrl: null,
        status: "session_inactive",
        reason: "Granted access was revoked.",
      };
    }

    if (row.status !== "active") {
      return {
        streamUrl: null,
        status: "session_inactive",
        reason: "Browser session is not active.",
      };
    }

    const expiresMs = new Date(row.expiresAt).getTime() - Date.now();
    if (expiresMs <= 0) {
      return {
        streamUrl: null,
        status: "session_inactive",
        reason: "Granted access has expired.",
      };
    }

    const mint = await attemptPhantomBrowserViewerMint({
      db,
      companyId: row.companyId,
      sessionId: row.id,
      profileId: row.profileId,
      host: row.host,
      siteBindingIds: row.siteBindingIds,
      // Prefer explicit startUrl; else Nest derives https://{host}/.
      startUrl: input.startUrl,
      viewport: input.viewport,
    });

    if (!mint.ok) {
      return {
        streamUrl: null,
        status: "unavailable",
        reason: reasonFromPhantom(mint.reason, mint.detail),
      };
    }

    const publicBaseUrl = resolvePublicBaseUrl(input.publicBaseUrl);
    if (!publicBaseUrl) {
      return {
        streamUrl: null,
        status: "unavailable",
        reason: "Workspace public URL is not configured for stream relay.",
      };
    }

    return {
      streamUrl: paperclipStreamUrl(publicBaseUrl, mint.relayToken),
      castUrl: paperclipCastUrl(publicBaseUrl, mint.relayToken),
      status: "ready",
      expiresAt: mint.expiresAt,
    };
  }

  /**
   * Non-upgrade HTTP GET on the Paperclip-origin stream path.
   * When Phantom is configured → 426 (dial WebSocket). Otherwise → 503.
   * Never returns Phantom hosts; WS upgrade is handled in realtime/.
   */
  async function viewerStreamHttpProbe(
    relayToken: string,
    kind: "stream" | "cast" = "stream",
  ): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    const target = await resolvePhantomViewerStreamTarget({ db, relayToken, kind });
    const prefix = (relayToken?.trim() ?? "").slice(0, 8) || undefined;
    if (!target.ok) {
      return {
        status: target.status,
        body: {
          error: target.error,
          message: target.message,
          ...(prefix ? { relayToken: prefix } : {}),
        },
      };
    }
    return {
      status: 426,
      body: {
        error: "upgrade_required",
        message:
          kind === "cast"
            ? "Access Browser cast viewer requires a WebSocket upgrade on this path"
            : "Access Browser viewer stream requires a WebSocket upgrade on this path",
        ...(prefix ? { relayToken: prefix } : {}),
      },
    };
  }

  return { mintViewer, viewerStreamHttpProbe };
}
