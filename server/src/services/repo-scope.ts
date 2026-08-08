/**
 * Least-privilege, task-specific repository scope resolution.
 *
 * A Paperclip project may have many connected repositories; a dispatched task
 * must receive ONLY the repo(s) explicitly scoped to it. The presence of
 * issues.projectWorkspaceId is NOT proof of deliberate scope (it can be
 * back-filled from the project default), so callers pass an *explicit* scope
 * signal separately.
 *
 * Policy (fail-closed):
 *   0 connected repos                    -> blocked: repository_required
 *   1 repo   + no explicit scope         -> auto-resolve that sole repo
 *   2+ repos + no explicit scope         -> blocked: repository_scope_required
 *   explicit one/many                    -> deliver exactly those (order preserved)
 *   explicit id not a connected repo     -> blocked: repository_scope_required
 * NEVER fall back to isPrimary / default when 2+ repos exist.
 */

export interface RepoScopeWorkspace {
  id: string;
  name: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  isPrimary: boolean;
}

export type RepoScopeBlockedReason = "repository_required" | "repository_scope_required";

export type RepoScopeResolution =
  | { kind: "resolved"; source: "explicit" | "auto_single"; repos: RepoScopeWorkspace[] }
  | {
      kind: "blocked";
      reason: RepoScopeBlockedReason;
      connectedRepoCount: number;
      connectedRepoNames: string[];
      requestedWorkspaceIds: string[];
    };

/** A connected repo = a project workspace with a non-empty repoUrl. */
function isConnectedRepo(ws: RepoScopeWorkspace): boolean {
  return typeof ws.repoUrl === "string" && ws.repoUrl.trim().length > 0;
}

export function resolveRepoScope(input: {
  /** All project workspaces for the task's project. */
  workspaces: RepoScopeWorkspace[];
  /**
   * Deliberately-scoped workspace ids for this task, or null/[] when the task
   * carries no explicit repo scope. Back-filled defaults must NOT be passed here.
   */
  explicitWorkspaceIds: string[] | null;
}): RepoScopeResolution {
  const connected = input.workspaces.filter(isConnectedRepo);
  const connectedNames = connected.map((w) => w.name ?? w.id);
  const explicit = (input.explicitWorkspaceIds ?? []).filter((id) => id.trim().length > 0);

  const blocked = (reason: RepoScopeBlockedReason): RepoScopeResolution => ({
    kind: "blocked",
    reason,
    connectedRepoCount: connected.length,
    connectedRepoNames: connectedNames,
    requestedWorkspaceIds: explicit,
  });

  if (explicit.length > 0) {
    // Deliver exactly the explicitly scoped repos, in requested order. Every id
    // must map to a connected repo, else the scope is invalid → fail closed.
    const byId = new Map(connected.map((w) => [w.id, w]));
    const repos: RepoScopeWorkspace[] = [];
    for (const id of explicit) {
      const ws = byId.get(id);
      if (!ws) return blocked("repository_scope_required");
      if (!repos.some((r) => r.id === ws.id)) repos.push(ws);
    }
    return { kind: "resolved", source: "explicit", repos };
  }

  // No explicit scope: apply the count policy. Never use isPrimary as a fallback.
  if (connected.length === 0) return blocked("repository_required");
  if (connected.length === 1) return { kind: "resolved", source: "auto_single", repos: [connected[0]] };
  return blocked("repository_scope_required");
}
