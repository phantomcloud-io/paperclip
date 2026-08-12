/**
 * PINNED hop-3 fixture for Lane B identity standing contract.
 * Source: PhantomOrganization/api src/execute/agent-git-identity-run-metadata.ts
 * @ 33eefdc (merged via api#400); refresh when that mapper changes on api main.
 *
 * WHY VENDOR: paperclip CI does not check out phantom/api. The standing
 * contract still imports the REAL pure mapper module (no mock of the
 * seam). Prefer a live checkout via PHANTOM_API_AGENT_GIT_IDENTITY_MODULE
 * or ~/repos/phantom/api when present; this file is the CI fallback.
 */

/**
 * Middle tier of the per-agent git identity chain (founder ruling 2026-08-11).
 *
 * Paperclip derives `{name, email}` from the AGENT RECORD and attaches it to the
 * dispatch context under its own key — `paperclipPhantomAgentGitIdentity` —
 * deliberately outside the credential plumbing, because identity is execution
 * context and authentication is not. The Phantom worker reads the identity off
 * the dispatch build as `agentGitIdentity` and writes it into the workspace git
 * config as `[user]`, so every vendor runtime commits AS THE AGENT.
 *
 * Nothing mapped between those two names. This module is that map: it reads the
 * identity off run-task metadata (canonical `agentGitIdentity`, or the
 * `paperclipPhantomAgentGitIdentity` context-key alias — the same two-name shape
 * `hydration-grant-run-metadata.ts` already accepts), validates it, and the
 * run-task service lands the normalized block on `Execution.payload` so the
 * worker-fetch (`GET /v1/execute/:id`) carries it into the build.
 *
 * WHY THE RUN FAILS RATHER THAN DROPS
 * -----------------------------------
 * A run with no `[user]` in its git config makes git auto-detect an author from
 * the host or from `git log` — that is how commit `1d78e069` came to be signed
 * with the founder's address. Both ends of this chain therefore fail closed, and
 * so does this hop: a present-but-invalid identity is a
 * {@link AgentGitIdentityValidationError} (mapped to a 400 before any execution
 * row exists), never a silent drop that would let the run start anonymous.
 *
 * ABSENCE, by contrast, is not this hop's error to raise: run-task also serves
 * callers that are not Paperclip agent dispatches. Presence is mandatory at the
 * worker, which refuses to launch without it.
 *
 * NON-SECRET BY CONSTRUCTION: a display name and a commit address are not
 * credentials. `agentGitIdentity` / `name` / `email` must never be added to the
 * execution redaction key set — blanking them is how authorship goes missing.
 * Pinned in `execution-response-redaction.spec.ts`, so that whoever widens the
 * redaction key set trips over it there rather than here.
 *
 * This module is intentionally pure (no Nest deps), mirroring
 * hydration-grant-run-metadata.ts and repository-delivery-metadata.ts.
 */

/** git `user.name` + `user.email` for this run. No secrets, ever. */
export interface RunTaskAgentGitIdentity {
  name: string;
  email: string;
}

/**
 * Canonical key first, then the Paperclip adapter context-key alias — same
 * precedence rule as `readHydrationGrantFromMetadata`.
 */
export const AGENT_GIT_IDENTITY_METADATA_KEYS = [
  'agentGitIdentity',
  'paperclipPhantomAgentGitIdentity',
] as const;

/** Thrown when a present-but-malformed agentGitIdentity is supplied. */
export class AgentGitIdentityValidationError extends Error {
  readonly code = 'agent_git_identity_invalid';
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid agentGitIdentity: ${issues.join('; ')}`);
    this.name = 'AgentGitIdentityValidationError';
    this.issues = issues;
  }
}

/**
 * Characters that change how git PARSES a value rather than appearing in it, so
 * an identity containing one cannot be written verbatim into `[user] name = ...`
 * or into a commit ident. Verified against git 2.43:
 *
 *   \  a trailing backslash CONTINUES the config line, swallowing the
 *      `email = ...` line that follows and leaving user.email UNSET — git then
 *      auto-detects an address from the host, which is verbatim the bug this
 *      lane exists to kill.
 *   "  an unbalanced quote makes git reject the entire config file
 *      ("fatal: bad config line"), taking the `[credential]` section — written
 *      into the same file by the worker — down with it.
 *   #  and `;` start a comment and silently truncate the rest of the value.
 *   <> delimit a commit ident; embedded ones corrupt the author line itself.
 *
 * Control characters (including CR/LF/NUL) are refused wholesale — a newline
 * injects arbitrary git config, up to and including another `[credential]`
 * section.
 *
 * REFUSED, never escaped or stripped: quietly mangling an identity is how a run
 * ends up signing as someone it is not. This is a re-check, not the only check —
 * Paperclip refuses the same characters when deriving, and the worker refuses
 * them again when applying. Each hop validates because each hop can be reached
 * on its own (a direct run-task caller never passes through Paperclip).
 */
// Spaces are fine and expected ("Shirley Nguyen"); only reparsing characters are refused.
// eslint-disable-next-line no-control-regex
const GIT_CONFIG_HOSTILE_RE = /[\x00-\x1f\x7f\\"#;<>]/;

/** Whitespace inside an address breaks the `Name <addr>` ident split. */
const EMAIL_WHITESPACE_RE = /\s/;

/**
 * Local part, `@`, domain — at least one character either side of the last `@`.
 * Deliberately not an RFC 5322 validator: the goal is to catch a structurally
 * meaningless address (`@`, `a@`, `@x.io`) at the boundary that can still answer
 * with a 400 naming the field. Left to the last hop, the same value surfaces as
 * a dead run inside a container instead.
 */
const EMAIL_SHAPE_RE = /^[^@]+@[^@]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const HOSTILE_CHARS_ISSUE =
  'contains a character git config or a commit ident would reparse ' +
  '(control character, backslash, double quote, "#", ";", "<", or ">")';

/**
 * Validate + normalize an identity block. Throws
 * {@link AgentGitIdentityValidationError} when malformed — name/email missing or
 * blank, either field carrying a git-hostile character, or an email that is not
 * a whitespace-free address.
 */
export function parseAgentGitIdentity(input: unknown): RunTaskAgentGitIdentity {
  if (!isPlainObject(input)) {
    throw new AgentGitIdentityValidationError([
      'agentGitIdentity must be an object with { name, email }',
    ]);
  }

  const issues: string[] = [];
  const name = readString(input.name);
  const email = readString(input.email);

  if (!name) {
    issues.push('name is required (non-empty string)');
  } else if (GIT_CONFIG_HOSTILE_RE.test(name)) {
    issues.push(`name ${HOSTILE_CHARS_ISSUE}`);
  }

  if (!email) {
    issues.push('email is required (non-empty string)');
  } else {
    if (GIT_CONFIG_HOSTILE_RE.test(email)) {
      issues.push(`email ${HOSTILE_CHARS_ISSUE}`);
    }
    if (EMAIL_WHITESPACE_RE.test(email)) {
      issues.push('email must not contain whitespace');
    }
    if (!EMAIL_SHAPE_RE.test(email)) {
      issues.push(
        'email must be an address of the form local@domain (exactly one "@", non-empty on both sides)',
      );
    }
  }

  if (issues.length > 0) {
    throw new AgentGitIdentityValidationError(issues);
  }

  // Only the two known fields survive — a caller cannot smuggle an extra nested
  // value onto durable metadata or into the worker build under this key.
  return { name: name as string, email: email as string };
}

/**
 * Read + validate the identity from run-task metadata. Returns null when absent
 * (not every run is a Paperclip agent dispatch); throws when present-but-malformed.
 *
 * There is deliberately no `hasAgentGitIdentityAttachment` companion to
 * `hasHydrationGrantAttachment`: that probe exists because
 * `readHydrationGrantFromMetadata` returns null for a malformed grant, so the
 * call site needs a separate signal to tell "absent" from "attached but junk"
 * and fail closed. This parse THROWS on attached-but-junk, so the two cases are
 * already distinguishable and a soft-drop is not reachable.
 */
export function readAgentGitIdentityFromMetadata(
  metadata: Record<string, unknown> | null | undefined,
): RunTaskAgentGitIdentity | null {
  if (metadata == null) {
    return null;
  }
  let raw: unknown;
  for (const key of AGENT_GIT_IDENTITY_METADATA_KEYS) {
    if (metadata[key] != null) {
      raw = metadata[key];
      break;
    }
  }
  if (raw == null) {
    return null;
  }
  return parseAgentGitIdentity(raw);
}

/**
 * Replace any raw caller-supplied identity on durable metadata with the
 * normalized block under the canonical key, dropping the `paperclipPhantom*`
 * alias so exactly one spelling persists.
 */
export function mergeAgentGitIdentityMetadata(
  metadata: Record<string, unknown> | null | undefined,
  identity: RunTaskAgentGitIdentity | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(metadata ?? {}) };
  for (const key of AGENT_GIT_IDENTITY_METADATA_KEYS) {
    delete next[key];
  }
  if (identity) {
    next.agentGitIdentity = { name: identity.name, email: identity.email };
  }
  return next;
}

export function buildAgentGitIdentityRejectionResponse(
  error: AgentGitIdentityValidationError,
): { error: string; message: string; issues: string[] } {
  return {
    error: error.code,
    message: error.message,
    issues: error.issues,
  };
}
