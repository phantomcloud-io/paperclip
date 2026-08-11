import { beforeEach, describe, expect, it } from "vitest";
import {
  createServerInfoSnapshot,
  getRunningGitInfo,
  getServerInfoSnapshot,
  resetServerInfoCacheForTests,
} from "../server-info.js";

function gitCommandFor(shortSha: string, subject: string): () => string {
  return () =>
    [shortSha.padEnd(40, "0"), shortSha, subject, "2026-06-25T17:00:00-07:00"].join("\n");
}

describe("server info snapshot", () => {
  it("captures process start time and git metadata", () => {
    const snapshot = createServerInfoSnapshot({
      now: new Date("2026-06-26T00:00:00.000Z"),
      gitCommand: () =>
        [
          "0123456789abcdef0123456789abcdef01234567",
          "0123456",
          "Add server info debug view",
          "2026-06-25T17:00:00-07:00",
        ].join("\n"),
      gitStatusCommand: () => "",
    });

    expect(snapshot).toEqual({
      processStartedAt: "2026-06-26T00:00:00.000Z",
      git: {
        available: true,
        fullSha: "0123456789abcdef0123456789abcdef01234567",
        shortSha: "0123456",
        subject: "Add server info debug view",
        committedAt: "2026-06-26T00:00:00.000Z",
        localChanges: {
          available: true,
          hasLocalChanges: false,
          stagedFileCount: 0,
          unstagedFileCount: 0,
          untrackedFileCount: 0,
        },
      },
    });
  });

  it("summarizes local checkout changes without exposing file paths", () => {
    const snapshot = createServerInfoSnapshot({
      now: new Date("2026-06-26T00:00:00.000Z"),
      gitCommand: () =>
        [
          "0123456789abcdef0123456789abcdef01234567",
          "0123456",
          "Add server info debug view",
          "2026-06-25T17:00:00-07:00",
        ].join("\n"),
      gitStatusCommand: () =>
        [
          "M  packages/shared/src/types/server-info.ts",
          " M ui/src/components/SidebarServerInfo.tsx",
          "MM server/src/server-info.ts",
          "?? server/src/__tests__/server-info.test.ts",
        ].join("\n"),
    });

    expect(snapshot.git).toMatchObject({
      available: true,
      localChanges: {
        available: true,
        hasLocalChanges: true,
        stagedFileCount: 2,
        unstagedFileCount: 2,
        untrackedFileCount: 1,
      },
    });
  });

  it("keeps commit metadata available when git status is unavailable", () => {
    const snapshot = createServerInfoSnapshot({
      now: new Date("2026-06-26T00:00:00.000Z"),
      gitCommand: () =>
        [
          "0123456789abcdef0123456789abcdef01234567",
          "0123456",
          "Add server info debug view",
          "2026-06-25T17:00:00-07:00",
        ].join("\n"),
      gitStatusCommand: () => {
        throw new Error("status unavailable");
      },
    });

    expect(snapshot.git).toMatchObject({
      available: true,
      localChanges: {
        available: false,
        unavailableReason: "git_status_unavailable",
      },
    });
  });

  it("uses sanitized fallback metadata when git is unavailable", () => {
    const snapshot = createServerInfoSnapshot({
      now: new Date("2026-06-26T00:00:00.000Z"),
      gitCommand: () => {
        throw new Error("fatal: not a git repository");
      },
    });

    expect(snapshot).toEqual({
      processStartedAt: "2026-06-26T00:00:00.000Z",
      git: {
        available: false,
        unavailableReason: "git_unavailable",
      },
    });
  });
});

describe("getServerInfoSnapshot", () => {
  beforeEach(() => {
    resetServerInfoCacheForTests();
  });

  it("re-reads the running commit after the cache TTL expires", () => {
    const first = getServerInfoSnapshot({
      now: 0,
      gitCommand: gitCommandFor("aaaaaaa", "First boot"),
    });
    expect(first.git).toMatchObject({ shortSha: "aaaaaaa", subject: "First boot" });

    // Within the TTL window the cached commit is reused.
    const cached = getServerInfoSnapshot({
      now: 1000,
      gitCommand: gitCommandFor("bbbbbbb", "After restart"),
    });
    expect(cached.git).toMatchObject({ shortSha: "aaaaaaa", subject: "First boot" });

    // Past the TTL the new HEAD is picked up without a process restart.
    const refreshed = getServerInfoSnapshot({
      now: 3000,
      gitCommand: gitCommandFor("bbbbbbb", "After restart"),
    });
    expect(refreshed.git).toMatchObject({ shortSha: "bbbbbbb", subject: "After restart" });
  });

  it("keeps processStartedAt stable across refreshes", () => {
    const first = getServerInfoSnapshot({ now: 0, gitCommand: gitCommandFor("aaaaaaa", "a") });
    const second = getServerInfoSnapshot({ now: 5000, gitCommand: gitCommandFor("bbbbbbb", "b") });
    expect(second.processStartedAt).toBe(first.processStartedAt);
  });
});

describe("baked-in git SHA (production image)", () => {
  beforeEach(() => {
    resetServerInfoCacheForTests();
  });

  const bakedEnv = {
    PAPERCLIP_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
    PAPERCLIP_GIT_SHA_SHORT: "0123456",
    PAPERCLIP_GIT_SUBJECT: "Ship the deploy gate",
    PAPERCLIP_GIT_COMMITTED_AT: "2026-08-10T12:00:00.000Z",
  } as unknown as NodeJS.ProcessEnv;

  it("reports the env-baked SHA over any live checkout and marks the source", () => {
    // Even if a live `git` command is available, the baked SHA wins because it
    // is authoritative for the running artifact.
    const result = getRunningGitInfo({
      env: bakedEnv,
      gitCommand: gitCommandFor("fffffff", "A different local commit"),
    });

    expect(result.source).toBe("env");
    expect(result.git).toEqual({
      available: true,
      fullSha: "0123456789abcdef0123456789abcdef01234567",
      shortSha: "0123456",
      subject: "Ship the deploy gate",
      committedAt: "2026-08-10T12:00:00.000Z",
      localChanges: {
        available: true,
        hasLocalChanges: false,
        stagedFileCount: 0,
        unstagedFileCount: 0,
        untrackedFileCount: 0,
      },
    });
  });

  it("derives a short SHA when only the full SHA is baked", () => {
    const result = getRunningGitInfo({
      env: {
        PAPERCLIP_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
      } as unknown as NodeJS.ProcessEnv,
      gitCommand: () => {
        throw new Error("no git in image");
      },
    });

    expect(result.source).toBe("env");
    if (!result.git.available) throw new Error("expected git info available");
    expect(result.git.shortSha).toBe("0123456");
    expect(result.git.subject).toBe("No commit subject");
    expect(result.git.committedAt).toBeNull();
  });

  it("ignores a malformed baked SHA and falls back to the live checkout", () => {
    const result = getRunningGitInfo({
      env: { PAPERCLIP_GIT_SHA: "not-a-sha" } as unknown as NodeJS.ProcessEnv,
      gitCommand: gitCommandFor("abcdef0", "Local dev commit"),
      gitStatusCommand: () => "",
    });

    expect(result.source).toBe("git");
    expect(result.git).toMatchObject({ available: true, shortSha: "abcdef0" });
  });

  it("reports source 'unavailable' when neither env nor git yields a SHA", () => {
    const result = getRunningGitInfo({
      env: {} as unknown as NodeJS.ProcessEnv,
      gitCommand: () => {
        throw new Error("fatal: not a git repository");
      },
    });

    expect(result.source).toBe("unavailable");
    expect(result.git).toEqual({ available: false, unavailableReason: "git_unavailable" });
  });
});
