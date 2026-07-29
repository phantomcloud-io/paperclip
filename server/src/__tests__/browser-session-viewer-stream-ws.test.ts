import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setupBrowserSessionViewerStreamWebSocketServer } from "../realtime/browser-session-viewer-stream-ws.js";

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
  },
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

describe("setupBrowserSessionViewerStreamWebSocketServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
