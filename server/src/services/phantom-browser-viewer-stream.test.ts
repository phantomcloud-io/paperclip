import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  buildPhantomViewerStreamWsUrl,
  httpBaseToWsUrl,
  parsePaperclipViewerStreamPath,
  pipeViewerSockets,
  resolvePhantomViewerStreamTarget,
  type PhantomViewerWs,
} from "./phantom-browser-viewer-stream.js";

class FakeSocket extends EventEmitter implements PhantomViewerWs {
  readyState = 1;
  sent: Array<{ data: unknown; binary?: boolean }> = [];
  closed = false;

  send(data: unknown, opts?: { binary?: boolean }) {
    this.sent.push({ data, binary: opts?.binary });
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }

  // Use EventEmitter.off (returns this) — do not redeclare with void.
}

describe("phantom-browser-viewer-stream helpers", () => {
  it("parses Paperclip-origin stream path and builds Nest WS URL", () => {
    expect(
      parsePaperclipViewerStreamPath("/api/browser-sessions/viewer/abc%2Fdef/stream?x=1"),
    ).toEqual({ relayToken: "abc/def" });
    expect(parsePaperclipViewerStreamPath("/api/other")).toBeNull();

    expect(httpBaseToWsUrl("https://phantom.example.com/")).toBe("wss://phantom.example.com");
    expect(buildPhantomViewerStreamWsUrl("https://phantom.example.com", "tok/1")).toBe(
      "wss://phantom.example.com/v1/browser-sessions/viewer/tok%2F1/stream",
    );
  });

  it("resolvePhantomViewerStreamTarget returns 503 when Phantom is not configured", async () => {
    const result = await resolvePhantomViewerStreamTarget({
      db: {} as never,
      relayToken: "relay-abc",
      config: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(503);
      expect(result.error).toBe("stream_not_ready");
    }
  });

  it("resolvePhantomViewerStreamTarget builds Nest WS URL when configured", async () => {
    const result = await resolvePhantomViewerStreamTarget({
      db: {} as never,
      relayToken: "relay-abc",
      config: {
        phantomApiUrl: "https://phantom.example.com",
        applicationClientId: "client-id",
        applicationClientSecret: "client-secret",
      },
    });
    expect(result).toEqual({
      ok: true,
      wsUrl: "wss://phantom.example.com/v1/browser-sessions/viewer/relay-abc/stream",
    });
  });

  it("pipeViewerSockets relays both directions and finishes on close (happy path bytes)", () => {
    const client = new FakeSocket();
    const upstream = new FakeSocket();
    let done = 0;
    pipeViewerSockets(client, upstream, () => {
      done += 1;
    });

    client.emit("message", Buffer.from('{"type":"pointer"}'), false);
    expect(upstream.sent).toHaveLength(1);

    upstream.emit("message", Buffer.from('{"type":"frame"}'), false);
    expect(client.sent).toHaveLength(1);

    client.close();
    expect(upstream.closed).toBe(true);
    expect(done).toBe(1);
  });
});
