import { execFileSync } from "node:child_process";
import type { ServerGitInfo, ServerGitLocalChanges, ServerInfoSnapshot } from "@paperclipai/shared";

export type { ServerGitInfo, ServerInfoSnapshot };

type GitCommand = () => string;

// Where the running commit was resolved from. "env" means the SHA was baked
// into the built artifact (production image ARG → ENV) and is authoritative for
// what code is actually running; "git" means it was read from a live checkout
// (dev); "unavailable" means neither source could produce a valid SHA.
export type ServerGitSource = "env" | "git" | "unavailable";

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_SHA_RE = /^[0-9a-f]{7,40}$/i;

// A production image has no .git (see .dockerignore) so the runtime `git`
// command cannot report the commit that built it. The deploy bakes the merged
// SHA into the image as PAPERCLIP_GIT_SHA (Dockerfile ARG → ENV); reading it
// here is what makes the *running artifact's* version queryable — the founder
// invariant that "published artifact" must never be mistaken for "deployed
// runtime". This env value takes precedence over any live checkout.
function readGitInfoFromEnv(env: NodeJS.ProcessEnv): ServerGitInfo | null {
  const fullSha = env.PAPERCLIP_GIT_SHA?.trim();
  if (!fullSha || !FULL_SHA_RE.test(fullSha)) return null;

  const shortShaRaw = env.PAPERCLIP_GIT_SHA_SHORT?.trim();
  const shortSha =
    shortShaRaw && SHORT_SHA_RE.test(shortShaRaw) ? shortShaRaw : fullSha.slice(0, 7);

  const subjectRaw = env.PAPERCLIP_GIT_SUBJECT?.trim();
  const committedAtRaw = env.PAPERCLIP_GIT_COMMITTED_AT?.trim();
  const committedAtTime = committedAtRaw ? Date.parse(committedAtRaw) : Number.NaN;

  return {
    available: true,
    fullSha,
    shortSha,
    subject: subjectRaw || "No commit subject",
    committedAt: Number.isNaN(committedAtTime) ? null : new Date(committedAtTime).toISOString(),
    // A built image is immutable: there is no working tree to be dirty.
    localChanges: {
      available: true,
      hasLocalChanges: false,
      stagedFileCount: 0,
      unstagedFileCount: 0,
      untrackedFileCount: 0,
    },
  };
}

function defaultGitCommand() {
  return execFileSync(
    "git",
    ["show", "-s", "--format=%H%n%h%n%s%n%cI", "HEAD"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    },
  );
}

function defaultGitStatusCommand() {
  return execFileSync(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=normal"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    },
  );
}

function parseGitLocalChanges(output: string): ServerGitLocalChanges {
  let stagedFileCount = 0;
  let unstagedFileCount = 0;
  let untrackedFileCount = 0;

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";

    if (indexStatus === "?" && worktreeStatus === "?") {
      untrackedFileCount += 1;
      continue;
    }
    if (indexStatus !== " " && indexStatus !== "?") stagedFileCount += 1;
    if (worktreeStatus !== " " && worktreeStatus !== "?") unstagedFileCount += 1;
  }

  return {
    available: true,
    hasLocalChanges: stagedFileCount + unstagedFileCount + untrackedFileCount > 0,
    stagedFileCount,
    unstagedFileCount,
    untrackedFileCount,
  };
}

function getGitLocalChanges(gitStatusCommand: GitCommand): ServerGitLocalChanges {
  try {
    return parseGitLocalChanges(gitStatusCommand());
  } catch {
    return { available: false, unavailableReason: "git_status_unavailable" };
  }
}

function parseGitInfo(output: string, localChanges: ServerGitLocalChanges): ServerGitInfo {
  const [fullSha = "", shortSha = "", subject = "", committedAt = ""] = output
    .trimEnd()
    .split("\n");
  const committedAtTime = Date.parse(committedAt);

  if (!FULL_SHA_RE.test(fullSha) || !SHORT_SHA_RE.test(shortSha)) {
    return { available: false, unavailableReason: "invalid_git_metadata" };
  }

  return {
    available: true,
    fullSha,
    shortSha,
    subject: subject.trim() || "No commit subject",
    committedAt: Number.isNaN(committedAtTime) ? null : new Date(committedAtTime).toISOString(),
    localChanges,
  };
}

function readGitInfoFromCommand(
  gitCommand: GitCommand = defaultGitCommand,
  gitStatusCommand: GitCommand = defaultGitStatusCommand,
): ServerGitInfo {
  try {
    const output = gitCommand();
    const localChanges = getGitLocalChanges(gitStatusCommand);
    return parseGitInfo(output, localChanges);
  } catch {
    return { available: false, unavailableReason: "git_unavailable" };
  }
}

export interface ServerGitInfoResult {
  git: ServerGitInfo;
  source: ServerGitSource;
}

// Env-baked SHA first (authoritative for the running artifact), then a live
// checkout (dev), then "unavailable".
function resolveGitInfo(opts: {
  gitCommand?: GitCommand;
  gitStatusCommand?: GitCommand;
  env?: NodeJS.ProcessEnv;
}): ServerGitInfoResult {
  const fromEnv = readGitInfoFromEnv(opts.env ?? process.env);
  if (fromEnv) return { git: fromEnv, source: "env" };

  const git = readGitInfoFromCommand(opts.gitCommand, opts.gitStatusCommand);
  return { git, source: git.available ? "git" : "unavailable" };
}

export function createServerInfoSnapshot(
  opts: {
    now?: Date;
    gitCommand?: GitCommand;
    gitStatusCommand?: GitCommand;
    env?: NodeJS.ProcessEnv;
  } = {},
): ServerInfoSnapshot {
  return {
    processStartedAt: (opts.now ?? new Date()).toISOString(),
    git: resolveGitInfo(opts).git,
  };
}

// processStartedAt is a true boot constant, but the running commit can change
// without the Node process restarting: a managed dev-server restart re-runs the
// code while keeping this module alive, so a commit captured once at boot goes
// stale. Re-read git HEAD on demand, throttled by a short TTL so frequent health
// polls don't spawn git on every request.
const GIT_INFO_CACHE_TTL_MS = 3000;
const processStartedAt = new Date().toISOString();
let gitInfoCache: { value: ServerGitInfoResult; expiresAt: number } | null = null;

function getCachedGitInfo(opts: {
  now?: number;
  gitCommand?: GitCommand;
  gitStatusCommand?: GitCommand;
  env?: NodeJS.ProcessEnv;
}): ServerGitInfoResult {
  const now = opts.now ?? Date.now();
  if (!gitInfoCache || now >= gitInfoCache.expiresAt) {
    gitInfoCache = {
      value: resolveGitInfo(opts),
      expiresAt: now + GIT_INFO_CACHE_TTL_MS,
    };
  }
  return gitInfoCache.value;
}

export function getServerInfoSnapshot(
  opts: {
    now?: number;
    gitCommand?: GitCommand;
    gitStatusCommand?: GitCommand;
    env?: NodeJS.ProcessEnv;
  } = {},
): ServerInfoSnapshot {
  return { processStartedAt, git: getCachedGitInfo(opts).git };
}

// The queryable running-version surface: git info plus where it was resolved
// from. The /version route exposes this publicly so the deploy pipeline can
// assert the live SHA equals the SHA it shipped.
export function getRunningGitInfo(
  opts: {
    now?: number;
    gitCommand?: GitCommand;
    gitStatusCommand?: GitCommand;
    env?: NodeJS.ProcessEnv;
  } = {},
): ServerGitInfoResult {
  return getCachedGitInfo(opts);
}

export function resetServerInfoCacheForTests(): void {
  gitInfoCache = null;
}
