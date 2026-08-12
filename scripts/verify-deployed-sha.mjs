#!/usr/bin/env node
/**
 * verify-deployed-sha.mjs
 *
 * Fails the deploy unless the *running* server reports the exact SHA that was
 * just shipped. This closes the "published artifact vs deployed runtime" gap:
 * building and pushing an image, or even running the deploy script, does not
 * prove the live process is running that code. We query the public /version
 * surface (server/src/routes/version.ts) and assert `git.fullSha` equals the
 * merged SHA. A stale image, a failed rolling restart, or a cached container
 * that never picked up the new tag all surface here as a hard failure.
 *
 * Usage:
 *   node scripts/verify-deployed-sha.mjs \
 *     --url https://paperclip.phantomagent.io/api/version \
 *     --expected-sha <full-40-hex-sha> \
 *     [--attempts 30] [--interval-ms 4000]
 *
 * Exit codes: 0 = live SHA matches; 1 = mismatch / unreachable / bad response.
 */

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Pure decision function so the gate is unit-testable without a live server.
 *
 * @param {{ expectedSha: string, body: unknown }} input
 * @returns {{ ok: boolean, reason: string, actualSha: string | null, source: string | null }}
 */
export function evaluateDeployedSha({ expectedSha, body }) {
  const expected = typeof expectedSha === "string" ? expectedSha.trim().toLowerCase() : "";
  if (!FULL_SHA_RE.test(expected)) {
    return { ok: false, reason: "expected_sha_invalid", actualSha: null, source: null };
  }

  if (!body || typeof body !== "object") {
    return { ok: false, reason: "response_not_object", actualSha: null, source: null };
  }

  const git = /** @type {Record<string, unknown>} */ (body).git;
  const source = typeof (/** @type {Record<string, unknown>} */ (body).source) === "string"
    ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (body).source)
    : null;

  if (!git || typeof git !== "object") {
    return { ok: false, reason: "git_field_missing", actualSha: null, source };
  }

  const gitRecord = /** @type {Record<string, unknown>} */ (git);
  if (gitRecord.available !== true) {
    // The running artifact cannot even report its own SHA — treat as a hard
    // failure: we can no longer prove what code is live.
    return { ok: false, reason: "running_sha_unavailable", actualSha: null, source };
  }

  const actual = typeof gitRecord.fullSha === "string" ? gitRecord.fullSha.trim().toLowerCase() : "";
  if (!FULL_SHA_RE.test(actual)) {
    return { ok: false, reason: "running_sha_malformed", actualSha: actual || null, source };
  }

  if (actual !== expected) {
    return { ok: false, reason: "sha_mismatch", actualSha: actual, source };
  }

  return { ok: true, reason: "match", actualSha: actual, source };
}

function parseArgs(argv) {
  const args = { url: "", expectedSha: "", attempts: 30, intervalMs: 4000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[(i += 1)];
    if (arg === "--url") args.url = next();
    else if (arg === "--expected-sha") args.expectedSha = next();
    else if (arg === "--attempts") args.attempts = Number(next());
    else if (arg === "--interval-ms") args.intervalMs = Number(next());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.url) throw new Error("Missing required --url");
  if (!args.expectedSha) throw new Error("Missing required --expected-sha");
  if (!Number.isFinite(args.attempts) || args.attempts < 1) args.attempts = 30;
  if (!Number.isFinite(args.intervalMs) || args.intervalMs < 0) args.intervalMs = 4000;
  return args;
}

async function fetchVersionBody(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const expected = args.expectedSha.trim().toLowerCase();
  console.log(`Verifying deployed SHA at ${args.url}`);
  console.log(`Expecting running fullSha == ${expected}`);

  let last = { ok: false, reason: "no_attempt", actualSha: null, source: null };
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    let body;
    try {
      body = await fetchVersionBody(args.url);
    } catch (err) {
      console.log(`  attempt ${attempt}/${args.attempts}: unreachable (${err.message})`);
      last = { ok: false, reason: "unreachable", actualSha: null, source: null };
      await sleep(args.intervalMs);
      continue;
    }

    last = evaluateDeployedSha({ expectedSha: expected, body });
    console.log(
      `  attempt ${attempt}/${args.attempts}: running=${last.actualSha ?? "?"} source=${last.source ?? "?"} -> ${last.reason}`,
    );
    if (last.ok) {
      console.log(`Deployed SHA verified: ${last.actualSha} (source=${last.source})`);
      process.exit(0);
    }
    // A confirmed mismatch during a rolling deploy may still converge (old
    // container answering) — keep polling until it does or attempts run out.
    await sleep(args.intervalMs);
  }

  console.error(
    `::error::Deployed SHA verification failed after ${args.attempts} attempts: ${last.reason} ` +
      `(running=${last.actualSha ?? "unknown"}, expected=${expected})`,
  );
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Only run the network/polling loop when invoked directly, so the pure
// evaluator can be imported by tests without side effects.
const invokedDirectly =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
