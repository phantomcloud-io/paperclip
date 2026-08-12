import { describe, expect, it } from "vitest";
import { resolveRepoScope, type RepoScopeWorkspace } from "../services/repo-scope.js";

const ws = (id: string, name: string, repoUrl: string | null, isPrimary = false): RepoScopeWorkspace => ({
  id,
  name,
  repoUrl,
  repoRef: "main",
  isPrimary,
});

const api = ws("id-api", "api", "https://github.com/PhantomOrganization/api", true);
const webapp = ws("id-webapp", "webapp", "https://github.com/PhantomOrganization/webapp");
const proxy = ws("id-proxy", "proxy-mobile", "https://github.com/PhantomOrganization/proxy");
const localOnly = ws("id-local", "docs", null); // non-connected (no repoUrl)

describe("resolveRepoScope — count policy (no explicit scope)", () => {
  it("0 connected repos → blocked repository_required", () => {
    const r = resolveRepoScope({ workspaces: [localOnly], explicitWorkspaceIds: null });
    expect(r).toMatchObject({ kind: "blocked", reason: "repository_required", connectedRepoCount: 0 });
  });

  it("1 connected repo + no scope → auto-resolve that sole repo", () => {
    const r = resolveRepoScope({ workspaces: [webapp, localOnly], explicitWorkspaceIds: null });
    expect(r).toMatchObject({ kind: "resolved", source: "auto_single" });
    expect(r.kind === "resolved" && r.repos.map((x) => x.name)).toEqual(["webapp"]);
  });

  it("2+ connected repos + no scope → blocked repository_scope_required (NEVER isPrimary fallback)", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp, proxy], explicitWorkspaceIds: null });
    expect(r).toMatchObject({ kind: "blocked", reason: "repository_scope_required", connectedRepoCount: 3 });
    // api is isPrimary but must NOT be auto-selected.
    expect(r.kind === "blocked").toBe(true);
  });
});

describe("resolveRepoScope — explicit scope", () => {
  it("Acceptance A: primary=api, task explicitly scopes webapp → webapp only, api absent", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp, proxy], explicitWorkspaceIds: ["id-webapp"] });
    expect(r.kind).toBe("resolved");
    if (r.kind !== "resolved") throw new Error("expected resolved");
    expect(r.source).toBe("explicit");
    expect(r.repos.map((x) => x.name)).toEqual(["webapp"]);
    expect(r.repos.some((x) => x.name === "api")).toBe(false);
  });

  it("Acceptance B: explicit api+webapp → exactly those, order preserved, others absent", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp, proxy], explicitWorkspaceIds: ["id-api", "id-webapp"] });
    expect(r.kind).toBe("resolved");
    if (r.kind !== "resolved") throw new Error("expected resolved");
    expect(r.repos.map((x) => x.name)).toEqual(["api", "webapp"]);
    expect(r.repos.some((x) => x.name === "proxy-mobile")).toBe(false);
  });

  it("Acceptance C: 2+ repos, no unambiguous scope → blocked before execution", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp], explicitWorkspaceIds: [] });
    expect(r).toMatchObject({ kind: "blocked", reason: "repository_scope_required" });
  });

  it("Acceptance D: explicit id that is not a connected repo → blocked (denied, not silently dropped)", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp], explicitWorkspaceIds: ["id-does-not-exist"] });
    expect(r).toMatchObject({ kind: "blocked", reason: "repository_scope_required" });
  });

  it("explicit scope of a single repo in a single-repo project → that repo", () => {
    const r = resolveRepoScope({ workspaces: [webapp], explicitWorkspaceIds: ["id-webapp"] });
    expect(r.kind === "resolved" && r.repos.map((x) => x.name)).toEqual(["webapp"]);
  });

  it("deduplicates a repeated explicit id", () => {
    const r = resolveRepoScope({ workspaces: [api, webapp], explicitWorkspaceIds: ["id-webapp", "id-webapp"] });
    expect(r.kind === "resolved" && r.repos.length).toBe(1);
  });
});
