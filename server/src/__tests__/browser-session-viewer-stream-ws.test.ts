import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authUsers, companyMemberships } from "@paperclipai/db";
import { createProxyPluginJwt } from "../proxy-auth-jwt.js";
import { setupBrowserSessionViewerStreamWebSocketServer } from "../realtime/browser-session-viewer-stream-ws.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const mockFindBoardApiKeyByToken = vi.fn();
const mockResolveBoardAccess = vi.fn();
const mockTouchBoardApiKey = vi.fn();

vi.mock("../services/board-auth.js", () => ({
  boardAuthService: () => ({
    findBoardApiKeyByToken: mockFindBoardApiKeyByToken,
    resolveBoardAccess: mockResolveBoardAccess,
    touchBoardApiKey: mockTouchBoardApiKey,
  }),
}));

class FakeUpgradeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableDestroyed = false;
  endedChunks: string[] = [];
  destroyCalls = 0;

  end(chunk?: string) {
    if (chunk) this.endedChunks.push(chunk);
    this.writableEnded = true;
    this.writable = false;
    setImmediate(() => {
      if (this.destroyed) return;
      this.emit("finish");
      if (!this.destroyed) this.emit("close");
    });
    return this;
  }

  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    this.writable = false;
    this.writableDestroyed = true;
    this.emit("close");
    return this;
  }
}

function createUpgradeRequest(url: string, overrides: Partial<IncomingMessage> = {}) {
  return {
    url,
    headers: {},
    ...overrides,
  } as IncomingMessage;
}

async function flushPromises() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createSelectChain(rowsForTable: (table: unknown) => unknown[]) {
  return {
    from(table: unknown) {
      return {
        where() {
          const rows = rowsForTable(table);
          return {
            then(onfulfilled: (value: unknown) => unknown) {
              return Promise.resolve(rows).then(onfulfilled);
            },
          };
        },
      };
    },
  };
}

function okResolveTarget() {
  return vi.fn(async () =>
    ({
      ok: true,
      wsUrl: "wss://phantom.example/v1/browser-sessions/viewer/tok/stream",
    }) as const,
  );
}

/** Prove auth passed 403 by reaching resolveTarget, then abort before real WS handshake. */
function dialThenDestroy(socket: () => FakeUpgradeSocket) {
  return vi.fn(async () => {
    const fakeUpstream = new EventEmitter() as EventEmitter & {
      readyState: number;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    fakeUpstream.readyState = 1;
    fakeUpstream.send = vi.fn();
    fakeUpstream.close = vi.fn();
    socket().destroy();
    return fakeUpstream;
  });
}

describe("setupBrowserSessionViewerStreamWebSocketServer", () => {
  const secretEnv = "PAPERCLIP_AGENT_JWT_SECRET";
  const originalSecret = process.env[secretEnv];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env[secretEnv] = "test-secret-viewer-stream-ws";
    mockFindBoardApiKeyByToken.mockResolvedValue(null);
    mockResolveBoardAccess.mockResolvedValue({ user: null });
    mockTouchBoardApiKey.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env[secretEnv];
    else process.env[secretEnv] = originalSecret;
  });

  it("ignores non-viewer upgrade paths", async () => {
    const server = new EventEmitter();
    const resolveTarget = vi.fn();
    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "local_trusted",
      resolveTarget: resolveTarget as never,
      dialUpstream: vi.fn() as never,
    });
    const socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/companies/c1/events/ws"),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(socket.endedChunks).toEqual([]);
    expect(socket.destroyCalls).toBe(0);
  });

  it("rejects 503 when Phantom is not configured", async () => {
    const server = new EventEmitter();
    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "local_trusted",
      resolveTarget: async () =>
        ({
          ok: false,
          reason: "phantom_not_configured",
          status: 503,
          error: "stream_not_ready",
          message: "Live browser stream relay is not ready yet.",
        }) as const,
      dialUpstream: vi.fn() as never,
    });
    const socket = new FakeUpgradeSocket();
    const req = createUpgradeRequest("/api/browser-sessions/viewer/relay-abc/stream");
    server.emit("upgrade", req, socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();

    expect((req as { paperclipWebSocketHandled?: boolean }).paperclipWebSocketHandled).toBe(true);
    expect(socket.endedChunks[0]).toContain("503 Service Unavailable");
    expect(socket.endedChunks[0]).toContain("stream_not_ready");
    expect(socket.destroyed).toBe(true);
  });

  it("rejects 403 in authenticated mode without a board session", async () => {
    const server = new EventEmitter();
    const resolveTarget = vi.fn();
    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: vi.fn() as never,
    });
    const socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream"),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).not.toHaveBeenCalled();
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
  });

  it("allows authenticated cookie session past 403", async () => {
    const server = new EventEmitter();
    const resolveTarget = okResolveTarget();
    let socket!: FakeUpgradeSocket;
    const dialUpstream = dialThenDestroy(() => socket);

    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () =>
        ({ user: { id: "user-cookie-1", name: "Board", email: "b@example.com" } }) as never,
      resolveTarget: resolveTarget as never,
      dialUpstream: dialUpstream as never,
    });

    socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream"),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).toHaveBeenCalled();
    expect(socket.endedChunks.some((c) => c.includes("403"))).toBe(false);
  });

  it("allows Proxy plugin JWT Bearer past 403 when membership is active", async () => {
    const companyId = "22222222-2222-4222-8222-222222222222";
    const userId = "user-proxy-ws-1";
    const token = createProxyPluginJwt(userId, companyId);
    expect(token).toBeTruthy();

    const db = {
      select: () =>
        createSelectChain((table) => {
          if (table === companyMemberships) {
            return [{ companyId, membershipRole: "owner", status: "active" }];
          }
          if (table === authUsers) {
            return [{ id: userId }];
          }
          return [];
        }),
    } as never;

    const server = new EventEmitter();
    const resolveTarget = okResolveTarget();
    let socket!: FakeUpgradeSocket;
    const dialUpstream = dialThenDestroy(() => socket);

    setupBrowserSessionViewerStreamWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: dialUpstream as never,
    });

    socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream", {
        headers: { authorization: `Bearer ${token}` },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).toHaveBeenCalled();
    expect(socket.endedChunks.some((c) => c.includes("403"))).toBe(false);
  });

  it("allows Proxy plugin JWT via ?token= past 403 (RN WebSocket clients)", async () => {
    const companyId = "22222222-2222-4222-8222-222222222222";
    const userId = "user-proxy-ws-query";
    const token = createProxyPluginJwt(userId, companyId);
    expect(token).toBeTruthy();

    const db = {
      select: () =>
        createSelectChain((table) => {
          if (table === companyMemberships) {
            return [{ companyId, membershipRole: "owner", status: "active" }];
          }
          if (table === authUsers) {
            return [{ id: userId }];
          }
          return [];
        }),
    } as never;

    const server = new EventEmitter();
    const resolveTarget = okResolveTarget();
    let socket!: FakeUpgradeSocket;
    const dialUpstream = dialThenDestroy(() => socket);

    setupBrowserSessionViewerStreamWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: dialUpstream as never,
    });

    socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest(
        `/api/browser-sessions/viewer/tok/stream?token=${encodeURIComponent(token!)}`,
      ),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).toHaveBeenCalled();
    expect(socket.endedChunks.some((c) => c.includes("403"))).toBe(false);
  });

  it("allows board API key Bearer past 403", async () => {
    mockFindBoardApiKeyByToken.mockResolvedValue({ id: "bak-1", userId: "user-bak-1" });
    mockResolveBoardAccess.mockResolvedValue({
      user: { id: "user-bak-1", name: "Key User", email: "k@example.com" },
      companyIds: ["c1"],
      memberships: [],
      isInstanceAdmin: false,
    });

    const server = new EventEmitter();
    const resolveTarget = okResolveTarget();
    let socket!: FakeUpgradeSocket;
    const dialUpstream = dialThenDestroy(() => socket);

    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: dialUpstream as never,
    });

    socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream", {
        headers: { authorization: "Bearer board-key-secret" },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(mockFindBoardApiKeyByToken).toHaveBeenCalledWith("board-key-secret");
    expect(mockTouchBoardApiKey).toHaveBeenCalledWith("bak-1");
    expect(resolveTarget).toHaveBeenCalled();
    expect(socket.endedChunks.some((c) => c.includes("403"))).toBe(false);
  });

  it("rejects 403 for garbage Bearer token", async () => {
    const server = new EventEmitter();
    const resolveTarget = vi.fn();
    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: vi.fn() as never,
    });
    const socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream", {
        headers: { authorization: "Bearer not-a-valid-token" },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).not.toHaveBeenCalled();
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
  });

  it("rejects 403 for Proxy JWT without active membership", async () => {
    const companyId = "22222222-2222-4222-8222-222222222222";
    const userId = "user-proxy-no-mem";
    const token = createProxyPluginJwt(userId, companyId);

    const db = {
      select: () =>
        createSelectChain((table) => {
          if (table === companyMemberships) return [];
          if (table === authUsers) return [{ id: userId }];
          return [];
        }),
    } as never;

    const server = new EventEmitter();
    const resolveTarget = vi.fn();
    setupBrowserSessionViewerStreamWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => null,
      resolveTarget: resolveTarget as never,
      dialUpstream: vi.fn() as never,
    });
    const socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream", {
        headers: { authorization: `Bearer ${token}` },
      }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(resolveTarget).not.toHaveBeenCalled();
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
  });

  it("resolves Nest target and dials upstream before accepting the client (local_trusted)", async () => {
    const server = new EventEmitter();
    const resolveTarget = vi.fn(async () =>
      ({
        ok: true,
        wsUrl: "wss://phantom.example/v1/browser-sessions/viewer/tok/stream",
      }) as const,
    );
    const fakeUpstream = new EventEmitter() as EventEmitter & {
      readyState: number;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    };
    fakeUpstream.readyState = 1;
    fakeUpstream.send = vi.fn();
    fakeUpstream.close = vi.fn();

    let socket!: FakeUpgradeSocket;
    const dialUpstream = vi.fn(async () => {
      // Destroy synchronously so handleUpgrade is skipped (FakeUpgradeSocket
      // cannot complete a real WS handshake). Still proves resolve + dial.
      socket.destroy();
      return fakeUpstream;
    });

    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "local_trusted",
      resolveTarget: resolveTarget as never,
      dialUpstream: dialUpstream as never,
    });

    socket = new FakeUpgradeSocket();
    const req = createUpgradeRequest("/api/browser-sessions/viewer/tok/stream");
    server.emit("upgrade", req, socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();

    expect(resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({ relayToken: "tok" }),
    );
    expect(dialUpstream).toHaveBeenCalledWith(
      "wss://phantom.example/v1/browser-sessions/viewer/tok/stream",
    );
    expect((req as { paperclipWebSocketHandled?: boolean }).paperclipWebSocketHandled).toBe(true);
    expect(fakeUpstream.close).toHaveBeenCalled();
    expect(socket.endedChunks.some((c) => c.includes("503") || c.includes("403"))).toBe(false);
  });

  it("rejects 503 when Nest dial fails (phantom unavailable)", async () => {
    const server = new EventEmitter();
    setupBrowserSessionViewerStreamWebSocketServer(server as never, {} as never, {
      deploymentMode: "local_trusted",
      resolveTarget: async () =>
        ({
          ok: true,
          wsUrl: "wss://phantom.example/v1/browser-sessions/viewer/tok/stream",
        }) as const,
      dialUpstream: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const socket = new FakeUpgradeSocket();
    server.emit(
      "upgrade",
      createUpgradeRequest("/api/browser-sessions/viewer/tok/stream"),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    );
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("503 Service Unavailable");
    expect(socket.endedChunks[0]).toContain("stream_not_ready");
  });
});
