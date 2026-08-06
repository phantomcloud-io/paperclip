import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  ManagedCheckoutError,
  buildGitHubCloneConfigEnv,
  isAuthFailureMessage,
  isGitHubHttpsUrl,
  prepareManagedGitCheckout,
  redactCloneSecrets,
  type GitExecFn,
} from "../services/github-managed-checkout.js";

const execFile = promisify(execFileCallback);

const PRIVATE_REPO = "https://github.com/PhantomOrganization/webapp";
const PUBLIC_NON_GITHUB = "https://gitlab.com/acme/widget.git";
const TOKEN = "ghs_installationtoken1234567890";

/**
 * A fake git that records invocations and can be scripted to fail specific steps.
 * `failCheckoutTargets` lists checkout targets (the last arg of `checkout --detach <target>`)
 * that should fail, so tests can distinguish the direct-ref, origin/<ref>, and FETCH_HEAD steps.
 */
function fakeGit(script: {
  failClone?: string;
  failCheckoutTargets?: string[];
  failFetch?: boolean;
} = {}): { exec: GitExecFn; calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] } {
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const failTargets = new Set(script.failCheckoutTargets ?? []);
  const exec: GitExecFn = async (_file, args, options) => {
    calls.push({ args, env: options.env ?? {} });
    if (args[0] === "clone" && script.failClone) {
      throw new Error(`Command failed: git clone ...\n${script.failClone}`);
    }
    if (args.includes("checkout") && args.includes("--detach")) {
      const target = args[args.length - 1];
      if (failTargets.has(target)) {
        throw new Error(`error: pathspec '${target}' did not match any file(s) known to git`);
      }
    }
    if (args.includes("fetch") && script.failFetch) {
      throw new Error("fatal: couldn't find remote ref");
    }
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

describe("isGitHubHttpsUrl", () => {
  it("matches only https github.com", () => {
    expect(isGitHubHttpsUrl(PRIVATE_REPO)).toBe(true);
    expect(isGitHubHttpsUrl("https://github.com/a/b.git")).toBe(true);
    expect(isGitHubHttpsUrl(PUBLIC_NON_GITHUB)).toBe(false);
    expect(isGitHubHttpsUrl("git@github.com:a/b.git")).toBe(false);
    expect(isGitHubHttpsUrl("https://ghe.internal/a/b")).toBe(false);
    expect(isGitHubHttpsUrl("not a url")).toBe(false);
  });
});

describe("buildGitHubCloneConfigEnv", () => {
  it("injects a scoped Authorization header via env-config for github https + token", () => {
    const { env, secrets } = buildGitHubCloneConfigEnv({}, PRIVATE_REPO, TOKEN);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${basic}`);
    // The raw token must never appear verbatim in the env value.
    expect(env.GIT_CONFIG_VALUE_0).not.toContain(TOKEN);
    expect(secrets).toContain(TOKEN);
    expect(secrets).toContain(basic);
  });

  it("does not inject a header for non-github URLs even with a token", () => {
    const { env, secrets } = buildGitHubCloneConfigEnv({}, PUBLIC_NON_GITHUB, TOKEN);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(secrets).toHaveLength(0);
  });

  it("does not inject a header for github without a token", () => {
    const { env } = buildGitHubCloneConfigEnv({}, PRIVATE_REPO, null);
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("appends after pre-existing GIT_CONFIG_* injections", () => {
    const { env } = buildGitHubCloneConfigEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "foo.bar", GIT_CONFIG_VALUE_0: "baz" }, PRIVATE_REPO, TOKEN);
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_1).toBe("http.https://github.com/.extraheader");
    expect(env.GIT_CONFIG_KEY_0).toBe("foo.bar");
  });
});

describe("redactCloneSecrets", () => {
  it("replaces secrets >= 4 chars with a marker and leaves short/empty ones", () => {
    expect(redactCloneSecrets(`failed with ${TOKEN} inside`, [TOKEN])).toBe("failed with *** inside");
    expect(redactCloneSecrets("tok abcd here", ["abcd"])).toBe("tok *** here");
    // Guard: secrets shorter than 4 chars are NOT redacted (avoids mangling text).
    expect(redactCloneSecrets("keep abc please", ["abc"])).toBe("keep abc please");
    expect(redactCloneSecrets("clean", [null, undefined, ""])).toBe("clean");
  });
});

describe("isAuthFailureMessage", () => {
  it("classifies genuine credential/permission failures as auth", () => {
    expect(isAuthFailureMessage("fatal: could not read Username for 'https://github.com'")).toBe(true);
    expect(isAuthFailureMessage("remote: Repository not found")).toBe(true);
    expect(isAuthFailureMessage("fatal: Authentication failed for 'https://github.com/a/b'")).toBe(true);
    expect(isAuthFailureMessage("The requested URL returned error: 403")).toBe(true);
    expect(isAuthFailureMessage("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 401")).toBe(true);
    expect(isAuthFailureMessage("The `PhantomOrganization' organization has enabled or enforced SAML SSO. Before you can access this repository, you must re-authorize the OAuth Application.")).toBe(true);
  });

  it("does NOT classify transient network/TLS/5xx failures as auth", () => {
    // These share the "unable to access" prefix but are not credential problems —
    // misclassifying them would tell the operator to fix credentials for a network blip.
    expect(isAuthFailureMessage("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com")).toBe(false);
    expect(isAuthFailureMessage("fatal: unable to access 'https://github.com/a/b/': Failed to connect to github.com port 443: Connection refused")).toBe(false);
    expect(isAuthFailureMessage("fatal: unable to access 'https://github.com/a/b/': gnutls_handshake() failed")).toBe(false);
    expect(isAuthFailureMessage("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 500")).toBe(false);
    expect(isAuthFailureMessage("fatal: unable to connect: network is unreachable")).toBe(false);
  });
});

describe("prepareManagedGitCheckout", () => {
  it("clones a private github repo with the installation token and never leaks it to argv", async () => {
    const { exec, calls } = fakeGit();
    await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec });

    const clone = calls.find((c) => c.args[0] === "clone");
    expect(clone).toBeTruthy();
    // Auth travels in env-config, not argv — so it survives `ps` and execFile error text.
    expect(JSON.stringify(clone!.args)).not.toContain(TOKEN);
    expect(clone!.env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(clone!.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("clones a public/non-github repo without any token config", async () => {
    const { exec, calls } = fakeGit();
    await prepareManagedGitCheckout({ repoUrl: PUBLIC_NON_GITHUB, cwd: "/tmp/wt", token: null, execFileImpl: exec });
    const clone = calls.find((c) => c.args[0] === "clone")!;
    expect(clone.env.GIT_CONFIG_COUNT).toBeUndefined();
  });

  it("fails closed with credentials_required when a private clone has no token", async () => {
    const { exec } = fakeGit({ failClone: "fatal: could not read Username for 'https://github.com': No such device or address" });
    const err = await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, cwd: "/tmp/wt", token: null, execFileImpl: exec })
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ManagedCheckoutError);
    expect((err as ManagedCheckoutError).kind).toBe("credentials_required");
    expect((err as ManagedCheckoutError).message).toMatch(/Connect the GitHub App/i);
  });

  it("fails closed with credentials_required (insufficient access) when a token cannot see the repo", async () => {
    const { exec } = fakeGit({ failClone: "remote: Repository not found" });
    const err = await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec })
      .then(() => null)
      .catch((e) => e);
    expect((err as ManagedCheckoutError).kind).toBe("credentials_required");
    expect((err as ManagedCheckoutError).message).toMatch(/do not grant access/i);
  });

  it("classifies non-auth clone failures as clone_failed and redacts the token", async () => {
    const { exec } = fakeGit({ failClone: `network down; header was ${TOKEN}` });
    const err = await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec })
      .then(() => null)
      .catch((e) => e);
    expect((err as ManagedCheckoutError).kind).toBe("clone_failed");
    expect((err as ManagedCheckoutError).message).not.toContain(TOKEN);
    expect(JSON.stringify((err as ManagedCheckoutError).details)).not.toContain(TOKEN);
  });

  it("honors a configured ref by checking it out detached", async () => {
    const { exec, calls } = fakeGit();
    await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, repoRef: "release/1.2", cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec });
    const checkout = calls.find((c) => c.args.includes("checkout"));
    expect(checkout!.args).toEqual(["-C", "/tmp/wt", "checkout", "--detach", "release/1.2"]);
    // No fetch needed when the direct checkout succeeds.
    expect(calls.some((c) => c.args.includes("fetch"))).toBe(false);
  });

  it("checks out a remote-only branch via origin/<ref> (full history), not a shallow fetch", async () => {
    // Direct `checkout --detach <branch>` misses a remote-only branch; the fix
    // must try origin/<branch> BEFORE any shallow fetch so history is preserved.
    const { exec, calls } = fakeGit({ failCheckoutTargets: ["feature/x"] });
    await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, repoRef: "feature/x", cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec });
    const checkoutTargets = calls.filter((c) => c.args.includes("checkout")).map((c) => c.args[c.args.length - 1]);
    expect(checkoutTargets).toEqual(["feature/x", "origin/feature/x"]);
    expect(calls.some((c) => c.args.includes("fetch"))).toBe(false); // did NOT degrade to a fetch
  });

  it("falls back to fetch+FETCH_HEAD only for a bare SHA not on any branch", async () => {
    const { exec, calls } = fakeGit({ failCheckoutTargets: ["deadbeef", "origin/deadbeef"] });
    await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, repoRef: "deadbeef", cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec });
    expect(calls.some((c) => c.args.includes("fetch"))).toBe(true);
    expect(calls.some((c) => c.args.includes("FETCH_HEAD"))).toBe(true);
    // Not a shallow fetch — no --depth flag, so downstream git history is intact.
    const fetch = calls.find((c) => c.args.includes("fetch"))!;
    expect(fetch.args).not.toContain("--depth");
  });

  it("fails closed with ref_unavailable when the ref cannot be reached at all", async () => {
    const { exec } = fakeGit({ failCheckoutTargets: ["deadbeef", "origin/deadbeef"], failFetch: true });
    const err = await prepareManagedGitCheckout({ repoUrl: PRIVATE_REPO, repoRef: "deadbeef", cwd: "/tmp/wt", token: TOKEN, execFileImpl: exec })
      .then(() => null)
      .catch((e) => e);
    expect((err as ManagedCheckoutError).kind).toBe("ref_unavailable");
  });
});

// Real-git integration: proves repoRef is honored on a real checkout and the
// token/header is never persisted into the cloned .git/config.
describe("prepareManagedGitCheckout (real git)", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
  });

  async function makeBareRepo() {
    const root = await mkdtemp(path.join(tmpdir(), "mc-git-"));
    roots.push(root);
    const work = path.join(root, "work");
    const bare = path.join(root, "origin.git");
    await mkdir(work, { recursive: true });
    const git = (args: string[], cwd: string) =>
      execFile("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    await git(["init", "-b", "main"], work);
    await git(["config", "user.email", "t@example.com"], work);
    await git(["config", "user.name", "Test"], work);
    await writeFile(path.join(work, "a.txt"), "one");
    await git(["add", "."], work);
    await git(["commit", "-m", "first"], work);
    const firstSha = (await git(["rev-parse", "HEAD"], work)).stdout.trim();
    await writeFile(path.join(work, "a.txt"), "two");
    await git(["commit", "-am", "second"], work);
    // A non-default branch with its own extra commit, to prove full history.
    await git(["checkout", "-b", "feature/x"], work);
    await writeFile(path.join(work, "a.txt"), "three");
    await git(["commit", "-am", "third on feature"], work);
    const featureSha = (await git(["rev-parse", "HEAD"], work)).stdout.trim();
    await git(["checkout", "main"], work);
    await git(["clone", "--bare", work, bare]);
    return { root, bareUrl: `file://${bare}`, firstSha, featureSha };
  }

  it("checks out the configured commit ref, not default HEAD, and never persists an injected token/header", async () => {
    const { root, bareUrl, firstSha } = await makeBareRepo();
    const cwd = path.join(root, "checkout");
    // Force the github Authorization header into the clone env (as it would be for a
    // real github.com clone) even though we clone a file:// mirror, then prove the
    // env-config header is not written into .git/config.
    const injected = buildGitHubCloneConfigEnv({ ...process.env }, PRIVATE_REPO, TOKEN);
    await prepareManagedGitCheckout({ repoUrl: bareUrl, repoRef: firstSha, cwd, token: TOKEN, baseEnv: injected.env });

    const headSha = (await execFile("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    expect(headSha).toBe(firstSha); // honored the ref (older commit), not the default branch tip

    const config = await readFile(path.join(cwd, ".git", "config"), "utf8");
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(config).not.toContain(TOKEN);
    expect(config).not.toContain(basic);
    expect(config.toLowerCase()).not.toContain("authorization");
    expect(config).not.toContain("extraheader");
  });

  it("checks out a remote-only branch with FULL history (not a shallow single commit)", async () => {
    const { root, bareUrl, featureSha } = await makeBareRepo();
    const cwd = path.join(root, "checkout-branch");
    await prepareManagedGitCheckout({ repoUrl: bareUrl, repoRef: "feature/x", cwd, token: TOKEN });

    const headSha = (await execFile("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    expect(headSha).toBe(featureSha); // landed on the branch tip

    const shallow = (await execFile("git", ["rev-parse", "--is-shallow-repository"], { cwd })).stdout.trim();
    expect(shallow).toBe("false"); // MAJOR-fix regression guard: not a --depth 1 checkout

    const historyCount = (await execFile("git", ["rev-list", "--count", "HEAD"], { cwd })).stdout.trim();
    expect(Number(historyCount)).toBeGreaterThanOrEqual(3); // full history reachable
  });
});
