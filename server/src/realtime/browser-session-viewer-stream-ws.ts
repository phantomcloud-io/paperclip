/**
 * Access Browser viewer stream — Paperclip-origin WS upgrade → Nest byte-relay.
 *
 * Path: GET /api/browser-sessions/viewer/:relayToken/stream
 * Client auth (Paperclip hop; mirrors HTTP assertBoard via actorMiddleware):
 *   (1) Better Auth cookie session
 *   (2) Bearer board API key
 *   (3) Bearer Proxy plugin JWT with active company membership
 *   (4) `?token=` (same token classes as Bearer — RN WebSocket clients)
 * Nest auth: relayToken only (opaque capability; Application JWT is mint/bind only).
 * SEC-DEC-206 unchanged: do not put Application JWT on the Nest dial.
 *
 * Dial Nest before accepting the client upgrade so Phantom-down surfaces as
 * HTTP 503 (not an open-then-close WS). Register before live-events-ws and set
 * paperclipWebSocketHandled so live-events does not destroy this socket.
 */

import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import type { Db } from "@paperclipai/db";
import { authUsers, companyMemberships } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { DeploymentMode } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger } from "../middleware/logger.js";
import { verifyProxyPluginJwt } from "../proxy-auth-jwt.js";
import { boardAuthService } from "../services/board-auth.js";
import {
  dialPhantomViewerStream,
  parsePaperclipViewerUpgradePath,
  pipeViewerSockets,
  resolvePhantomViewerStreamTarget,
  type PhantomViewerWs,
} from "../services/phantom-browser-viewer-stream.js";

interface WsSocket extends PhantomViewerWs {
  terminate?(): void;
}

interface WsServer {
  on(event: "connection", listener: (socket: WsSocket, req: IncomingMessage) => void): void;
  on(event: "close", listener: () => void): void;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: WsSocket) => void,
  ): void;
  emit(event: "connection", ws: WsSocket, req: IncomingMessage): boolean;
}

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws") as {
  WebSocketServer: new (opts: { noServer: boolean }) => WsServer;
};

interface IncomingMessageWithViewerContext extends IncomingMessage {
  paperclipWebSocketHandled?: boolean;
  paperclipViewerStreamContext?: {
    relayToken: string;
    wsUrl: string;
    upstream: PhantomViewerWs;
  };
}

function isWritableUpgradeSocket(socket: Duplex) {
  const maybe = socket as Duplex & {
    writable?: boolean;
    writableEnded?: boolean;
    writableDestroyed?: boolean;
  };
  return (
    !socket.destroyed
    && maybe.writable !== false
    && !maybe.writableEnded
    && !maybe.writableDestroyed
  );
}

function closeUpgradeSocket(socket: Duplex) {
  if (!socket.destroyed) {
    socket.destroy();
  }
}

function rejectUpgrade(socket: Duplex, statusLine: string, message: string) {
  const safe = message.replace(/[\r\n]+/g, " ").trim();
  if (!isWritableUpgradeSocket(socket)) {
    closeUpgradeSocket(socket);
    return;
  }
  try {
    socket.once("finish", () => closeUpgradeSocket(socket));
    socket.end(
      `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${safe}`,
    );
  } catch (err) {
    logger.warn({ err }, "failed to reject viewer stream websocket upgrade");
    closeUpgradeSocket(socket);
  }
}

function headersFromIncomingMessage(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(req.headers)) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(key, value);
      continue;
    }
    headers.set(key, raw);
  }
  return headers;
}

function parseBearerToken(rawAuth: string | string[] | undefined) {
  const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (!auth) return null;
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice("bearer ".length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Board-plane gate for the Paperclip WS hop — same actor classes as HTTP
 * `assertBoard` after `actorMiddleware` (session | board_key | proxy_jwt).
 * Does not change Nest relayToken auth.
 */
async function authorizeBoardUpgrade(
  db: Db,
  req: IncomingMessage,
  url: URL,
  opts: {
    deploymentMode: DeploymentMode;
    resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
  },
): Promise<boolean> {
  if (opts.deploymentMode === "local_trusted") {
    return true;
  }

  if (opts.deploymentMode !== "authenticated") {
    return false;
  }

  // (1) Better Auth cookie session — board browser clients.
  if (opts.resolveSessionFromHeaders) {
    const session = await opts.resolveSessionFromHeaders(headersFromIncomingMessage(req));
    if (session?.user?.id) {
      return true;
    }
  }

  // (2)/(3)/(4) Bearer or `?token=` — Proxy RN / board API key clients.
  const queryToken = url.searchParams.get("token")?.trim() ?? "";
  const authToken = parseBearerToken(req.headers.authorization);
  const token = authToken ?? (queryToken.length > 0 ? queryToken : null);
  if (!token) {
    return false;
  }

  const boardAuth = boardAuthService(db);
  const boardKey = await boardAuth.findBoardApiKeyByToken(token);
  if (boardKey) {
    const access = await boardAuth.resolveBoardAccess(boardKey.userId);
    if (access.user) {
      await boardAuth.touchBoardApiKey(boardKey.id);
      return true;
    }
  }

  const proxyClaims = verifyProxyPluginJwt(token);
  if (!proxyClaims) {
    return false;
  }

  const [memberships, userRow] = await Promise.all([
    db
      .select({
        companyId: companyMemberships.companyId,
        membershipRole: companyMemberships.membershipRole,
        status: companyMemberships.status,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, proxyClaims.company_id),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, proxyClaims.sub),
          eq(companyMemberships.status, "active"),
        ),
      ),
    db
      .select({
        id: authUsers.id,
      })
      .from(authUsers)
      .where(eq(authUsers.id, proxyClaims.sub))
      .then((rows) => rows[0] ?? null),
  ]);

  // Match actorMiddleware: proxy_jwt board actor requires user + active membership.
  return Boolean(userRow && memberships.length > 0);
}

export type BrowserSessionViewerStreamWsOptions = {
  deploymentMode: DeploymentMode;
  resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
  /** Test seam */
  dialUpstream?: typeof dialPhantomViewerStream;
  resolveTarget?: typeof resolvePhantomViewerStreamTarget;
};

export function setupBrowserSessionViewerStreamWebSocketServer(
  server: HttpServer,
  db: Db,
  opts: BrowserSessionViewerStreamWsOptions,
) {
  const wss = new WebSocketServer({ noServer: true });
  const dialUpstream = opts.dialUpstream ?? dialPhantomViewerStream;
  const resolveTarget = opts.resolveTarget ?? resolvePhantomViewerStreamTarget;

  wss.on("connection", (client: WsSocket, req: IncomingMessage) => {
    const context = (req as IncomingMessageWithViewerContext).paperclipViewerStreamContext;
    if (!context?.upstream) {
      client.close(1008, "missing context");
      return;
    }
    pipeViewerSockets(client, context.upstream);
  });

  if (typeof server.on !== "function") {
    return wss;
  }

  server.on("upgrade", (req, socket, head) => {
    const reqWithContext = req as IncomingMessageWithViewerContext;
    if (reqWithContext.paperclipWebSocketHandled) {
      return;
    }
    if (!req.url) return;

    const url = new URL(req.url, "http://localhost");
    const parsed = parsePaperclipViewerUpgradePath(url.pathname);
    if (!parsed) return;

    // Claim before live-events can destroy non-matching sockets.
    reqWithContext.paperclipWebSocketHandled = true;

    const onRawSocketError = (err: Error) => {
      logger.warn(
        { err, path: url.pathname, kind: parsed.kind },
        "viewer stream websocket upgrade socket error",
      );
    };
    const cleanupRawSocketListeners = () => {
      socket.off("error", onRawSocketError);
      socket.off("close", cleanupRawSocketListeners);
    };
    socket.on("error", onRawSocketError);
    socket.once("close", cleanupRawSocketListeners);

    void (async () => {
      const allowed = await authorizeBoardUpgrade(db, req, url, {
        deploymentMode: opts.deploymentMode,
        resolveSessionFromHeaders: opts.resolveSessionFromHeaders,
      });
      if (!allowed) {
        rejectUpgrade(socket, "403 Forbidden", "forbidden");
        return;
      }

      const target = await resolveTarget({
        db,
        relayToken: parsed.relayToken,
        kind: parsed.kind,
      });
      if (!target.ok) {
        const statusLine =
          target.status === 400 ? "400 Bad Request" : "503 Service Unavailable";
        rejectUpgrade(socket, statusLine, target.error);
        return;
      }

      let upstream: PhantomViewerWs;
      try {
        upstream = await dialUpstream(target.wsUrl);
      } catch (err) {
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            relayPrefix: parsed.relayToken.slice(0, 8),
            kind: parsed.kind,
          },
          "failed to dial Phantom viewer stream",
        );
        rejectUpgrade(socket, "503 Service Unavailable", "stream_not_ready");
        return;
      }

      if (!isWritableUpgradeSocket(socket)) {
        try {
          upstream.close();
        } catch {
          /* ignore */
        }
        cleanupRawSocketListeners();
        return;
      }

      reqWithContext.paperclipViewerStreamContext = {
        relayToken: parsed.relayToken,
        wsUrl: target.wsUrl,
        upstream,
      };

      cleanupRawSocketListeners();
      wss.handleUpgrade(req, socket, head, (ws: WsSocket) => {
        wss.emit("connection", ws, reqWithContext);
      });
    })().catch((err) => {
      // pathname only — req.url may include ?token= (Proxy JWT / board key)
      logger.error({ err, path: url.pathname }, "failed viewer stream websocket upgrade");
      rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
    });
  });

  return wss;
}
