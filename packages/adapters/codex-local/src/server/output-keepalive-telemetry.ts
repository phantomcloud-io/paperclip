import { parseJson } from "@paperclipai/adapter-utils/server-utils";

export const DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS = 60_000;

export type CodexOutputKeepaliveResolution =
  | { mode: "default"; intervalMs: number }
  | { mode: "configured"; intervalMs: number }
  | { mode: "disabled"; reason: "non_positive" };

/**
 * Resolve keepalive emission interval from adapter config.
 *
 * Keepalive telemetry is independent of the inactivity termination monitor:
 * it remains enabled when `outputInactivityTimeoutMs` is null.
 *
 * - missing/`undefined`/`null` → default 60s.
 * - number > 0 → configured value.
 * - number ≤ 0 → disabled.
 */
export function resolveCodexOutputKeepaliveInterval(rawValue: unknown): CodexOutputKeepaliveResolution {
  if (rawValue === null || rawValue === undefined) {
    return { mode: "default", intervalMs: DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS };
  }
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    if (rawValue > 0) return { mode: "configured", intervalMs: rawValue };
    return { mode: "disabled", reason: "non_positive" };
  }
  return { mode: "default", intervalMs: DEFAULT_CODEX_OUTPUT_KEEPALIVE_INTERVAL_MS };
}

export interface CodexOutputKeepaliveState {
  started: boolean;
  spawnedAt: number;
  lastEventAt: number;
  parsedEventCount: number;
  keepaliveCount: number;
}

export interface CodexOutputKeepaliveTelemetryOptions {
  intervalMs: number;
  onKeepalive: (state: CodexOutputKeepaliveState) => void;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  isHeartbeatLine?: (line: string) => boolean;
}

export interface CodexOutputKeepaliveTelemetryHandle {
  start(): void;
  noteStdoutChunk(chunk: string): void;
  state(): CodexOutputKeepaliveState;
  stop(): CodexOutputKeepaliveState;
}

function defaultIsHeartbeatLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return parseJson(trimmed) !== null;
}

export function formatCodexOutputKeepaliveLine(state: CodexOutputKeepaliveState, nowMs: number): string {
  const silentMs = Math.max(0, nowMs - state.lastEventAt);
  const silentSec = Math.round(silentMs / 1000);
  return (
    `[paperclip] keepalive: codex child alive, no JSONL output for ${silentSec}s ` +
    `(parsedEvents=${state.parsedEventCount}, keepalives=${state.keepaliveCount + 1})\n`
  );
}

export function createCodexOutputKeepaliveTelemetry(
  options: CodexOutputKeepaliveTelemetryOptions,
): CodexOutputKeepaliveTelemetryHandle {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const isHeartbeatLine = options.isHeartbeatLine ?? defaultIsHeartbeatLine;
  const intervalMs = options.intervalMs;

  if (!(intervalMs > 0)) {
    throw new Error(`createCodexOutputKeepaliveTelemetry requires intervalMs > 0 (got ${intervalMs})`);
  }

  const state: CodexOutputKeepaliveState = {
    started: false,
    spawnedAt: 0,
    lastEventAt: 0,
    parsedEventCount: 0,
    keepaliveCount: 0,
  };
  let timerHandle: unknown = null;
  let stopped = false;

  const arm = () => {
    if (stopped || !state.started) return;
    if (timerHandle != null) clearTimer(timerHandle);
    timerHandle = setTimer(tick, intervalMs);
  };

  const tick = () => {
    timerHandle = null;
    if (stopped || !state.started) return;
    state.keepaliveCount += 1;
    options.onKeepalive({ ...state });
    arm();
  };

  return {
    start() {
      if (state.started || stopped) return;
      state.started = true;
      const startedAt = now();
      state.spawnedAt = startedAt;
      state.lastEventAt = startedAt;
      arm();
    },
    noteStdoutChunk(chunk: string) {
      if (stopped || !state.started) return;
      let sawHeartbeat = false;
      for (const rawLine of chunk.split(/\r?\n/)) {
        if (isHeartbeatLine(rawLine)) {
          sawHeartbeat = true;
          state.parsedEventCount += 1;
        }
      }
      if (sawHeartbeat) {
        state.lastEventAt = now();
        arm();
      }
    },
    state() {
      return { ...state };
    },
    stop() {
      stopped = true;
      if (timerHandle != null) {
        clearTimer(timerHandle);
        timerHandle = null;
      }
      return { ...state };
    },
  };
}
