/**
 * Paperclip → Phantom Nest Access Browser viewer stream seam.
 *
 * Nest contract (api#279 / D2): GET /v1/browser-sessions/viewer/:relayToken/stream
 * (JPEG) or …/cast (Steel cast byte-relay). Auth on Nest: opaque relayToken only.
 * Application JWT is used for mint/bind — not required on the stream/cast dial.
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
  off(event: "message", listener: (data: unknown, isBinary: boolean) => void): void;
  off(event: "error", listener: (err: Error) => void): void;
}

/** Early Nest→Paperclip frames buffered between WS open and pipeViewerSockets. */
export type EarlyViewerMessage = { data: unknown; isBinary: boolean };

type UpstreamWithEarlyBuffer = PhantomViewerWs & {
  __viewerEarlyMessages?: EarlyViewerMessage[];
  __viewerEarlyHandler?: (data: unknown, isBinary: boolean) => void;
};

/** Paperclip-origin path for Access Browser JPEG viewer byte-relay. */
export const PAPERCLIP_VIEWER_STREAM_PATH_RE =
  /^\/api\/browser-sessions\/viewer\/([^/?#]+)\/stream\/?$/;

/** Paperclip-origin path for Access Browser Steel cast byte-relay (D2). */
export const PAPERCLIP_VIEWER_CAST_PATH_RE =
  /^\/api\/browser-sessions\/viewer\/([^/?#]+)\/cast\/?$/;

export type PaperclipViewerUpgradeKind = "stream" | "cast";

export function parsePaperclipViewerUpgradePath(
  urlPath: string | undefined,
): { relayToken: string; kind: PaperclipViewerUpgradeKind } | null {
  if (!urlPath) return null;
  const pathOnly = urlPath.split("?")[0] ?? "";
  const streamMatch = PAPERCLIP_VIEWER_STREAM_PATH_RE.exec(pathOnly);
  const castMatch = PAPERCLIP_VIEWER_CAST_PATH_RE.exec(pathOnly);
  const match = streamMatch ?? castMatch;
  if (!match) return null;
  let relayToken = "";
  try {
    relayToken = decodeURIComponent(match[1] ?? "").trim();
  } catch {
    return null;
  }
  if (!relayToken) return null;
  return { relayToken, kind: streamMatch ? "stream" : "cast" };
}

/** @deprecated Prefer parsePaperclipViewerUpgradePath — stream-only matcher. */
export function parsePaperclipViewerStreamPath(
  urlPath: string | undefined,
): { relayToken: string } | null {
  const parsed = parsePaperclipViewerUpgradePath(urlPath);
  if (!parsed || parsed.kind !== "stream") return null;
  return { relayToken: parsed.relayToken };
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

export function buildPhantomViewerCastWsUrl(
  phantomApiUrl: string,
  relayToken: string,
): string {
  const wsBase = httpBaseToWsUrl(phantomApiUrl.replace(/\/+$/, ""));
  return `${wsBase}/v1/browser-sessions/viewer/${encodeURIComponent(relayToken)}/cast`;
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
  /** JPEG stream (default) or Steel cast relay. */
  kind?: PaperclipViewerUpgradeKind;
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

  const base = phantomApiBaseUrl(config);
  const kind = input.kind ?? "stream";
  return {
    ok: true,
    wsUrl:
      kind === "cast"
        ? buildPhantomViewerCastWsUrl(base, token)
        : buildPhantomViewerStreamWsUrl(base, token),
  };
}

/**
 * Dial Nest viewer stream and buffer inbound frames from the first byte.
 * WHY: Nest may forward hello before Paperclip attaches pipeViewerSockets —
 * lost hello → Proxy stuck on Connecting….
 */
export async function dialPhantomViewerStream(
  wsUrl: string,
  opts?: { headers?: Record<string, string>; WebSocketImpl?: typeof WebSocket },
): Promise<PhantomViewerWs> {
  const WS = opts?.WebSocketImpl ?? WebSocket;
  return new Promise((resolve, reject) => {
    const upstream = new WS(
      wsUrl,
      opts?.headers ? { headers: opts.headers } : undefined,
    ) as UpstreamWithEarlyBuffer;
    const early: EarlyViewerMessage[] = [];
    upstream.__viewerEarlyMessages = early;
    const onEarlyMessage = (data: unknown, isBinary: boolean) => {
      early.push({ data, isBinary });
    };
    upstream.__viewerEarlyHandler = onEarlyMessage;
    upstream.on("message", onEarlyMessage);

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

/**
 * Flush dial-time early buffer onto client, then attach the live forwarder.
 * Removes the early collector first so frames are never double-sent.
 */
export function bridgeUpstreamViewerMessages(
  client: PhantomViewerWs,
  upstream: PhantomViewerWs,
): number {
  const u = upstream as UpstreamWithEarlyBuffer;
  if (u.__viewerEarlyHandler) {
    upstream.off("message", u.__viewerEarlyHandler);
    u.__viewerEarlyHandler = undefined;
  }
  const early = u.__viewerEarlyMessages ?? [];
  u.__viewerEarlyMessages = [];
  let n = 0;
  for (const msg of early) {
    if (client.readyState !== WebSocket.OPEN) break;
    client.send(msg.data, { binary: msg.isBinary });
    n += 1;
  }
  upstream.on("message", (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary });
    }
  });
  return n;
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
  bridgeUpstreamViewerMessages(client, upstream);

  client.on("close", finish);
  upstream.on("close", finish);
  client.on("error", finish);
  upstream.on("error", finish);
}
