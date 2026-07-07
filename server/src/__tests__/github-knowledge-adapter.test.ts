import { describe, expect, it, vi, beforeEach } from "vitest";
import { createGitHubKnowledgeSourceAdapter } from "../services/knowledge-source/github-adapter.js";

const ghFetch = vi.hoisted(() => vi.fn());

vi.mock("../services/github-fetch.js", () => ({
  ghFetch,
  gitHubApiBase: (host: string) =>
    host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`,
}));

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200) {
  return new Response(body, { status });
}

describe("createGitHubKnowledgeSourceAdapter", () => {
  beforeEach(() => {
    ghFetch.mockReset();
  });

  it("resolves commit SHA fingerprint and lists markdown under rootPath", async () => {
    ghFetch.mockImplementation(async (url: string | URL) => {
      const href = typeof url === "string" ? url : url.toString();
      if (href.endsWith("/repos/PhantomOrganization/docs")) {
        return jsonResponse({ default_branch: "master" });
      }
      if (href.includes("/commits/master")) {
        return jsonResponse({ sha: "abc123commit" });
      }
      if (href.endsWith("/commits/abc123commit")) {
        return jsonResponse({ commit: { tree: { sha: "tree-sha" } }, sha: "abc123commit" });
      }
      if (href.includes("/git/trees/tree-sha")) {
        return jsonResponse({
          tree: [
            { path: "paperclip-wiki/wiki/index.md", type: "blob" },
            { path: "paperclip-wiki/raw/note.md", type: "blob" },
            { path: "paperclip-wiki/README.md", type: "blob" },
            { path: "other/outside.md", type: "blob" },
          ],
        });
      }
      if (href.includes("/contents/paperclip-wiki/wiki/index.md")) {
        return textResponse("# Index\n\nHosted migration status.");
      }
      return jsonResponse({ message: "unexpected" }, 404);
    });

    const adapter = createGitHubKnowledgeSourceAdapter({
      apiBase: "https://api.github.com",
      token: "ghp_test",
      owner: "PhantomOrganization",
      repo: "docs",
      branch: "master",
      rootPath: "paperclip-wiki",
    });

    await expect(adapter.getFingerprint()).resolves.toBe("abc123commit");
    await expect(adapter.listDocuments()).resolves.toEqual([
      { path: "raw/note.md" },
      { path: "wiki/index.md" },
    ]);
    await expect(adapter.readDocument("wiki/index.md")).resolves.toContain("Hosted migration");
  });
});
