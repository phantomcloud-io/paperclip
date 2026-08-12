/**
 * Standing contract — execute-path adapter-core must forward agent git identity.
 *
 * WHY THIS EXISTS (VAN-241 #19 smoke, run 5383b99a…, 2026-08-12)
 * ----------------------------------------------------------------
 * Paperclip mint+attach wrote `paperclipPhantomAgentGitIdentity` onto
 * `heartbeat_runs.context_snapshot` correctly. The Phantom worker refused the
 * repo-bound run with "atlas-worker command could not be created" because
 * `metadata.agentGitIdentity` never arrived.
 *
 * Root cause: production execute loads `@phantomagent/adapter-paperclip-facade`
 * from the *managed plugin tree* (`adapter-plugins/`), whose nested
 * `@phantomagent/adapter-core` was still **0.2.8** — the release that never
 * forwarded the identity key. The server package dependency was already
 * **0.2.9** (with the forward). Lane B chain contracts greened against the
 * server dep / CI path and never exercised the plugin tree that production
 * actually invokes.
 *
 * Recovery UI then aliased `repository_materialization_failed` (receipt missing
 * because the worker never started) to Workspace Validation — a mislabel, not
 * the first failure.
 *
 * THIS CONTRACT
 * -------------
 * 1. Resolves execute-path `goal.js` (plugin tree preferred; else server dep).
 * 2. Pins resolved package version to **≥ 0.2.9** (the first release with the forward).
 * 3. Proves Paperclip identity on context → `metadata.agentGitIdentity`.
 * 4. Mutations that must stay red:
 *    - force plugin-tree / env path at adapter-core 0.2.8 → version pin RED
 *    - 0.2.8-shaped stub (no forward) → identity missing RED
 *    - real goal.js with the identity-forward block deleted → identity missing RED
 *    - wrong dependency tree (REQUIRE_PLUGIN_TREE=1, no plugin tree) → RED
 *
 * Set `PAPERCLIP_REQUIRE_PLUGIN_TREE=1` (hosted/cert jobs) to refuse the
 * server-dep fallback — that is the false-green class that burned production.
 */

import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY,
  attachAgentGitIdentityRunMetadata,
} from "../services/phantom-run-metadata.js";
import { deriveAgentGitIdentity } from "../services/agent-git-identity.js";

const AGENT = {
  id: "2fe65f67-cb45-422e-ba09-bafad2993f3b",
  name: "Proxy",
  companyId: "72a5a937-ed4f-4d7e-94df-185b8fa95da7",
} as const;

const IDENTITY = deriveAgentGitIdentity(AGENT);

/** First adapter-core release that forwards paperclipPhantomAgentGitIdentity. */
const MIN_ADAPTER_CORE_VERSION = "0.2.9";

type BuildRunTaskMetadata = (input: {
  runId: string;
  agent: { id: string; companyId: string; name: string };
  context: Record<string, unknown>;
  config: { applicationClientId: string };
}) => Record<string, unknown>;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const target = tempDirs.pop();
    if (!target) continue;
    rmSync(target, { recursive: true, force: true });
  }
});

function parseSemverTriplet(version: string): [number, number, number] {
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`unparseable semver: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function semverGte(version: string, minimum: string): boolean {
  const [a, b, c] = parseSemverTriplet(version);
  const [x, y, z] = parseSemverTriplet(minimum);
  if (a !== x) return a > x;
  if (b !== y) return b > y;
  return c >= z;
}

const STALE_GOAL_JS = `
export function buildRunTaskMetadata({ context }) {
  const metadata = {};
  if (context.paperclipPhantomRepositoryDelivery) {
    metadata.repositoryDelivery = context.paperclipPhantomRepositoryDelivery;
  }
  return metadata;
}
`;

/** 0.2.8-shaped stub: returns metadata without reading the identity context key. */
function writeStaleGoalJs(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "adapter-core-028-"));
  tempDirs.push(dir);
  const goalJs = path.join(dir, "goal.js");
  writeFileSync(goalJs, STALE_GOAL_JS, "utf8");
  return goalJs;
}

/** Fake adapter-core@0.2.8 package layout for version-pin mutation. */
function writeStaleAdapterCorePackage(): { goalJs: string; version: string } {
  const root = mkdtempSync(path.join(tmpdir(), "adapter-core-pkg-028-"));
  tempDirs.push(root);
  const dist = path.join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "@phantomagent/adapter-core",
      version: "0.2.8",
      type: "module",
    }),
    "utf8",
  );
  const goalJs = path.join(dist, "goal.js");
  writeFileSync(goalJs, STALE_GOAL_JS, "utf8");
  return { goalJs, version: "0.2.8" };
}

/**
 * Write a sibling of real goal.js with the identity-forward assignment deleted.
 * Kept next to the installed package so bare imports still resolve — proves the
 * installed forward is load-bearing, not decorative.
 */
function writeMutatedRealGoalJs(sourceGoalJs: string): string {
  const original = readFileSync(sourceGoalJs, "utf8");
  if (!/metadata\.agentGitIdentity\s*=/.test(original)) {
    throw new Error(
      `refusing to mutate ${sourceGoalJs}: no agentGitIdentity forward to delete ` +
        `(package is already the 0.2.8 failure mode)`,
    );
  }
  const mutated = original.replace(
    /^\s*metadata\.agentGitIdentity\s*=\s*[^;]+;\s*$/gm,
    "  /* MUTATION: identity forward deleted */",
  );
  if (mutated === original || /metadata\.agentGitIdentity\s*=/.test(mutated)) {
    throw new Error(`mutation did not remove metadata.agentGitIdentity assignment from ${sourceGoalJs}`);
  }
  const goalJs = path.join(path.dirname(sourceGoalJs), `goal.mutated.${process.pid}.js`);
  writeFileSync(goalJs, mutated, "utf8");
  tempDirs.push(goalJs);
  return goalJs;
}

async function loadBuildRunTaskMetadata(goalJs: string): Promise<BuildRunTaskMetadata> {
  const mod = await import(`${pathToFileURL(goalJs).href}?t=${Date.now()}`);
  if (typeof mod.buildRunTaskMetadata !== "function") {
    throw new Error(`${goalJs} has no buildRunTaskMetadata`);
  }
  return mod.buildRunTaskMetadata as BuildRunTaskMetadata;
}

function resolveExecutePathGoalJs(): { goalJs: string; version: string; source: string } {
  const override = process.env.PAPERCLIP_ADAPTER_CORE_GOAL?.trim();
  if (override) {
    accessSync(override, fsConstants.R_OK);
    const pkgPath = path.join(path.dirname(override), "..", "package.json");
    const version = JSON.parse(readFileSync(pkgPath, "utf8")).version as string;
    return { goalJs: override, version, source: "env" };
  }

  const pluginRoot = path.join(
    homedir(),
    ".paperclip",
    "adapter-plugins",
    "node_modules",
    "@phantomagent",
    "adapter-core",
  );
  const pluginGoal = path.join(pluginRoot, "dist", "goal.js");
  try {
    accessSync(pluginGoal, fsConstants.R_OK);
    const version = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8"))
      .version as string;
    return { goalJs: pluginGoal, version, source: "plugin-tree" };
  } catch {
    // fall through
  }

  if (process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE === "1") {
    throw new Error(
      "PAPERCLIP_REQUIRE_PLUGIN_TREE=1 but ~/.paperclip/adapter-plugins/.../adapter-core is missing. " +
        "Hosted/cert jobs must not green on server-dep alone (VAN-241 5383b99a false-green class).",
    );
  }

  const entry = fileURLToPath(import.meta.resolve("@phantomagent/adapter-core"));
  const root = path.dirname(path.dirname(entry)); // dist/ -> package root
  const goalJs = path.join(root, "dist", "goal.js");
  accessSync(goalJs, fsConstants.R_OK);
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version as string;
  return { goalJs, version, source: "server-dep" };
}

function dispatchWithIdentity(buildRunTaskMetadata: BuildRunTaskMetadata) {
  const context: Record<string, unknown> = {
    paperclipPhantomRepositoryDelivery: {
      version: 1,
      repos: [{ name: "paperclip", url: "https://github.com/PhantomOrganization/paperclip" }],
    },
  };
  attachAgentGitIdentityRunMetadata(context, IDENTITY);
  expect(context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY]).toEqual(IDENTITY);

  return buildRunTaskMetadata({
    runId: "5383b99a-b485-417a-bbc5-fcfc3391d3a0",
    agent: AGENT,
    context,
    config: { applicationClientId: "paperclip-proxy" },
  });
}

describe("execute-path adapter-core identity forward (plugin tree seam)", () => {
  it("MUTATION: force adapter-core 0.2.8 fails the ≥0.2.9 version pin (must stay red)", () => {
    const stale = writeStaleAdapterCorePackage();
    expect(semverGte(stale.version, MIN_ADAPTER_CORE_VERSION)).toBe(false);
    const prev = process.env.PAPERCLIP_ADAPTER_CORE_GOAL;
    process.env.PAPERCLIP_ADAPTER_CORE_GOAL = stale.goalJs;
    try {
      const resolved = resolveExecutePathGoalJs();
      expect(resolved.source).toBe("env");
      expect(resolved.version).toBe("0.2.8");
      expect(semverGte(resolved.version, MIN_ADAPTER_CORE_VERSION)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.PAPERCLIP_ADAPTER_CORE_GOAL;
      else process.env.PAPERCLIP_ADAPTER_CORE_GOAL = prev;
    }
  });

  it("MUTATION: 0.2.8-shaped mapper drops Paperclip identity (must stay red)", async () => {
    const buildRunTaskMetadata = await loadBuildRunTaskMetadata(writeStaleGoalJs());
    const metadata = dispatchWithIdentity(buildRunTaskMetadata);
    expect(Object.keys(metadata)).not.toContain("agentGitIdentity");
    expect(metadata.repositoryDelivery).toBeTruthy();
  });

  it("MUTATION: deleting the real identity-forward block turns green path red", async () => {
    const { goalJs, version } = resolveExecutePathGoalJs();
    expect(semverGte(version, MIN_ADAPTER_CORE_VERSION)).toBe(true);
    const mutated = writeMutatedRealGoalJs(goalJs);
    const buildRunTaskMetadata = await loadBuildRunTaskMetadata(mutated);
    const metadata = dispatchWithIdentity(buildRunTaskMetadata);
    expect(Object.keys(metadata)).not.toContain("agentGitIdentity");
  });

  it("MUTATION: REQUIRE_PLUGIN_TREE=1 fails closed when only server-dep is available", () => {
    const emptyHome = mkdtempSync(path.join(tmpdir(), "no-plugin-tree-"));
    tempDirs.push(emptyHome);
    const prevHome = process.env.HOME;
    const prevRequire = process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE;
    const prevGoal = process.env.PAPERCLIP_ADAPTER_CORE_GOAL;
    process.env.HOME = emptyHome;
    process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE = "1";
    delete process.env.PAPERCLIP_ADAPTER_CORE_GOAL;
    try {
      expect(() => resolveExecutePathGoalJs()).toThrow(/PAPERCLIP_REQUIRE_PLUGIN_TREE=1/);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevRequire === undefined) delete process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE;
      else process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE = prevRequire;
      if (prevGoal === undefined) delete process.env.PAPERCLIP_ADAPTER_CORE_GOAL;
      else process.env.PAPERCLIP_ADAPTER_CORE_GOAL = prevGoal;
    }
  });

  it("execute-path adapter-core ≥0.2.9 forwards identity onto dispatch metadata", async () => {
    const { goalJs, version, source } = resolveExecutePathGoalJs();
    expect(["env", "plugin-tree", "server-dep"]).toContain(source);
    if (process.env.PAPERCLIP_REQUIRE_PLUGIN_TREE === "1") {
      expect(source).toBe("plugin-tree");
    }
    expect(semverGte(version, MIN_ADAPTER_CORE_VERSION)).toBe(true);
    const buildRunTaskMetadata = await loadBuildRunTaskMetadata(goalJs);
    const metadata = dispatchWithIdentity(buildRunTaskMetadata);
    expect(metadata.agentGitIdentity).toEqual(IDENTITY);
  });
});
