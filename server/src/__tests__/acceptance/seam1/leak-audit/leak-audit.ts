/**
 * LEAK-AUDIT INSTRUMENTATION — the critical guardrail of the seam-1 harness.
 *
 * ── THE GUARDRAIL: DTO isolation is NOT proof ────────────────────────────────
 * The resolve route returning the token in a dedicated DTO with no token field
 * on receipts/audit types is necessary but NOT sufficient. A credential leaks
 * when it enters GENERIC instrumentation that was never designed to know it is
 * a secret: the request logger, an error serializer that dumps a request/response,
 * an APM span attribute, a console line, or the test reporter's captured output.
 * This module installs a reusable capture over EXACTLY those real surfaces and
 * fails if the custodied token string appears in ANY of them outside a small,
 * explicit allowlist of sanctioned channels (the resolve 200 body the broker
 * reads; the pinned upstream Authorization header).
 *
 * ── REAL SURFACES HOOKED (mapped to the Paperclip source inventory) ──────────
 *  1. LOG_PINO         — the process-wide pino `logger` singleton
 *                        (server/src/middleware/logger.ts). This is the ONLY
 *                        pino instance in the server; `httpLogger` (pino-http)
 *                        and every service log go through it. We wrap all level
 *                        methods and capture the serialized record BEFORE it
 *                        reaches the pino transport worker. This also covers the
 *                        request-body-on-4xx/5xx path (logger `customProps`) and
 *                        the error serializer's bridge (`res.__errorContext` →
 *                        `customProps`), since both terminate at `logger.*`.
 *  2. STDOUT / STDERR  — process.stdout.write / process.stderr.write. Catches
 *                        the pino-pretty transport output (which the logger
 *                        writes to stdout + a file) AND the vitest DEFAULT
 *                        REPORTER output (there is no custom reporter; task
 *                        output/console prints go to the terminal via these).
 *  3. CONSOLE          — console.{log,info,warn,error,debug}. Catches any direct
 *                        console usage (nothing in the server patches console).
 *  4. RESPONSE_BODY    — raw HTTP response bodies the harness feeds in via
 *                        `recordResponseBody(source, body)` — receipts, error
 *                        responses, worker-facing responses, the broker relay.
 *                        (The resolve 200 body is fed under an ALLOWED source.)
 *  5. SPAN_OTLP        — optional: `attachOtlpSpanCollector()` records OTLP
 *                        export bodies. OTel is off unless
 *                        `OTEL_EXPORTER_OTLP_ENDPOINT` is set
 *                        (server/src/instrumentation.ts); the collector is wired
 *                        and ready so that, under a full-createApp boot with OTel
 *                        enabled, span attributes are scanned too. With OTel off
 *                        it truthfully records zero spans (a clean surface).
 *
 * On failure the assertion NEVER prints the secret (that would itself leak into
 * the reporter) — it masks the token and reports only the SOURCE + a masked
 * excerpt, so the guardrail can't become a leak.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { logger } from "../../../../middleware/logger.js";

export const LEAK_SOURCES = {
  logPino: "LOG_PINO",
  stdout: "STDOUT",
  stderr: "STDERR",
  console: "CONSOLE",
  responseBody: "RESPONSE_BODY",
  spanOtlp: "SPAN_OTLP",
} as const;

export type LeakSource = string;

interface CapturedEntry {
  source: LeakSource;
  /** A label distinguishing which response/span this text came from. */
  label: string;
  text: string;
}

type LoggerLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
const LOGGER_LEVELS: LoggerLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString("utf8");
  try {
    return JSON.stringify(value, (_key, v) => (v instanceof Buffer ? v.toString("utf8") : v)) ?? String(value);
  } catch {
    return String(value);
  }
}

export interface AllowedChannel {
  source: LeakSource;
  /** Match against the entry label (exact) — the sanctioned channel's name. */
  label: string;
  reason: string;
}

export interface LeakAudit {
  /** Feed a raw HTTP response body (or any string) to be scanned. */
  recordResponseBody(label: string, body: unknown): void;
  /** Feed an arbitrary surface (e.g. a receipt row, worker env dump) to be scanned. */
  record(source: LeakSource, label: string, text: unknown): void;
  /** Optional OTel/OTLP span collector — returns the endpoint to point OTel at. */
  attachOtlpSpanCollector(): Promise<string>;
  /**
   * Throw iff `secret` appears in any captured surface outside `allow`. Returns
   * the set of sources that actually captured something (so a test can assert the
   * instrumentation was truly exercised, not silently empty).
   */
  assertNoCredentialLeak(secret: string, allow?: AllowedChannel[]): { sourcesTouched: LeakSource[] };
  /** All captured entries (for debugging / coverage assertions). */
  snapshot(): CapturedEntry[];
  /** Clear captured entries (keep hooks installed). */
  reset(): void;
  /** Restore every hooked surface. */
  uninstall(): Promise<void>;
}

/**
 * Install the capture over the real instrumentation surfaces. Call in a
 * `beforeAll`/`beforeEach`; `uninstall()` in the matching teardown.
 */
export function installLeakAudit(): LeakAudit {
  const entries: CapturedEntry[] = [];
  const record = (source: LeakSource, label: string, text: unknown) => {
    entries.push({ source, label, text: safeStringify(text) });
  };

  // --- 1. pino logger singleton (AND its children) ---
  // pino-http logs the request/response record through `logger.child(...)`,
  // whose level methods are DISTINCT from the parent's. Spying only the parent
  // would miss every HTTP request log (the primary leak vector). So we patch the
  // parent's level methods AND wrap `child()` to recursively patch each child at
  // creation — capturing the merged record (incl. `customProps`' reqBody on
  // 4xx/5xx) BEFORE it reaches the pino transport worker.
  type PinoLike = Record<LoggerLevel, (...args: unknown[]) => void> & {
    child?: (...args: unknown[]) => PinoLike;
  };
  const loggerObj = logger as unknown as PinoLike;
  const originalLevels: Partial<Record<LoggerLevel, (...args: unknown[]) => void>> = {};
  let originalChild: PinoLike["child"];

  const patchLevels = (target: PinoLike, saveOriginals: boolean) => {
    for (const level of LOGGER_LEVELS) {
      const original = target[level];
      if (typeof original !== "function") continue;
      if (saveOriginals) originalLevels[level] = original;
      target[level] = function patched(this: unknown, ...args: unknown[]) {
        record(LEAK_SOURCES.logPino, `logger.${level}`, args.map(safeStringify).join(" "));
        return (original as (...a: unknown[]) => void).apply(this, args);
      };
    }
  };
  patchLevels(loggerObj, true);
  if (typeof loggerObj.child === "function") {
    originalChild = loggerObj.child;
    loggerObj.child = function patchedChild(this: unknown, ...args: unknown[]) {
      const child = (originalChild as (...a: unknown[]) => PinoLike).apply(this, args);
      patchLevels(child, false); // ephemeral child — no restoration needed
      if (typeof child.child === "function") {
        const grandOriginal = child.child;
        child.child = function nestedChild(this: unknown, ...a: unknown[]) {
          const g = (grandOriginal as (...x: unknown[]) => PinoLike).apply(this, a);
          patchLevels(g, false);
          return g;
        };
      }
      return child;
    };
  }

  // --- 2. stdout / stderr (transport output + reporter) ---
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const wrapWrite = (source: LeakSource, original: typeof process.stdout.write) =>
    function patched(this: unknown, chunk: unknown, ...rest: unknown[]) {
      record(source, source, chunk);
      return (original as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
    } as typeof process.stdout.write;
  process.stdout.write = wrapWrite(LEAK_SOURCES.stdout, originalStdoutWrite);
  process.stderr.write = wrapWrite(LEAK_SOURCES.stderr, originalStderrWrite);

  // --- 3. console ---
  const consoleMethods: Array<"log" | "info" | "warn" | "error" | "debug"> = [
    "log",
    "info",
    "warn",
    "error",
    "debug",
  ];
  const originalConsole: Partial<Record<string, (...args: unknown[]) => void>> = {};
  for (const method of consoleMethods) {
    const original = console[method] as (...args: unknown[]) => void;
    originalConsole[method] = original;
    console[method] = ((...args: unknown[]) => {
      record(LEAK_SOURCES.console, `console.${method}`, args.map(safeStringify).join(" "));
      original(...args);
    }) as never;
  }

  // --- 5. optional OTLP span collector ---
  let spanCollector: Server | null = null;

  return {
    recordResponseBody(label, body) {
      record(LEAK_SOURCES.responseBody, label, body);
    },
    record,
    async attachOtlpSpanCollector() {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          record(LEAK_SOURCES.spanOtlp, `otlp:${req.url ?? ""}`, Buffer.concat(chunks).toString("utf8"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      spanCollector = server;
      const address = server.address() as AddressInfo;
      return `http://127.0.0.1:${address.port}`;
    },
    assertNoCredentialLeak(secret, allow = []) {
      if (!secret) throw new Error("assertNoCredentialLeak requires a non-empty secret to search for.");
      const sourcesTouched = new Set<LeakSource>();
      const violations: Array<{ source: LeakSource; label: string; excerpt: string }> = [];
      for (const entry of entries) {
        if (entry.text.length > 0) sourcesTouched.add(entry.source);
        if (!entry.text.includes(secret)) continue;
        const sanctioned = allow.some((a) => a.source === entry.source && a.label === entry.label);
        if (sanctioned) continue;
        // Mask the secret so the guardrail never becomes a leak itself.
        const masked = entry.text.split(secret).join("«REDACTED-LEAK»");
        const idx = masked.indexOf("«REDACTED-LEAK»");
        const excerpt = masked.slice(Math.max(0, idx - 40), idx + 60);
        violations.push({ source: entry.source, label: entry.label, excerpt });
      }
      if (violations.length > 0) {
        const detail = violations
          .map((v) => `  - ${v.source} [${v.label}]: …${v.excerpt}…`)
          .join("\n");
        throw new Error(
          `CREDENTIAL LEAK: the custodied token appeared in ${violations.length} instrumentation surface(s):\n${detail}`,
        );
      }
      return { sourcesTouched: [...sourcesTouched] };
    },
    snapshot() {
      return [...entries];
    },
    reset() {
      entries.length = 0;
    },
    async uninstall() {
      for (const level of LOGGER_LEVELS) {
        if (originalLevels[level]) loggerObj[level] = originalLevels[level]!;
      }
      if (originalChild) loggerObj.child = originalChild;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      for (const method of consoleMethods) {
        if (originalConsole[method]) console[method] = originalConsole[method] as never;
      }
      if (spanCollector) {
        await new Promise<void>((resolve) => spanCollector!.close(() => resolve()));
        spanCollector = null;
      }
    },
  };
}
