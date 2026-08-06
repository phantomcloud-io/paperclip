import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";

const execFileDefault = promisify(execFileCallback);

/**
 * Minimal git runner shape so tests can inject a fake without spawning git.
 * Mirrors the resolved value of promisify(child_process.execFile).
 */
export type GitExecFn = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export type ManagedCheckoutFailureKind = "credentials_required" | "clone_failed" | "ref_unavailable";

/**
 * Typed failure from managed-checkout materialization. The caller maps `kind`
 * onto the appropriate fail-closed run outcome:
 *   credentials_required -> ConfigurationIncompleteFailure (blocked, needs human)
 *   clone_failed / ref_unavailable -> WorkspaceValidationFailure (blocked)
 * `message` and `details` are already credential-redacted.
 */
export class ManagedCheckoutError extends Error {
  readonly kind: ManagedCheckoutFailureKind;
  readonly details: Record<string, unknown>;

  constructor(kind: ManagedCheckoutFailureKind, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ManagedCheckoutError";
    this.kind = kind;
    this.details = details;
  }
}

/** True only for HTTPS github.com URLs — the case we can authenticate with an installation token. */
export function isGitHubHttpsUrl(repoUrl: string): boolean {
  try {
    const url = new URL(repoUrl);
    return url.protocol === "https:" && url.hostname.toLowerCase() === "github.com";
  } catch {
    return false;
  }
}

/** Replace any occurrence of a secret with a fixed marker. Guards logs/errors/receipts. */
export function redactCloneSecrets(
  message: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

// git surfaces a missing/insufficient credential in several shapes depending on
// whether a token was supplied. GitHub also returns 404 ("not found") for private
// repos an identity cannot see, so that is treated as a permission problem too.
// NOTE: deliberately NOT matching the bare "fatal: unable to access" — that prefix
// also fronts transient DNS/TLS/5xx failures. The co-occurring "error: 40x" below
// catches its genuine-auth variant, so network blips stay classified clone_failed.
const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /could not read Username/i,
  /could not read Password/i,
  /Authentication failed/i,
  /terminal prompts disabled/i,
  /Invalid username or password/i,
  /Permission denied/i,
  /remote: Repository not found/i,
  /repository .* not found/i,
  /(?:HTTP|error:)\s*40[13]\b/i,
  /SAML SSO/i,
  /SSO.*(?:authoriz|enforc)/i,
];

export function isAuthFailureMessage(message: string): boolean {
  return AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Build a clone env that authenticates GitHub HTTPS without persisting the token.
 *
 * The Authorization header is injected via git's env-based config
 * (GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n) scoped to https://github.com/, so:
 *  - the token never appears in argv (process listing / execFile error text);
 *  - it is never written to the cloned repo's .git/config (the origin remote
 *    keeps the clean URL);
 *  - it is only sent to github.com, not to any redirect target.
 * GIT_TERMINAL_PROMPT=0 makes an unauthenticated private clone fail fast instead
 * of blocking on an interactive username prompt.
 */
export function buildGitHubCloneConfigEnv(
  baseEnv: NodeJS.ProcessEnv,
  repoUrl: string,
  token: string | null,
): { env: NodeJS.ProcessEnv; secrets: string[] } {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
  const secrets: string[] = [];

  if (token && isGitHubHttpsUrl(repoUrl)) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    const existingCount = Number.parseInt(String(env.GIT_CONFIG_COUNT ?? ""), 10);
    const start = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
    env[`GIT_CONFIG_KEY_${start}`] = "http.https://github.com/.extraheader";
    env[`GIT_CONFIG_VALUE_${start}`] = `Authorization: Basic ${basic}`;
    env.GIT_CONFIG_COUNT = String(start + 1);
    secrets.push(token, basic);
  }

  return { env, secrets };
}

export interface PrepareManagedGitCheckoutInput {
  repoUrl: string;
  /** Configured branch/tag/commit to land on. When set it is honored exactly. */
  repoRef?: string | null;
  /** Absolute path the repo is cloned into. */
  cwd: string;
  /** Pre-resolved GitHub token (installation token or legacy PAT), or null. */
  token: string | null;
  baseEnv?: NodeJS.ProcessEnv;
  execFileImpl?: GitExecFn;
  timeoutMs?: number;
}

const DEFAULT_CHECKOUT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Clone `repoUrl` into `cwd` (authenticated for github.com when a token is given)
 * and, when `repoRef` is set, check out exactly that ref. Throws a
 * ManagedCheckoutError on any failure so the caller can fail closed — it never
 * returns having silently landed on the default branch.
 */
export async function prepareManagedGitCheckout(input: PrepareManagedGitCheckoutInput): Promise<void> {
  const exec = input.execFileImpl ?? execFileDefault;
  const timeout = input.timeoutMs ?? DEFAULT_CHECKOUT_TIMEOUT_MS;
  const { env, secrets } = buildGitHubCloneConfigEnv(input.baseEnv ?? process.env, input.repoUrl, input.token);
  const redact = (message: string) => redactCloneSecrets(message, [input.token, ...secrets]);

  try {
    await exec("git", ["clone", input.repoUrl, input.cwd], { env, timeout });
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    if (isAuthFailureMessage(message)) {
      throw new ManagedCheckoutError(
        "credentials_required",
        input.token
          ? `The connected GitHub credentials do not grant access to "${input.repoUrl}". Grant the GitHub App installation access to this repository (or update the configured token), then rerun.`
          : `Cloning "${input.repoUrl}" requires GitHub credentials but none are connected for this company. Connect the GitHub App (or add a GITHUB_TOKEN secret) so the repository can be materialized, then rerun.`,
        { repoUrl: input.repoUrl, hadToken: Boolean(input.token), gitError: message },
      );
    }
    throw new ManagedCheckoutError("clone_failed", `Failed to clone "${input.repoUrl}": ${message}`, {
      repoUrl: input.repoUrl,
      hadToken: Boolean(input.token),
      gitError: message,
    });
  }

  const ref = input.repoRef?.trim();
  if (!ref) return;

  // 1) Direct: tags, the default branch, and commit SHAs already present after clone.
  try {
    await exec("git", ["-C", input.cwd, "checkout", "--detach", ref], { env, timeout });
    return;
  } catch {
    // fall through
  }

  // 2) Remote-tracking branch: a non-default branch is fetched by clone as
  //    refs/remotes/origin/<ref> but has no local branch, so the direct checkout
  //    above misses it. Landing on origin/<ref> keeps FULL history — a --depth 1
  //    fetch here would leave a shallow, single-commit checkout that breaks
  //    downstream agent git ops (merge-base, log, rebase, diff-against-base).
  try {
    await exec("git", ["-C", input.cwd, "checkout", "--detach", `origin/${ref}`], { env, timeout });
    return;
  } catch {
    // fall through
  }

  // 3) Bare SHA not reachable from any fetched branch tip: fetch it explicitly,
  //    then land on it. Requires the server to allow SHA fetches; if not, this
  //    fails and we surface ref_unavailable rather than silently using HEAD.
  try {
    await exec("git", ["-C", input.cwd, "fetch", "origin", ref], { env, timeout });
    await exec("git", ["-C", input.cwd, "checkout", "--detach", "FETCH_HEAD"], { env, timeout });
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error));
    throw new ManagedCheckoutError(
      "ref_unavailable",
      `Cloned "${input.repoUrl}" but the configured ref "${ref}" could not be checked out. Verify the branch, tag, or commit exists and the connected credentials can read it.`,
      { repoUrl: input.repoUrl, repoRef: ref, gitError: message },
    );
  }
}
