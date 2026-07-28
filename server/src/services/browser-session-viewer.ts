/**
 * Access Browser viewer mint — grant-store session authz + Phantom gateway attempt.
 * Returns Paperclip-origin streamUrl only; never exposes Phantom hosts to clients.
 */

import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { attemptPhantomBrowserViewerMint } from "./phantom-browser-viewer.js";
import { browserSessionService, type BrowserSessionDto } from "./browser-sessions.js";

export type BrowserSessionViewerStatus = "ready" | "unavailable" | "session_inactive";

export type BrowserSessionViewerResponse = {
  streamUrl: string | null;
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

function reasonFromPhantom(
  reason: "phantom_not_configured" | "phantom_viewer_not_available" | "phantom_viewer_error",
  detail?: string,
): string {
  switch (reason) {
    case "phantom_not_configured":
      return "Browser stream gateway is not configured on this workspace.";
    case "phantom_viewer_not_available":
      return detail
        ? `Live browser stream is not available yet (${detail}).`
        : "Live browser stream is not available yet — the session plane viewer is still being wired.";
    case "phantom_viewer_error":
      return detail ?? "Browser stream gateway returned an error.";
    default:
      return "Live browser stream is not available.";
  }
}

export function browserSessionViewerService(db: Db) {
  const sessions = browserSessionService(db);

  async function mintViewer(input: {
    sessionId: string;
    companyId: string;
    publicBaseUrl?: string;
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
      status: "ready",
      expiresAt: mint.expiresAt,
    };
  }

  /** v1 relay stub — proves Paperclip-origin path without faking pixels. */
  function viewerStreamUnavailable(relayToken: string): {
    status: number;
    body: Record<string, unknown>;
  } {
    return {
      status: 503,
      body: {
        error: "stream_not_ready",
        message: "Live browser stream relay is not ready yet.",
        relayToken: relayToken.slice(0, 8),
        viewerId: randomUUID(),
      },
    };
  }

  return { mintViewer, viewerStreamUnavailable };
}
