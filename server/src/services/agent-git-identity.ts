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
 * THE EMAIL DOMAIN IS DELIBERATELY UNSET
 * --------------------------------------
 * There is no agents/noreply domain in this repo's config to derive from, and
 * guessing one is how the original bug happened in miniature. `paperclip.ing`
 * is the upstream product's domain, `phantomagent.io` is the org's real Google
 * Workspace domain (deliverable mailboxes — `dev@phantomagent.io` IS the
 * founder), and `.local` is mDNS-reserved and rejected by some git tooling.
 * So the domain is required operator configuration with NO default, and a run
 * fails loudly rather than inventing an address. See PAPERCLIP_AGENT_GIT_EMAIL_DOMAIN.
 */
import { deriveAgentUrlKey } from "@paperclipai/shared";

/**
 * Operator-configured domain for agent commit addresses. No default: an
 * unconfigured deployment must fail loudly, never fall back to a domain we do
 * not control or to whatever the host's git config happens to say.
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
  | "domain_unconfigured"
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

export function readAgentGitEmailDomain(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env[AGENT_GIT_EMAIL_DOMAIN_ENV];
  if (typeof raw !== "string") return null;
  const domain = raw.trim().toLowerCase().replace(/^@/, "");
  if (!domain || !DOMAIN_RE.test(domain)) return null;
  return domain;
}

/**
 * Derive this agent's git identity. Deterministic: the same agent row always
 * yields the same address, so authorship is stable across runs, workers, and
 * adapters.
 *
 * Local part is `<url-key>+<agent-id>`:
 *   - `<url-key>` (`deriveAgentUrlKey(name)`, e.g. `shirley-nguyen`) makes the
 *     address legible in `git log` and on GitHub;
 *   - `+<agent-id>` makes it UNIQUE. `urlKey` is explicitly non-unique —
 *     `agents.resolveByReference` has an `ambiguous: true` branch for duplicate
 *     names — so a name-only address would let two agents in one company sign
 *     as each other. The uuid is the only guaranteed-unique handle on the row.
 *
 * A rename changes the display name but NOT the address, so history stays
 * attributable to the same agent.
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

  const domain = readAgentGitEmailDomain(options.env ?? process.env);
  if (!domain) {
    // Deliberately does not name the environment variable: this message reaches the run
    // timeline, which is surfaced to end users. The variable name is on the structured
    // `requiredEnvKeys` field for operators instead.
    throw new AgentGitIdentityUnavailableError(
      "domain_unconfigured",
      "Cannot derive a git identity: no agent commit-address domain is configured for this " +
        "deployment. An operator must configure one — a domain this organization controls " +
        "and does not deliver human mail on. Until then, agent runs fail closed rather than " +
        "commit under a person's address.",
    );
  }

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
