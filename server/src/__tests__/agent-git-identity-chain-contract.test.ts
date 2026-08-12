/**
 * Standing contract — Lane B identity chain hops 1→3 (producer → adapter → API shape).
 *
 * WHY THIS EXISTS
 * ---------------
 * agent#129 shipped a fail-closed worker before the producer chain was live on a real
 * dispatch; every repo-bound run died at launch. The revert (agent#132) put forging back.
 * agent#133 restores the worker fail-OPEN, but MUST NOT claim hop 1–3 green until this
 * contract proves the Paperclip-minted identity actually reaches
 * `metadata.agentGitIdentity` / the Execution payload shape through REAL adapter-core
 * 0.2.9 — not a mock of the mapper.
 *
 * Hops covered here (real modules, no mocks of the seams under test):
 *
 *   1. Paperclip mint + attach  — server/src/services/agent-git-identity.ts
 *                                 + attachAgentGitIdentityRunMetadata
 *   2. adapter-core 0.2.9       — @phantomagent/adapter-core (server dep; preferred
 *                                 over ~/.paperclip when that tree is absent in CI)
 *                                 buildRunTaskMetadata → metadata.agentGitIdentity
 *   3. API mapper               — pinned fixture of api agent-git-identity-run-metadata.ts
 *                                 (or live checkout via env / ~/repos/phantom/api)
 *                                 → normalized block as Execution.payload would carry
 *
 * Hops 4–5 live in agent#137 (worker fetch over real HTTP + real git authorship).
 *
 * Env overrides (optional):
 *   PAPERCLIP_ADAPTER_CORE_GOAL  absolute path to adapter-core dist/goal.js
 *   PHANTOM_API_AGENT_GIT_IDENTITY_MODULE  absolute path to the API mapper .ts
 */

import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_AGENT_GIT_EMAIL_DOMAIN,
  deriveAgentGitIdentity,
} from "../services/agent-git-identity.js";
import {
  PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY,
  attachAgentGitIdentityRunMetadata,
} from "../services/phantom-run-metadata.js";

const AGENT = {
  id: "3c7cca87-64c1-4bdf-9c79-5fa369557ea0",
  name: "Software Engineer",
} as const;

const HERE = path.dirname(fileURLToPath(import.meta.url));

const INSTALLED_PLUGIN_ADAPTER_CORE = path.join(
  homedir(),
  ".paperclip",
  "adapter-plugins",
  "node_modules",
  "@phantomagent",
  "adapter-core",
);

const PINNED_API_MAPPER_FIXTURE = path.join(
  HERE,
  "fixtures",
  "agent-git-identity-run-metadata.fixture.ts",
);

function mustExist(filePath: string, what: string): string {
  try {
    accessSync(filePath, fsConstants.R_OK);
  } catch {
    throw new Error(
      `Lane B standing contract cannot load ${what} at ${filePath}. ` +
        "Install @phantomagent/adapter-core@0.2.9 (server dep) or set " +
        "PAPERCLIP_ADAPTER_CORE_GOAL; ensure the pinned API mapper fixture exists " +
        "(or set PHANTOM_API_AGENT_GIT_IDENTITY_MODULE).",
    );
  }
  return filePath;
}

function resolveAdapterCoreGoal(): { goalJs: string; version: string; source: string } {
  const override = process.env.PAPERCLIP_ADAPTER_CORE_GOAL?.trim();
  if (override) {
    const goalJs = mustExist(override, "adapter-core buildRunTaskMetadata");
    const pkgPath = path.join(path.dirname(goalJs), "..", "package.json");
    const version = JSON.parse(readFileSync(pkgPath, "utf8")).version as string;
    return { goalJs, version, source: "env" };
  }

  // Prefer the operator-installed plugin tree when present (local hosted parity).
  try {
    accessSync(INSTALLED_PLUGIN_ADAPTER_CORE, fsConstants.R_OK);
    const version = JSON.parse(
      readFileSync(path.join(INSTALLED_PLUGIN_ADAPTER_CORE, "package.json"), "utf8"),
    ).version as string;
    const goalJs = mustExist(
      path.join(INSTALLED_PLUGIN_ADAPTER_CORE, "dist", "goal.js"),
      "adapter-core dist/goal.js",
    );
    return { goalJs, version, source: "plugin-tree" };
  } catch {
    // CI has no ~/.paperclip — fall through to the server package dependency.
  }

  // adapter-core exports only the ESM "import" condition (no "require"), so
  // createRequire(...).resolve('@phantomagent/adapter-core') throws
  // ERR_PACKAGE_PATH_NOT_EXPORTED. Resolve via import.meta, then walk up to the
  // package root for package.json + dist/goal.js.
  let entryJs: string;
  try {
    entryJs = fileURLToPath(import.meta.resolve("@phantomagent/adapter-core"));
  } catch (err) {
    // Fallback: pnpm/npm layout next to the server package.json.
    const candidateRoot = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "node_modules",
      "@phantomagent",
      "adapter-core",
    );
    try {
      accessSync(candidateRoot, fsConstants.R_OK);
      entryJs = path.join(candidateRoot, "dist", "index.js");
    } catch {
      throw new Error(
        `Lane B standing contract cannot resolve @phantomagent/adapter-core: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  let root = path.dirname(entryJs);
  for (;;) {
    const candidate = path.join(root, "package.json");
    try {
      accessSync(candidate, fsConstants.R_OK);
      const pkg = JSON.parse(readFileSync(candidate, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "@phantomagent/adapter-core") {
        const version = pkg.version ?? "";
        const goalJs = mustExist(
          path.join(root, "dist", "goal.js"),
          "adapter-core dist/goal.js",
        );
        return { goalJs, version, source: "server-dep" };
      }
    } catch {
      // keep walking
    }
    const parent = path.dirname(root);
    if (parent === root) break;
    root = parent;
  }
  throw new Error(
    `Lane B standing contract cannot locate @phantomagent/adapter-core package root from ${entryJs}`,
  );
}

function resolveApiMapperPath(): string {
  const override = process.env.PHANTOM_API_AGENT_GIT_IDENTITY_MODULE?.trim();
  if (override) return mustExist(override, "API agent-git-identity mapper");

  const candidates = [
    path.resolve(homedir(), "repos", "phantom", "api", "src", "execute", "agent-git-identity-run-metadata.ts"),
    path.resolve(
      homedir(),
      "repos",
      "phantom",
      "api",
      ".worktrees",
      "laneB-identity",
      "src",
      "execute",
      "agent-git-identity-run-metadata.ts",
    ),
    PINNED_API_MAPPER_FIXTURE,
  ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.R_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return mustExist(PINNED_API_MAPPER_FIXTURE, "API agent-git-identity mapper fixture");
}

type BuildRunTaskMetadata = (ctx: {
  runId: string;
  agent: { id: string; companyId: string; name: string };
  context: Record<string, unknown>;
  config: { applicationClientId: string };
}) => Record<string, unknown>;

type ApiMapper = {
  readAgentGitIdentityFromMetadata: (
    metadata: unknown,
  ) => { name: string; email: string } | null;
};

async function loadInstalledBuildRunTaskMetadata(): Promise<{
  buildRunTaskMetadata: BuildRunTaskMetadata;
  version: string;
  source: string;
}> {
  const { goalJs, version, source } = resolveAdapterCoreGoal();
  const mod = await import(pathToFileURL(goalJs).href);
  if (typeof mod.buildRunTaskMetadata !== "function") {
    throw new Error(`adapter-core at ${goalJs} has no buildRunTaskMetadata export`);
  }
  return {
    buildRunTaskMetadata: mod.buildRunTaskMetadata as BuildRunTaskMetadata,
    version,
    source,
  };
}

async function loadApiMapper(): Promise<ApiMapper> {
  const mapperPath = resolveApiMapperPath();
  const mod = await import(pathToFileURL(mapperPath).href);
  if (typeof mod.readAgentGitIdentityFromMetadata !== "function") {
    throw new Error(
      `API mapper at ${mapperPath} has no readAgentGitIdentityFromMetadata export`,
    );
  }
  return mod as ApiMapper;
}

/**
 * Mirror of run-task.service's payload write: only the validated {name,email}
 * land on Execution.payload.agentGitIdentity. Kept inline so this contract does
 * not drag Nest into the proof — the mapper + this shape ARE the hop-3 seam.
 */
function executionPayloadShape(
  identity: { name: string; email: string } | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { goal: "lane-b standing contract" };
  if (identity != null) {
    payload.agentGitIdentity = { name: identity.name, email: identity.email };
  }
  return payload;
}

describe("Lane B standing contract: Paperclip mint → adapter-core 0.2.9 → API payload", () => {
  it("carries a synthetic *@agents.proxy.local identity onto Execution.payload.agentGitIdentity", async () => {
    // Hop 1 — REAL Paperclip mint + attach (same functions heartbeat uses).
    const minted = deriveAgentGitIdentity(AGENT, { env: {} as NodeJS.ProcessEnv });
    expect(minted.name).toBe(AGENT.name);
    expect(minted.email).toMatch(
      new RegExp(`@${DEFAULT_AGENT_GIT_EMAIL_DOMAIN.replace(/\./g, "\\.")}$`),
    );
    expect(minted.email).toContain(`+${AGENT.id}@`);

    const context: Record<string, unknown> = {
      issueId: "d8b288e1-1d01-4a78-b82b-409c987a1711",
      wakeReason: "issue_assigned",
    };
    attachAgentGitIdentityRunMetadata(context, minted);
    expect(context[PAPERCLIP_PHANTOM_AGENT_GIT_IDENTITY_CONTEXT_KEY]).toEqual(minted);

    // Hop 2 — REAL adapter-core 0.2.9 (server dep or installed plugin tree).
    const { buildRunTaskMetadata, version } = await loadInstalledBuildRunTaskMetadata();
    expect(version).toBe("0.2.9");

    const metadata = buildRunTaskMetadata({
      runId: "c7886520-d2d2-4507-812e-11a91dc993d7",
      agent: { id: AGENT.id, companyId: "72a5a937-ed4f-4d7e-94df-185b8fa95da7", name: AGENT.name },
      context,
      config: { applicationClientId: "3a9d1b4b-1052-41d6-8aa9-2d398f398f90" },
    });

    expect(Object.keys(metadata)).toContain("agentGitIdentity");
    expect(metadata.agentGitIdentity).toEqual(minted);

    // Hop 3 — REAL API mapper → Execution payload shape the worker fetch reads.
    const api = await loadApiMapper();
    const normalized = api.readAgentGitIdentityFromMetadata(metadata);
    expect(normalized).toEqual(minted);

    const payload = executionPayloadShape(normalized);
    expect(payload.agentGitIdentity).toEqual(minted);
    expect(JSON.stringify(payload.agentGitIdentity)).toContain("@agents.proxy.local");
  });

  it("does not invent an identity when Paperclip attached none (adapter omits the key)", async () => {
    const { buildRunTaskMetadata } = await loadInstalledBuildRunTaskMetadata();
    const metadata = buildRunTaskMetadata({
      runId: "no-identity-run",
      agent: { id: AGENT.id, companyId: "co-1", name: AGENT.name },
      context: { issueId: "x" },
      config: { applicationClientId: "app-1" },
    });
    expect(Object.keys(metadata)).not.toContain("agentGitIdentity");

    const api = await loadApiMapper();
    expect(api.readAgentGitIdentityFromMetadata(metadata)).toBeNull();
    expect(executionPayloadShape(null).agentGitIdentity).toBeUndefined();
  });

  it("loads real @phantomagent/adapter-core 0.2.9, not a test double", () => {
    const { goalJs, version, source } = resolveAdapterCoreGoal();
    expect(version).toBe("0.2.9");
    expect(["env", "plugin-tree", "server-dep"]).toContain(source);
    expect(goalJs).toContain(`${path.sep}@phantomagent${path.sep}adapter-core${path.sep}`);
    const require = createRequire(path.join(path.dirname(goalJs), "..", "package.json"));
    const pkg = require("./package.json") as { name: string; version: string };
    expect(pkg.name).toBe("@phantomagent/adapter-core");
    expect(pkg.version).toBe("0.2.9");
  });
});
