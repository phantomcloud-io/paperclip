import { describe, expect, it } from "vitest";
import {
  DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS,
  createCodexOutputKeepaliveTelemetry,
  formatCodexOutputKeepaliveLine,
  resolveCodexOutputKeepaliveInterval,
} from "./output-keepalive-telemetry.js";

class FakeClock {
  private nowMs = 0;
  private nextHandle = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  now(): number {
    return this.nowMs;
  }

  setTimer(cb: () => void, ms: number): number {
    const handle = this.nextHandle++;
    this.timers.set(handle, { fireAt: this.nowMs + ms, cb });
    return handle;
  }

  clearTimer(handle: unknown): void {
    if (typeof handle === "number") this.timers.delete(handle);
  }

  advance(ms: number): void {
    const targetMs = this.nowMs + ms;
    while (true) {
      let nextHandle: number | null = null;
      let nextTimer: { fireAt: number; cb: () => void } | null = null;
      for (const [h, timer] of this.timers) {
        if (timer.fireAt <= targetMs && (!nextTimer || timer.fireAt < nextTimer.fireAt)) {
          nextHandle = h;
          nextTimer = timer;
        }
      }
      if (!nextTimer || nextHandle == null) break;
      this.timers.delete(nextHandle);
      this.nowMs = nextTimer.fireAt;
      nextTimer.cb();
    }
    this.nowMs = targetMs;
  }
}

describe("resolveCodexOutputKeepaliveInterval", () => {
  it("defaults to 60s when unset or null", () => {
    expect(resolveCodexOutputKeepaliveInterval(undefined)).toEqual({
      mode: "default",
      intervalMs: DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS,
    });
    expect(resolveCodexOutputKeepaliveInterval(null)).toEqual({
      mode: "default",
      intervalMs: DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS,
    });
  });

  it("returns configured value for positive numbers", () => {
    expect(resolveCodexOutputKeepaliveInterval(15_000)).toEqual({
      mode: "configured",
      intervalMs: 15_000,
    });
  });

  it("disables keepalive for non-positive numbers", () => {
    expect(resolveCodexOutputKeepaliveInterval(0)).toEqual({
      mode: "disabled",
      reason: "non_positive",
    });
  });
});

describe("formatCodexOutputKeepaliveLine", () => {
  it("includes silence duration and counters", () => {
    const line = formatCodexOutputKeepaliveLine(
      {
        started: true,
        spawnedAt: 0,
        lastEventAt: 0,
        parsedEventCount: 2,
        keepaliveCount: 0,
      },
      60_000,
    );
    expect(line).toContain("[paperclip] keepalive");
    expect(line).toContain("no JSONL output for 60s");
    expect(line).toContain("parsedEvents=2");
    expect(line).toContain("keepalives=1");
  });
});

describe("createCodexOutputKeepaliveTelemetry", () => {
  it("emits keepalive after interval when child goes silent", () => {
    const clock = new FakeClock();
    const keepalives: string[] = [];
    const telemetry = createCodexOutputKeepaliveTelemetry({
      intervalMs: 60_000,
      now: () => clock.now(),
      setTimer: (cb, ms) => clock.setTimer(cb, ms),
      clearTimer: (handle) => clock.clearTimer(handle),
      onKeepalive: (state) => {
        keepalives.push(formatCodexOutputKeepaliveLine(state, clock.now()));
      },
    });

    telemetry.start();
    clock.advance(50);
    telemetry.noteStdoutChunk('{"type":"thread.started","thread_id":"abc"}\n');
    expect(keepalives).toHaveLength(0);

    clock.advance(60_000);
    expect(keepalives).toHaveLength(1);
    expect(keepalives[0]).toContain("[paperclip] keepalive");

    clock.advance(60_000);
    expect(keepalives).toHaveLength(2);
    telemetry.stop();
  });

  it("resets the silence window when JSONL events arrive", () => {
    const clock = new FakeClock();
    let keepaliveCount = 0;
    const telemetry = createCodexOutputKeepaliveTelemetry({
      intervalMs: 1_000,
      now: () => clock.now(),
      setTimer: (cb, ms) => clock.setTimer(cb, ms),
      clearTimer: (handle) => clock.clearTimer(handle),
      onKeepalive: () => {
        keepaliveCount += 1;
      },
    });

    telemetry.start();
    for (let i = 0; i < 5; i += 1) {
      clock.advance(900);
      telemetry.noteStdoutChunk(`{"type":"item.completed","item":{"type":"agent_message","text":"tick ${i}"}}\n`);
      expect(keepaliveCount).toBe(0);
    }
    telemetry.stop();
    expect(keepaliveCount).toBe(0);
  });

  it("does not emit before start()", () => {
    const clock = new FakeClock();
    let keepaliveCount = 0;
    const telemetry = createCodexOutputKeepaliveTelemetry({
      intervalMs: 1_000,
      now: () => clock.now(),
      setTimer: (cb, ms) => clock.setTimer(cb, ms),
      clearTimer: (handle) => clock.clearTimer(handle),
      onKeepalive: () => {
        keepaliveCount += 1;
      },
    });

    clock.advance(5_000);
    expect(keepaliveCount).toBe(0);
    telemetry.stop();
  });
});
