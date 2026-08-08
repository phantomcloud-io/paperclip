import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CredentialRef, RepositoryDeliverySpec } from "@paperclipai/shared";
import { repositoryDeliverySpecSchema } from "@paperclipai/shared";
import {
  REPOSITORY_MATERIALIZATION_FAILED_CODE,
  buildRepositoryDeliverySpec,
  buildRepositoryScopeBlockResultJson,
  evaluateRepositoryMaterializationReceipt,
  evaluateRepositoryScopeForRun,
  pickGitCredentialRef,
  readExplicitRepoScopeWorkspaceIds,
  sanitizeWorkspaceSubdir,
} from "../services/repository-delivery.js";
import type { RepoScopeWorkspace } from "../services/repo-scope.js";

const COMPANY = randomUUID();
const PROJECT = randomUUID();
const ISSUE = randomUUID();
const INTEGRATION = randomUUID();

const gitCredentialRef: CredentialRef = {
  provider: "github",
  integrationId: INTEGRATION,
  kind: "github_app_installation",
  externalRef: "987654",
  purpose: "git",
};

const ws = (
  id: string,
  name: string,
  repoUrl: string | null,
  extra: Partial<RepoScopeWorkspace> = {},
): RepoScopeWorkspace => ({
  id,
  name,
  repoUrl,
  repoRef: extra.repoRef ?? null,
  isPrimary: extra.isPrimary ?? false,
});

describe("sanitizeWorkspaceSubdir", () => {
  const subdirRe = /^[a-zA-Z0-9._-]+$/;
  it("passes normal names through and always yields a valid subdir", () => {
    expect(sanitizeWorkspaceSubdir("webapp")).toBe("webapp");
    expect(sanitizeWorkspaceSubdir("my-repo.git")).toBe("my-repo.git");
    // Path-traversal / separator / leading-dot inputs never yield an invalid subdir.
    for (const name of ["../evil", "a/b/c", "..", "a\\b", "/abs", "...", "  spaced name  "]) {
      const out = sanitizeWorkspaceSubdir(name);
      expect(out).not.toContain("..");
      expect(out.startsWith("/")).toBe(false);
      expect(subdirRe.test(out)).toBe(true);
    }
    expect(sanitizeWorkspaceSubdir("..")).toBe("repo"); // fully-unsafe → safe fallback
  });
});

describe("pickGitCredentialRef", () => {
  it("selects the github git-purpose credentialRef and ignores actions/other providers", () => {
    const refs: CredentialRef[] = [
      { provider: "aws", integrationId: randomUUID(), kind: "sts_assume_role", externalRef: null, purpose: "aws_inventory_readonly" },
      { provider: "github", integrationId: INTEGRATION, kind: "github_app_installation", externalRef: "1", purpose: "actions", requestedAccess: "read" },
      gitCredentialRef,
    ];
    expect(pickGitCredentialRef(refs)).toEqual(gitCredentialRef);
  });

  it("returns null when no github git credentialRef is present", () => {
    expect(pickGitCredentialRef([])).toBeNull();
    expect(
      pickGitCredentialRef([
        { provider: "github", integrationId: INTEGRATION, kind: "github_app_installation", externalRef: "1", purpose: "actions", requestedAccess: "read" },
      ]),
    ).toBeNull();
  });
});

describe("readExplicitRepoScopeWorkspaceIds", () => {
  it("reads explicit workspaceIds and trims empties", () => {
    const a = randomUUID();
    const b = randomUUID();
    expect(readExplicitRepoScopeWorkspaceIds({ source: "explicit", workspaceIds: [a, b] })).toEqual([a, b]);
  });

  it("ignores non-explicit / malformed values (a back-filled projectWorkspaceId never counts)", () => {
    expect(readExplicitRepoScopeWorkspaceIds(null)).toBeNull();
    expect(readExplicitRepoScopeWorkspaceIds(undefined)).toBeNull();
    expect(readExplicitRepoScopeWorkspaceIds("some-uuid")).toBeNull();
    expect(readExplicitRepoScopeWorkspaceIds({ source: "default", workspaceIds: [randomUUID()] })).toBeNull();
    expect(readExplicitRepoScopeWorkspaceIds({ source: "explicit", workspaceIds: [] })).toBeNull();
  });
});

describe("buildRepositoryDeliverySpec — descriptor built + commit pinned", () => {
  it("pins the canonical commit and derives requestedRef (repoRef → defaultRef → HEAD)", () => {
    const spec = buildRepositoryDeliverySpec({
      companyId: COMPANY,
      projectId: PROJECT,
      issueId: ISSUE,
      credentialRef: gitCredentialRef,
      repos: [
        { name: "webapp", repoUrl: "https://github.com/PhantomOrganization/webapp", repoRef: "release/9", defaultRef: "main", commit: "a".repeat(40) },
        { name: "api", repoUrl: "https://github.com/PhantomOrganization/api", repoRef: null, defaultRef: "main", commit: "b".repeat(40) },
        { name: "proxy", repoUrl: "https://github.com/PhantomOrganization/proxy", repoRef: null, defaultRef: null, commit: "c".repeat(40) },
      ],
    });

    // Valid against the shared wire schema (this is what rides run-task metadata).
    expect(repositoryDeliverySpecSchema.safeParse(spec).success).toBe(true);
    expect(spec.version).toBe(1);
    expect(spec.companyId).toBe(COMPANY);
    expect(spec.projectId).toBe(PROJECT);
    expect(spec.issueId).toBe(ISSUE);

    expect(spec.repos.map((r) => r.name)).toEqual(["webapp", "api", "proxy"]);
    // commit is authoritative — exactly the host-pinned value.
    expect(spec.repos.map((r) => r.commit)).toEqual(["a".repeat(40), "b".repeat(40), "c".repeat(40)]);
    // requestedRef provenance fallback chain.
    expect(spec.repos.map((r) => r.requestedRef)).toEqual(["release/9", "main", "HEAD"]);
    // workspaceSubdir === repo name, credentialRef threaded onto each repo.
    expect(spec.repos.every((r, i) => r.workspaceSubdir === spec.repos[i].name)).toBe(true);
    expect(spec.repos.every((r) => r.credentialRef.purpose === "git")).toBe(true);
  });
});

describe("evaluateRepositoryScopeForRun — fail-closed scope decision", () => {
  const api = ws("id-api", "api", "https://github.com/PhantomOrganization/api", { isPrimary: true });
  const webapp = ws("id-webapp", "webapp", "https://github.com/PhantomOrganization/webapp");
  const docs = ws("id-docs", "docs", null); // local-only (no repoUrl)

  it("skips repo-less tasks (no connected repos, no explicit scope) so they proceed unchanged", () => {
    expect(evaluateRepositoryScopeForRun({ workspaces: [docs], explicitWorkspaceIds: null })).toEqual({ kind: "skip" });
  });

  it("auto-resolves a single connected repo", () => {
    const decision = evaluateRepositoryScopeForRun({ workspaces: [webapp, docs], explicitWorkspaceIds: null });
    expect(decision.kind).toBe("resolved");
    if (decision.kind !== "resolved") throw new Error("expected resolved");
    expect(decision.source).toBe("auto_single");
    expect(decision.repos.map((r) => r.name)).toEqual(["webapp"]);
  });

  it("scope-block: 2+ connected repos + no explicit scope → blocked repository_scope_required (never isPrimary)", () => {
    const decision = evaluateRepositoryScopeForRun({ workspaces: [api, webapp], explicitWorkspaceIds: null });
    expect(decision.kind).toBe("blocked");
    if (decision.kind !== "blocked") throw new Error("expected blocked");
    expect(decision.reason).toBe("repository_scope_required");
    expect(decision.message).toMatch(/repoScope/);
    expect(decision.resultJson).toEqual({
      repositoryScope: {
        reason: "repository_scope_required",
        connectedRepoCount: 2,
        connectedRepoNames: ["api", "webapp"],
        requestedWorkspaceIds: [],
      },
    });
  });

  it("scope-block: explicit id that is not a connected repo → blocked (denied, not silently dropped)", () => {
    const decision = evaluateRepositoryScopeForRun({ workspaces: [api, webapp], explicitWorkspaceIds: ["nope"] });
    expect(decision.kind).toBe("blocked");
  });

  it("resolves an explicit multi-repo scope in order (webapp before api), others absent", () => {
    const decision = evaluateRepositoryScopeForRun({
      workspaces: [api, webapp],
      explicitWorkspaceIds: ["id-webapp", "id-api"],
    });
    expect(decision.kind).toBe("resolved");
    if (decision.kind !== "resolved") throw new Error("expected resolved");
    expect(decision.source).toBe("explicit");
    expect(decision.repos.map((r) => r.name)).toEqual(["webapp", "api"]);
  });
});

describe("buildRepositoryScopeBlockResultJson", () => {
  it("shapes the repositoryScope resultJson carried on the pre-dispatch block", () => {
    expect(
      buildRepositoryScopeBlockResultJson({
        reason: "repository_required",
        connectedRepoCount: 0,
        connectedRepoNames: [],
        requestedWorkspaceIds: [],
      }),
    ).toEqual({
      repositoryScope: {
        reason: "repository_required",
        connectedRepoCount: 0,
        connectedRepoNames: [],
        requestedWorkspaceIds: [],
      },
    });
  });
});

describe("evaluateRepositoryMaterializationReceipt — honest-status gate", () => {
  const spec: RepositoryDeliverySpec = buildRepositoryDeliverySpec({
    companyId: COMPANY,
    projectId: PROJECT,
    issueId: ISSUE,
    credentialRef: gitCredentialRef,
    repos: [
      { name: "webapp", repoUrl: "https://github.com/PhantomOrganization/webapp", repoRef: "main", defaultRef: "main", commit: "a".repeat(40) },
    ],
  });

  const okReceipt = (commit: string) => ({
    version: 1 as const,
    allMaterialized: true,
    repos: [
      {
        name: "webapp",
        url: "https://github.com/PhantomOrganization/webapp",
        requestedRef: "main",
        resolvedCommit: commit,
        status: "materialized" as const,
        path: "/opt/_work/webapp",
      },
    ],
  });

  it("PASSES when every scoped repo materialized at the pinned commit", () => {
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: { repositoryMaterialization: okReceipt("a".repeat(40)) },
    });
    expect(result.status).toBe("ok");
  });

  it("FAILS receipt_missing when a spec was sent but no receipt returned", () => {
    const result = evaluateRepositoryMaterializationReceipt({ spec, resultJson: { run_id: "abc" } });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toBe("receipt_missing");
    expect(result.receipt).toBeNull();
  });

  it("FAILS commit_mismatch when the worker checked out a different commit", () => {
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: { repositoryMaterialization: okReceipt("f".repeat(40)) },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toBe("commit_mismatch");
    expect(result.repos[0]).toMatchObject({ name: "webapp", expectedCommit: "a".repeat(40), resolvedCommit: "f".repeat(40) });
  });

  it("FAILS repo_failed when a scoped repo reports status failed", () => {
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: {
        repositoryMaterialization: {
          version: 1,
          allMaterialized: false,
          repos: [
            {
              name: "webapp",
              url: "https://github.com/PhantomOrganization/webapp",
              requestedRef: "main",
              resolvedCommit: null,
              status: "failed",
              failureKind: "clone",
              failureReason: "auth denied",
            },
          ],
        },
      },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toBe("repo_failed");
  });

  it("FAILS repo_missing when a scoped repo is absent from the receipt", () => {
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: {
        repositoryMaterialization: { version: 1, allMaterialized: true, repos: [] },
      },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toBe("repo_missing");
  });

  it("FAILS not_all_materialized when repos match but the worker flags an incomplete run", () => {
    const receipt = okReceipt("a".repeat(40));
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: { repositoryMaterialization: { ...receipt, allMaterialized: false } },
    });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toBe("not_all_materialized");
  });

  it("accepts an abbreviated resolvedCommit that is a prefix of the pinned commit", () => {
    const result = evaluateRepositoryMaterializationReceipt({
      spec,
      resultJson: { repositoryMaterialization: okReceipt("aaaaaaa") },
    });
    expect(result.status).toBe("ok");
  });
});

describe("REPOSITORY_MATERIALIZATION_FAILED_CODE", () => {
  it("is the stable errorCode gate contract", () => {
    expect(REPOSITORY_MATERIALIZATION_FAILED_CODE).toBe("repository_materialization_failed");
  });
});
