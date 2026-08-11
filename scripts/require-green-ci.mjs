#!/usr/bin/env node
/**
 * require-green-ci.mjs
 *
 * DEFENSE-IN-DEPTH for issue #271 ("red required CI cannot silently reach
 * production"). It re-reads recorded check status for the exact deploy SHA and
 * refuses when a required context is failing.
 *
 * IMPORTANT — this is NOT the load-bearing guarantee. Recorded PR checks live on
 * the PR-head SHA; squash/rebase/direct-push produce a DIFFERENT SHA on main
 * with no checks, so a required context reads "missing" (tolerated) and this
 * gate is a no-op on those merges. The real guarantee is deploy-production
 * re-EXECUTING the full test suite, the scenario-contract suite, and the build
 * on the deploy SHA (see deploy-production.yml). This job adds value only when
 * checks ARE present on the deploy SHA (merge-commit / merge-queue strategies)
 * or when someone bypass-merges a PR whose checks are recorded and red.
 *
 * CONTEXT SELECTION: only pass contexts that ALWAYS run to --require. A
 * path-filtered leaf check that GitHub records as "skipped" normalizes to
 * "success" here (see checkRunState), so it cannot be used to block — use an
 * always-on aggregate like "verify" instead.
 *
 * Policy:
 *   - required context FAILED   -> block (this is the #271 case).
 *   - required context PENDING  -> block (unresolved is not green).
 *   - required context MISSING  -> block only with --strict-missing; otherwise
 *                                  warn. Squash/merge commits and direct pushes
 *                                  produce main SHAs that carry no PR checks, so
 *                                  fail-closed-on-missing would brick every
 *                                  legitimate deploy. The inline suite gates in
 *                                  deploy-production (which run on the deploy SHA
 *                                  itself) cover the "no checks at all" case;
 *                                  flip --strict-missing on once branch
 *                                  protection guarantees checks on the merged
 *                                  SHA (e.g. a merge queue).
 *
 * Usage:
 *   node scripts/require-green-ci.mjs \
 *     --repo owner/name --sha <sha> \
 *     --require "verify,Scenario Contract Suite" \
 *     [--strict-missing] [--attempts 20] [--interval-ms 15000]
 *
 * Auth: GITHUB_TOKEN (or --token) for the GitHub REST API.
 * Exit codes: 0 = all required contexts green (or missing without strict);
 *             1 = a required context failed / pending / (strict) missing.
 */

/** @typedef {"success" | "failure" | "pending" | "missing"} CheckState */

const STATE_RANK = { failure: 3, pending: 2, success: 1, missing: 0 };

function worseState(a, b) {
  return STATE_RANK[a] >= STATE_RANK[b] ? a : b;
}

/**
 * Map a GitHub check-run to a normalized state.
 * @param {{status?: string, conclusion?: string|null}} run
 * @returns {CheckState}
 */
function checkRunState(run) {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      // GUARD/CAVEAT: "skipped" and "neutral" count as green on purpose —
      // GitHub records a conditionally-not-run check (e.g. path-filtered) as
      // "skipped", and blocking on it would wedge every unrelated deploy. The
      // consequence is that a path-filtered REQUIRED leaf check which skips
      // reads as green here. Mitigation: only ever require always-on aggregate
      // contexts (see the CONTEXT SELECTION note in the header); the leaf
      // Scenario Contract gate is enforced by re-execution on the deploy SHA,
      // not by this status query.
      return "success";
    default:
      // failure, timed_out, cancelled, action_required, startup_failure, stale, null
      return "failure";
  }
}

/**
 * Map a legacy commit status to a normalized state.
 * @param {{state?: string}} status
 * @returns {CheckState}
 */
function commitStatusState(status) {
  switch (status.state) {
    case "success":
      return "success";
    case "pending":
      return "pending";
    default:
      return "failure"; // failure, error
  }
}

/**
 * Normalize the GitHub check-runs + commit-statuses payloads into a flat
 * name -> state list. Pure, so it is unit-testable without the network.
 * @param {{checkRuns?: Array<{name?: string, status?: string, conclusion?: string|null}>,
 *          statuses?: Array<{context?: string, state?: string}>}} input
 * @returns {Array<{name: string, state: CheckState}>}
 */
export function normalizeChecks({ checkRuns = [], statuses = [] } = {}) {
  const out = [];
  for (const run of checkRuns) {
    if (!run || typeof run.name !== "string") continue;
    out.push({ name: run.name, state: checkRunState(run) });
  }
  for (const status of statuses) {
    if (!status || typeof status.context !== "string") continue;
    out.push({ name: status.context, state: commitStatusState(status) });
  }
  return out;
}

/**
 * Decide whether the deploy may proceed.
 * @param {{requiredContexts: string[],
 *          checks: Array<{name: string, state: CheckState}>,
 *          strictMissing?: boolean}} input
 * @returns {{ok: boolean, blocking: Array<{name: string, state: CheckState}>,
 *            warnings: Array<{name: string, state: CheckState}>,
 *            resolved: Array<{name: string, state: CheckState}>}}
 */
export function evaluateRequiredChecks({ requiredContexts, checks, strictMissing = false }) {
  const byName = new Map();
  for (const check of checks) {
    const prior = byName.get(check.name);
    byName.set(check.name, prior ? worseState(prior, check.state) : check.state);
  }

  const resolved = [];
  const blocking = [];
  const warnings = [];

  for (const context of requiredContexts) {
    const state = byName.get(context) ?? "missing";
    resolved.push({ name: context, state });

    if (state === "failure" || state === "pending") {
      blocking.push({ name: context, state });
    } else if (state === "missing") {
      if (strictMissing) blocking.push({ name: context, state });
      else warnings.push({ name: context, state });
    }
  }

  return { ok: blocking.length === 0, blocking, warnings, resolved };
}

function parseArgs(argv) {
  const args = {
    repo: process.env.GITHUB_REPOSITORY ?? "",
    sha: process.env.GITHUB_SHA ?? "",
    require: "",
    strictMissing: false,
    attempts: 20,
    intervalMs: 15000,
    token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[(i += 1)];
    if (arg === "--repo") args.repo = next();
    else if (arg === "--sha") args.sha = next();
    else if (arg === "--require") args.require = next();
    else if (arg === "--strict-missing") args.strictMissing = true;
    else if (arg === "--attempts") args.attempts = Number(next());
    else if (arg === "--interval-ms") args.intervalMs = Number(next());
    else if (arg === "--token") args.token = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const requiredContexts = args.require
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!args.repo) throw new Error("Missing --repo (or GITHUB_REPOSITORY)");
  if (!args.sha) throw new Error("Missing --sha (or GITHUB_SHA)");
  if (requiredContexts.length === 0) throw new Error("Missing --require <csv of contexts>");
  if (!args.token) throw new Error("Missing GITHUB_TOKEN (or --token)");
  if (!Number.isFinite(args.attempts) || args.attempts < 1) args.attempts = 20;
  if (!Number.isFinite(args.intervalMs) || args.intervalMs < 0) args.intervalMs = 15000;
  return { ...args, requiredContexts };
}

async function ghGet(path, token) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "paperclip-require-green-ci",
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${path} -> HTTP ${res.status}`);
  return res.json();
}

async function fetchChecks(repo, sha, token) {
  const [checkRunsResp, statusResp] = await Promise.all([
    ghGet(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, token),
    ghGet(`/repos/${repo}/commits/${sha}/status`, token),
  ]);
  return normalizeChecks({
    checkRuns: checkRunsResp?.check_runs ?? [],
    statuses: statusResp?.statuses ?? [],
  });
}

function describe(resolved) {
  return resolved.map((r) => `${r.name}=${r.state}`).join(", ");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`Required-CI gate for ${args.repo}@${args.sha}`);
  console.log(`Required contexts: ${args.requiredContexts.join(", ")}`);
  console.log(`strict-missing: ${args.strictMissing}`);

  let last = null;
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    const checks = await fetchChecks(args.repo, args.sha, args.token);
    last = evaluateRequiredChecks({
      requiredContexts: args.requiredContexts,
      checks,
      strictMissing: args.strictMissing,
    });
    console.log(`  attempt ${attempt}/${args.attempts}: ${describe(last.resolved)}`);

    const hasFailure = last.blocking.some((b) => b.state === "failure");
    if (hasFailure) {
      console.error(
        `::error::Required CI is RED for ${args.sha}; blocking deploy: ` +
          `${last.blocking.map((b) => `${b.name}=${b.state}`).join(", ")}`,
      );
      process.exit(1);
    }

    if (last.ok) break;

    // Only pending / (non-strict) missing remain — keep polling for pending.
    const stillPending = last.blocking.some((b) => b.state === "pending");
    if (!stillPending) break;
    if (attempt < args.attempts) await sleep(args.intervalMs);
  }

  if (!last || !last.ok) {
    console.error(
      `::error::Required CI not green for ${args.sha}; blocking deploy: ` +
        `${(last?.blocking ?? []).map((b) => `${b.name}=${b.state}`).join(", ")}`,
    );
    process.exit(1);
  }

  for (const warning of last.warnings) {
    console.log(
      `::warning::Required context "${warning.name}" is ${warning.state} for ${args.sha} ` +
        `(tolerated without --strict-missing; inline deploy gates still run on this SHA).`,
    );
  }
  console.log(`Required CI gate passed: ${describe(last.resolved)}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const invokedDirectly =
  process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
