#!/usr/bin/env node
/**
 * run-flaky-suite.mjs
 *
 * Runs a test-suite command and, ONLY if it fails with a known-infrastructure
 * flake signature, reruns it exactly once. Used by deploy-production's sharded
 * deploy-tests gate so a residual embedded-Postgres teardown flake (#254,
 * "CONNECTION_ENDED" during teardown-under-load) cannot wedge a legitimate
 * production deploy — while still failing hard on real regressions.
 *
 * Guarantee preserved: a real test failure (no flake signature) fails
 * immediately with no rerun, and a flake that PERSISTS after one rerun also
 * fails. The retry only ever forgives a single, signature-matched infra blip on
 * the exact deploy SHA — it never masks a reproducible failure.
 *
 * Usage:
 *   node scripts/run-flaky-suite.mjs <command> [args...]
 *   node scripts/run-flaky-suite.mjs pnpm test:run:serialized -- --shard-index 0 --shard-count 4
 */

import { spawn } from "node:child_process";
import process from "node:process";

// Infra-flake signatures that justify a single rerun. Keep this tight: only
// non-deterministic infrastructure failures belong here, never assertion text.
export const FLAKE_SIGNATURES = ["CONNECTION_ENDED"];

/**
 * Pure decision function (unit-testable): should we rerun once?
 * @param {string} output combined stdout+stderr of the run
 * @param {number} exitCode process exit code
 * @param {string[]} [signatures]
 * @returns {boolean}
 */
export function isRetriableFlake(output, exitCode, signatures = FLAKE_SIGNATURES) {
  if (exitCode === 0) return false;
  return signatures.some((sig) => output.includes(sig));
}

function runOnce(exe, args) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] });
    let combined = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      combined += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      combined += text;
      process.stderr.write(text);
    });
    child.on("error", (err) => {
      const text = `run-flaky-suite: failed to spawn ${exe}: ${err.message}\n`;
      combined += text;
      process.stderr.write(text);
      resolve({ code: 1, output: combined });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output: combined }));
  });
}

async function main() {
  let argv = process.argv.slice(2);
  if (argv[0] === "--") argv = argv.slice(1);
  if (argv.length === 0) {
    console.error("Usage: run-flaky-suite.mjs <command> [args...]");
    process.exit(2);
  }
  const [exe, ...args] = argv;

  console.log(`[flaky-suite] running: ${exe} ${args.join(" ")}`);
  let result = await runOnce(exe, args);

  if (isRetriableFlake(result.output, result.code)) {
    console.log(
      `::warning::[flaky-suite] detected infra-flake signature ` +
        `(${FLAKE_SIGNATURES.join(", ")}); rerunning ONCE on the same deploy SHA`,
    );
    result = await runOnce(exe, args);
    if (result.code !== 0 && isRetriableFlake(result.output, result.code)) {
      console.error(
        "::error::[flaky-suite] flake signature persisted after one rerun — failing " +
          "(not masking a possible real regression)",
      );
    }
  }

  process.exit(result.code);
}

const invokedDirectly = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main();
}
