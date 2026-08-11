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
 * suite. Until Lane B's files land, the directory is absent; this runner then
 * skips with a loud notice (exit 0) so it does not break existing CI. The
 * moment real *.test.ts files appear at that path, the suite is executed and
 * its failures propagate (fail-closed). Set PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1
 * to turn absence itself into a failure (use once Lane B has merged).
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

function hasTestFiles(dir) {
  let found = false;
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const abs = path.join(current, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.test\.(ts|tsx|mts|cts)$/.test(entry)) found = true;
      if (found) return;
    }
  };
  walk(dir);
  return found;
}

function main() {
  const requireSuite = process.env.PAPERCLIP_SCENARIO_CONTRACT_REQUIRED === "1";

  if (!existsSync(suiteDir) || !statSync(suiteDir).isDirectory() || !hasTestFiles(suiteDir)) {
    const message = `Scenario Contract Suite not present yet at ${SUITE_REL} (Lane B dependency).`;
    if (requireSuite) {
      console.error(`::error::${message} PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1 makes this fatal.`);
      process.exit(1);
    }
    console.log(`::warning::${message} Skipping (set PAPERCLIP_SCENARIO_CONTRACT_REQUIRED=1 to enforce).`);
    process.exit(0);
  }

  console.log(`Running Scenario Contract Suite: ${SUITE_REL}`);
  const result = spawnSync(
    "pnpm",
    ["exec", "vitest", "run", "--project", "@paperclipai/server", SUITE_REL],
    { cwd: repoRoot, stdio: "inherit" },
  );

  if (result.status !== 0) {
    console.error("::error::Scenario Contract Suite failed — blocking.");
    process.exit(result.status ?? 1);
  }
  console.log("Scenario Contract Suite passed.");
}

main();
