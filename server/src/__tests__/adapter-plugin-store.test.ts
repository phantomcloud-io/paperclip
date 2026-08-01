import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileSync = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFileSync,
  };
});

describe("adapter-plugin-store npm install helpers", () => {
  let paperclipHome: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    vi.resetModules();
    execFileSync.mockReset();
    execFileSync.mockReturnValue(Buffer.from(""));
    previousHome = process.env.PAPERCLIP_HOME;
    paperclipHome = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-adapter-store-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    fs.rmSync(paperclipHome, { recursive: true, force: true });
  });

  it("buildAdapterNpmInstallSpec defaults to @latest", async () => {
    const { buildAdapterNpmInstallSpec } = await import("../services/adapter-plugin-store.js");
    expect(buildAdapterNpmInstallSpec("@phantomagent/adapter-paperclip-facade")).toBe(
      "@phantomagent/adapter-paperclip-facade@latest",
    );
    expect(buildAdapterNpmInstallSpec("@phantomagent/adapter-paperclip-facade", "latest")).toBe(
      "@phantomagent/adapter-paperclip-facade@latest",
    );
    expect(buildAdapterNpmInstallSpec("@phantomagent/adapter-paperclip-facade", "0.1.2")).toBe(
      "@phantomagent/adapter-paperclip-facade@0.1.2",
    );
  });

  it("prune forces managed deps to latest and runs npm prune (not bare npm install)", async () => {
    const {
      addAdapterPlugin,
      getAdapterPluginsDir,
      pruneAdapterPluginDependencies,
    } = await import("../services/adapter-plugin-store.js");

    const pluginsDir = getAdapterPluginsDir();
    const pkgPath = path.join(pluginsDir, "package.json");
    fs.writeFileSync(
      pkgPath,
      JSON.stringify(
        {
          name: "paperclip-adapter-plugins",
          version: "0.0.0",
          private: true,
          dependencies: {
            "@phantomagent/adapter-paperclip-facade": "0.1.0",
            "@phantomagent/adapter-core": "0.2.0",
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    addAdapterPlugin({
      packageName: "@phantomagent/adapter-paperclip-facade",
      type: "claude_local",
      version: "0.1.0",
      installedAt: new Date(0).toISOString(),
    });

    pruneAdapterPluginDependencies();

    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies).toEqual({
      "@phantomagent/adapter-paperclip-facade": "latest",
    });
    expect(pkg.dependencies?.["@phantomagent/adapter-core"]).toBeUndefined();

    expect(execFileSync).toHaveBeenCalledWith(
      "npm",
      ["prune"],
      expect.objectContaining({ cwd: pluginsDir }),
    );
    expect(execFileSync.mock.calls.some((call) => call[0] === "npm" && Array.isArray(call[1]) && call[1][0] === "install")).toBe(
      false,
    );
  });
});
