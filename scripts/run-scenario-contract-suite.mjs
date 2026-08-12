#!/usr/bin/env node
/**
 * run-scenario-contract-suite.mjs
 *
 * Runs the Scenario Contract Suite as a distinct, named, REQUIRED shipping gate
 * for changes under the Proxy / Judgment / Execution paths (founder invariant:
 * the suite becomes a required gate for those flows). It is wired into both the
 * PR workflow and deploy-production so the same suite that guards merges also
 * guards what actually ships.
 *
 * The suite itself is owned by Lane B and lives at:
 *
 *     server/src/__tests__/scenario-contract/
 *
 * COORDINATION: this runner only REFERENCES that path — it never edits the
 * suite. It classifies the directory into four states so absence, deletion, or
 * a naming mismatch can never silently revert the gate to fail-open:
 *
 *   - absent / empty : Lane B has not landed the suite yet. Skips with a loud
 *     notice (exit 0) so it does not break CI BEFORE the suite exists — UNLESS
 *     PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1, which makes absence fatal. Flip
 *     that repo variable on the moment Lane B merges (coordinate on the path).
 *   - misnamed : the directory exists and has files, but none look like tests
 *     (*.test.ts / *.spec.ts and js/tsx/mts/cts variants). This is FATAL
 *     regardless of the required flag — a populated suite dir that runs zero
 *     tests is a silently-dead gate, exactly the failure this guard prevents.
 *   - ready : real test files exist → run them and propagate failures
 *     (fail-closed).
 *
 * Usage: node scripts/run-scenario-contract-suite.mjs
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUITE_REL = "server/src/__tests__/scenario-contract";
const suiteDir = path.join(repoRoot, SUITE_REL);

// Accept both *.test.* and *.spec.* across ts/tsx/mts/cts and js variants, so
// Lane B naming the files differently cannot make the gate silently no-op.
export const RECOGNIZED_TEST_RE = /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Pure classifier so the state machine is unit-testable without a real tree.
 * @param {{ exists: boolean, files: string[] }} input - `files` is the flat
 *   list of file paths found under the directory ([] when none / not present).
 * @returns {"absent" | "empty" | "misnamed" | "ready"}
 */
export function classifySuite({ exists, files }) {
  if (!exists) return "absent";
  if (!files || files.length === 0) return "empty";
  if (files.some((file) => RECOGNIZED_TEST_RE.test(file))) return "ready";
  return "misnamed";
}

function listFilesRecursively(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const abs = path.join(current, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else files.push(abs);
    }
  };
  walk(dir);
  return files;
}

function main() {
  const requireSuite = process.env.PAPERCLIP_SCENARIO_CONTRACT_REQUIRED === "1";
  const exists = existsSync(suiteDir) && statSync(suiteDir).isDirectory();
  const files = exists ? listFilesRecursively(suiteDir) : [];
  const state = classifySuite({ exists, files });

  if (state === "misnamed") {
    console.error(
      `::error::${SUITE_REL} exists with ${files.length} file(s) but none match ` +
        `*.test.* / *.spec.* — the Scenario Contract gate would run zero tests. ` +
        `Refusing to silently skip (coordinate on Lane B's file naming).`,
    );
    process.exit(1);
  }

  if (state === "absent" || state === "empty") {
    const message = `Scenario Contract Suite not present yet at ${SUITE_REL} (Lane B dependency).`;
    if (requireSuite) {
      console.error(`::error::${message} PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1 makes this fatal.`);
      process.exit(1);
    }
    console.log(`::warning::${message} Skipping (set PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1 to enforce).`);
    process.exit(0);
  }

  // state === "ready"
  // Suite files exist: never allow embedded-Postgres probe failure to
  // describe.skip the whole gate green. Force fail-closed for the child.
  console.log(`Running Scenario Contract Suite: ${SUITE_REL} (${files.length} file(s))`);
  const result = spawnSync(
    "pnpm",
    ["exec", "vitest", "run", "--project", "@paperclipai/server", SUITE_REL],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED: "1",
        // Suite has landed — absence soft-skip no longer applies to this path,
        // but keep REQUIRED sticky so nested helpers share the same posture.
        PAPERCLIP_SCENARIO_CONTRACT_REQUIRED:
          process.env.PAPERCLIP_SCENARIO_CONTRACT_REQUIRED === "0"
            ? "0"
            : "1",
      },
    },
  );

  if (result.status !== 0) {
    console.error("::error::Scenario Contract Suite failed — blocking.");
    process.exit(result.status ?? 1);
  }
  console.log("Scenario Contract Suite passed.");
}

const invokedDirectly =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main();
}
