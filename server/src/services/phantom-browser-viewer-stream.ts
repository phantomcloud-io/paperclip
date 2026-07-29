/**
 * Paperclip → Phantom Nest Access Browser viewer stream seam.
 *
 * Nest contract (api#279): GET /v1/browser-sessions/viewer/:relayToken/stream
 * Auth on Nest: opaque relayToken only (capability). Application JWT is used
 * for mint/bind — not required on the stream dial.
 *
 * Paperclip never returns Phantom hosts to clients; streamUrl stays
 * Paperclip-origin and this module dials Nest server-side.
 */

import { createRequire } from "node:module";
import {
  isPhantomConfigReady,
  phantomApiBaseUrl,
  readPhantomPluginConfig,
  type PhantomPluginConfig,
} from "./phantom-application-auth.js";
import type { Db } from "@paperclipai/db";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws") as {
  WebSocket: {
    new (url: string, options?: { headers?: Record<string, string> }): PhantomViewerWs;
    OPEN: number;
    CLOSED: number;
  };
};

export interface PhantomViewerWs {
  readyState: number;
  send(data: unknown, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  off(event: "open", listener: () => void): void;
  off(event: "error", listener: (err: Error) => void): void;
}

/** Paperclip-origin path for Access Browser viewer byte-relay. */
export const PAPERCLIP_VIEWER_STREAM_PATH_RE =
  /^\/api\/browser-sessions\/viewer\/([^/?#]+)\/stream\/?$/;

export function parsePaperclipViewerStreamPath(
  urlPath: string | undefined,
): { relayToken: string } | null {
  if (!urlPath) return null;
  const pathOnly = urlPath.split("?")[0] ?? "";
  const match = PAPERCLIP_VIEWER_STREAM_PATH_RE.exec(pathOnly);
  if (!match) return null;
  let relayToken = "";
  try {
    relayToken = decodeURIComponent(match[1] ?? "").trim();
  } catch {
    return null;
  }
  return relayToken ? { relayToken } : null;
}

export function httpBaseToWsUrl(httpBase: string): string {
  const trimmed = httpBase.replace(/\/+$/, "");
  if (trimmed.startsWith("https://")) {
    return `wss://${trimmed.slice("https://".length)}`;
  }
  if (trimmed.startsWith("http://")) {
    return `ws://${trimmed.slice("http://".length)}`;
  }
  return trimmed;
}

/**
 * Nest stream URL — server-side only. Never put this in mint JSON / streamUrl.
 */
export function buildPhantomViewerStreamWsUrl(
  phantomApiUrl: string,
  relayToken: string,
): string {
  const wsBase = httpBaseToWsUrl(phantomApiUrl.replace(/\/+$/, ""));
  return `${wsBase}/v1/browser-sessions/viewer/${encodeURIComponent(relayToken)}/stream`;
}

export type ResolvePhantomViewerStreamTargetResult =
  | { ok: true; wsUrl: string }
  | {
      ok: false;
      reason: "phantom_not_configured" | "invalid_relay_token";
      status: number;
      error: string;
      message: string;
    };

export async function resolvePhantomViewerStreamTarget(input: {
  db: Db;
  relayToken: string;
  /** Test seam — skip plugin registry. */
  config?: PhantomPluginConfig | null;
}): Promise<ResolvePhantomViewerStreamTargetResult> {
  const token = input.relayToken?.trim() ?? "";
  if (!token) {
    return {
      ok: false,
      reason: "invalid_relay_token",
      status: 400,
      error: "invalid_relay_token",
      message: "relayToken is required",
    };
  }

  const config = input.config === undefined ? await readPhantomPluginConfig(input.db) : input.config;
  if (!isPhantomConfigReady(config)) {
    return {
      ok: false,
      reason: "phantom_not_configured",
      status: 503,
      error: "stream_not_ready",
      message: "Live browser stream relay is not ready yet.",
    };
  }

  return {
    ok: true,
    wsUrl: buildPhantomViewerStreamWsUrl(phantomApiBaseUrl(config), token),
  };
}

export async function dialPhantomViewerStream(
  wsUrl: string,
  opts?: { headers?: Record<string, string>; WebSocketImpl?: typeof WebSocket },
): Promise<PhantomViewerWs> {
  const WS = opts?.WebSocketImpl ?? WebSocket;
  return new Promise((resolve, reject) => {
    const upstream = new WS(wsUrl, opts?.headers ? { headers: opts.headers } : undefined);
    const onOpen = () => {
      cleanup();
      resolve(upstream);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      upstream.off("open", onOpen);
      upstream.off("error", onError);
    };
    upstream.on("open", onOpen);
    upstream.on("error", onError);
  });
}

/** Bidirectional passthrough of Nest protocol v1 text/binary frames. */
export function pipeViewerSockets(
  client: PhantomViewerWs,
  upstream: PhantomViewerWs,
  onDone?: () => void,
): void {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      if (client.readyState === WebSocket.OPEN) client.close();
    } catch {
      /* ignore */
    }
    try {
      if (upstream.readyState === WebSocket.OPEN) upstream.close();
    } catch {
      /* ignore */
    }
    onDone?.();
  };

  client.on("message", (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
    }
  });
  upstream.on("message", (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary });
    }
  });

  client.on("close", finish);
  upstream.on("close", finish);
  client.on("error", finish);
  upstream.on("error", finish);
}
