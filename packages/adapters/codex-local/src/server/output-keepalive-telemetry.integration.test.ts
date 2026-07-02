import { describe, expect, it } from "vitest";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";
import {
  createCodexOutputKeepaliveTelemetry,
  formatCodexOutputKeepaliveLine,
  resolveCodexOutputKeepaliveInterval,
} from "./output-keepalive-telemetry.js";
import { resolveCodexInactivityTimeout } from "./output-inactivity-monitor.js";

const FAKE_CODEX_SCRIPT = `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "abc" }) + "\\n");
process.stdin.resume();
process.stdin.on("data", () => {});
setInterval(() => {}, 60_000);
`;

describe("codex output keepalive telemetry (integration: real subprocess)", () => {
  it(
    "emits keepalive stdout while inactivity monitor is disabled",
    async () => {
      expect(resolveCodexInactivityTimeout(null).mode).toBe("disabled");
      expect(resolveCodexOutputKeepaliveInterval(null).mode).toBe("default");

      const runId = `keepalive-integration-${Date.now()}`;
      const intervalMs = 100;
      const logs: Array<{ stream: string; chunk: string }> = [];
      const keepalive = createCodexOutputKeepaliveTelemetry({
        intervalMs,
        onKeepalive: (state) => {
          logs.push({
            stream: "stdout",
            chunk: formatCodexOutputKeepaliveLine(state, Date.now()),
          });
        },
      });

      keepalive.start();
      try {
        await runChildProcess(runId, process.execPath, ["-e", FAKE_CODEX_SCRIPT], {
          cwd: process.cwd(),
          env: process.env as Record<string, string>,
          timeoutSec: 2,
          graceSec: 1,
          onLog: async (stream, chunk) => {
            logs.push({ stream, chunk });
            if (stream === "stdout") {
              keepalive.noteStdoutChunk(chunk);
            }
          },
        });
      } catch {
        // timeoutSec may terminate the fake child; keepalive emission is what we verify.
      } finally {
        keepalive.stop();
      }

      const keepaliveLines = logs
        .filter((entry) => entry.stream === "stdout" && entry.chunk.includes("[paperclip] keepalive"))
        .map((entry) => entry.chunk.trim());
      expect(keepaliveLines.length).toBeGreaterThan(0);
      expect(keepaliveLines[0]).toContain("no JSONL output for");
    },
    10_000,
  );
});
