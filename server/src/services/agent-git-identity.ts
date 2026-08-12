/**
 * Agent git identity (identity lane, founder ruling 2026-08-11).
 *
 * WHY THIS EXISTS
 * ---------------
 * Nothing provisioned `user.name` / `user.email` for an agent's workspace, so a
 * model that needed a commit author hit git's "unable to auto-detect email",
 * read `git log`, and adopted the most recent human it found. Commit `1d78e069`
 * on `fix/org-refresh-after-agent-creation` therefore reads
 * `Shirley Nguyen <dev@phantomagent.io>` — the founder's git address — and
 * GitHub attributes it to the founder's account.
 *
 * THE RULING
 * ----------
 * Identity is EXECUTION CONTEXT, not authentication, and the two must stay
 * separate. Paperclip owns agent identity — it owns the company and its agents —
 * and supplies it on the dispatch context; the Phantom worker only applies it to
 * the workspace git config. Hence:
 *
 *   - this module derives identity from the AGENT RECORD, never from a
 *     credential, a token scope, or repository history;
 *   - the result rides its own run-task metadata key
 *     (`paperclipPhantomAgentGitIdentity`), NOT `worker-git-credentials.ts`'s
 *     `WorkerGitPushEnv`. That envelope fails closed on ~6 credential
 *     preconditions and is gated to two local adapter families; an agent must
 *     keep its authorship on runs that mint no push token at all.
 *   - `user.name` / `user.email` are non-secret. They must never enter
 *     `secretEnvKeys` (which drives env redaction) or `scrubValues` (which
 *     rewrites run-log text) — doing so would blank the identity in logs and
 *     corrupt every log line mentioning the address.
 *
 * THE EMAIL DOMAIN IS AN INTERNAL IMPLEMENTATION DETAIL
 * -----------------------------------------------------
 * Founder ruling (2026-08-11): nobody should configure, manage, or need to know
 * about an agent email domain. Paperclip provisions each agent a synthetic git
 * identity deterministically, and `agents.proxy.local` is the built-in default.
 *
 * The address is never used for mail, mailboxes, or authentication — nothing is
 * ever sent to it and nothing resolves it, so no DNS or domain management hangs
 * off this choice. It exists so a commit has a stable, per-agent author that is
 * unmistakably NOT a human's. That is the whole invariant:
 *
 *     an agent commits as its own synthetic identity, and never inherits or
 *     impersonates the human user's git identity.
 *
 * A real domain would be worse here, not better: `phantomagent.io` has
 * deliverable human mailboxes (`dev@phantomagent.io` IS the founder — the
 * original bug), and borrowing any live domain risks a real person's address
 * appearing as the author of machine-written code.
 *
 * The env var below stays as an internal escape hatch (tests, odd deployments).
 * It is deliberately undocumented for users and is NEVER required.
 */
import { deriveAgentUrlKey } from "@paperclipai/shared";

/**
 * Built-in domain for agent commit addresses. Non-deliverable and never
 * resolved; see the header for why a synthetic domain is the correct choice
 * rather than a fallback we settled for.
 */
export const DEFAULT_AGENT_GIT_EMAIL_DOMAIN = "agents.proxy.local";

/**
 * Internal override for the built-in domain. NOT user-facing configuration and
 * never required — when unset (the normal case) the default above is used, so
 * identity can never be "unconfigured" and a deployment can never ship an agent
 * that falls back to the host's git identity.
 */
export const AGENT_GIT_EMAIL_DOMAIN_ENV = "PAPERCLIP_AGENT_GIT_EMAIL_DOMAIN";

export type AgentGitIdentity = {
  /** git `user.name` — the agent's display name, verbatim. */
  name: string;
  /** git `user.email` — stable, unique, and non-deliverable per agent. */
  email: string;
};

/** The agent-record fields identity is derived from. Nothing else is read. */
export type AgentGitIdentitySource = {
  id: string;
  name: string;
};

export type AgentGitIdentityUnavailableReason =
  | "agent_record_incomplete"
  | "agent_name_unusable";

export class AgentGitIdentityUnavailableError extends Error {
  readonly reason: AgentGitIdentityUnavailableReason;

  constructor(reason: AgentGitIdentityUnavailableReason, message: string) {
    super(message);
    this.name = "AgentGitIdentityUnavailableError";
    this.reason = reason;
  }
}

/**
 * Characters that change how git PARSES a value rather than appearing in it, so a display
 * name containing one cannot be written verbatim into `[user] name = ...` or into a commit
 * ident. Verified against git 2.43:
 *
 *   \  a trailing backslash continues the config line, swallowing the `email = ...` line
 *      that follows and leaving user.email UNSET — git then auto-detects an address from
 *      the host, which is verbatim the bug this lane closes.
 *   "  an unbalanced quote makes git reject the whole file ("fatal: bad config line"),
 *      taking the credential-helper section down with it.
 *   #  and ; start a comment and silently truncate the rest of the value.
 *   <> delimit a commit ident; embedded ones corrupt the author line itself.
 *
 * Rejected here rather than escaped or stripped, and rejected HERE rather than at the
 * worker: a run that dies at dispatch names the agent and the fix; one that dies inside a
 * container is an opaque infrastructure error. The worker enforces the same rule again as
 * a backstop.
 */
// Spaces are fine and expected ("Shirley Nguyen"); only reparsing characters are refused.
// eslint-disable-next-line no-control-regex
const GIT_CONFIG_HOSTILE_RE = /[\u0000-\u001f\u007f\\"#;<>]/;

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Resolve the commit-address domain. Always returns a usable domain: the
 * internal override when it is set AND well-formed, otherwise the built-in
 * default. A malformed override falls back rather than failing the run — the
 * override is not user-facing configuration, so a typo in it must not be able
 * to stop agents from committing as themselves.
 */
export function readAgentGitEmailDomain(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env[AGENT_GIT_EMAIL_DOMAIN_ENV];
  if (typeof raw !== "string") return DEFAULT_AGENT_GIT_EMAIL_DOMAIN;
  const domain = raw.trim().toLowerCase().replace(/^@/, "");
  if (!domain || !DOMAIN_RE.test(domain)) return DEFAULT_AGENT_GIT_EMAIL_DOMAIN;
  return domain;
}

/**
 * Derive this agent's git identity. Deterministic: the same agent row always
 * yields the same address, so authorship is stable across runs, workers, and
 * adapters.
 *
 * Local part is `<url-key>+<agent-id>`:
 *   - `<url-key>` (`deriveAgentUrlKey(name)`) is the agent's CURRENT display
 *     name, whatever that is. Nothing here assumes a human-style name: an agent
 *     called "Software Engineer" signs as
 *     `Software Engineer <software-engineer+<agent-id>@agents.proxy.local>`,
 *     which is the direction the org is moving (functional roles, not invented
 *     people). It exists purely to make `git log` legible.
 *   - `+<agent-id>` makes it UNIQUE and is the part that actually identifies the
 *     agent. `urlKey` is explicitly non-unique — `agents.resolveByReference` has
 *     an `ambiguous: true` branch for duplicate names — so a name-only address
 *     would let two agents in one company sign as each other. The uuid is the
 *     only guaranteed-unique handle on the row.
 *
 * RENAMES: renaming an agent DOES change the url-key half of the address (it is
 * derived from the display name), and deliberately so — human-facing attribution
 * should track what the agent is currently called, while identity continues to
 * rest on the immutable `+<agent-id>`. So reorganizing agents by functional role
 * through Proxy changes how authorship READS without changing WHO authored it:
 * every commit an agent ever made stays resolvable to that agent by its uuid.
 */
export function deriveAgentGitIdentity(
  agent: AgentGitIdentitySource,
  options: { env?: NodeJS.ProcessEnv } = {},
): AgentGitIdentity {
  const agentId = typeof agent?.id === "string" ? agent.id.trim() : "";
  const displayName = typeof agent?.name === "string" ? agent.name.trim() : "";
  if (!agentId || !displayName) {
    throw new AgentGitIdentityUnavailableError(
      "agent_record_incomplete",
      "Cannot derive a git identity: the agent record is missing an id or a name. " +
        "A run must not proceed without an author, or the runtime will infer one from git history.",
    );
  }

  if (GIT_CONFIG_HOSTILE_RE.test(displayName)) {
    throw new AgentGitIdentityUnavailableError(
      "agent_name_unusable",
      `Cannot derive a git identity: the agent name ${JSON.stringify(displayName)} contains a ` +
        "character git would reparse in a config value or a commit author line " +
        '(a backslash, double quote, "#", ";", "<", ">", or a control character). ' +
        "Rename the agent so its commits can be signed as itself.",
    );
  }

  // Always resolves — the built-in default means identity can never be
  // "unconfigured", so there is no deployment state in which an agent falls
  // back to the host's git identity.
  const domain = readAgentGitEmailDomain(options.env ?? process.env);

  const localPart = `${deriveAgentUrlKey(displayName, agentId)}+${agentId}`;
  return { name: displayName, email: `${localPart}@${domain}` };
}

/**
 * Non-throwing form for call sites that need to report rather than raise.
 * Returns null with the reason; callers still must not dispatch without one.
 */
export function tryDeriveAgentGitIdentity(
  agent: AgentGitIdentitySource,
  options: { env?: NodeJS.ProcessEnv } = {},
): { identity: AgentGitIdentity; error: null } | { identity: null; error: AgentGitIdentityUnavailableError } {
  try {
    return { identity: deriveAgentGitIdentity(agent, options), error: null };
  } catch (error) {
    if (error instanceof AgentGitIdentityUnavailableError) return { identity: null, error };
    throw error;
  }
}
