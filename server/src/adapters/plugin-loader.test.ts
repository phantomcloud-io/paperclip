import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverPackageRuntimes, loadExternalAdapterPackage } from "./plugin-loader.js";

const tempDirs: string[] = [];

async function makeFixturePackage(
  exportsMap: Record<string, string> | undefined,
  files: Record<string, string>,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "adapter-fixture-"));
  tempDirs.push(dir);

  const pkg = {
    name: "fixture-adapter",
    version: "0.0.1",
    type: "module",
    ...(exportsMap ? { exports: exportsMap } : {}),
    ...extra,
  };
  await writeFile(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));

  for (const [relPath, contents] of Object.entries(files)) {
    const filePath = path.join(dir, relPath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }

  return dir;
}

function adapterModuleSource(type: string): string {
  return `export function createServerAdapter() { return { type: ${JSON.stringify(type)} }; }\n`;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("discoverPackageRuntimes", () => {
  it("returns [] for a normal single-entry package with a root export", async () => {
    const dir = await makeFixturePackage(
      { ".": "./index.js" },
      { "index.js": adapterModuleSource("normal_adapter") },
    );
    expect(await discoverPackageRuntimes(dir)).toEqual([]);
  });

  it("returns [] for a package with no exports map at all (main-based)", async () => {
    const dir = await makeFixturePackage(undefined, { "index.js": adapterModuleSource("main_based") }, {
      main: "index.js",
    });
    expect(await discoverPackageRuntimes(dir)).toEqual([]);
  });

  it("returns [] for a hermes-shaped package that keeps a root export alongside a second runtime", async () => {
    // Mirrors packages/adapters/hermes's real shape — root "." plus "./gateway",
    // both with "/server" companions. Root export means today's flow already
    // works for it; this must never start showing a picker for it.
    const dir = await makeFixturePackage(
      {
        ".": "./index.js",
        "./server": "./server.js",
        "./gateway": "./gateway.js",
        "./gateway/server": "./gateway-server.js",
      },
      {
        "index.js": adapterModuleSource("hermes_local"),
        "server.js": "export const server = true;\n",
        "gateway.js": adapterModuleSource("hermes_gateway"),
        "gateway-server.js": "export const server = true;\n",
      },
    );
    expect(await discoverPackageRuntimes(dir)).toEqual([]);
  });

  it("finds every valid runtime subpath in a facade package, excluding ./ui-parser and nested /server companions", async () => {
    const dir = await makeFixturePackage(
      {
        "./claude-code": "./claude-code/index.js",
        "./claude-code/server": "./claude-code/server.js",
        "./codex": "./codex/index.js",
        "./codex/server": "./codex/server.js",
        "./ui-parser": "./ui-parser.js",
      },
      {
        "claude-code/index.js": adapterModuleSource("claude_code_phantom_agent"),
        "claude-code/server.js": "export const server = true;\n",
        "codex/index.js": adapterModuleSource("codex_phantom_agent"),
        "codex/server.js": "export const server = true;\n",
        "ui-parser.js": "export const parser = true;\n",
      },
    );

    const runtimes = await discoverPackageRuntimes(dir);
    expect(runtimes).toHaveLength(2);
    expect(runtimes).toEqual(
      expect.arrayContaining([
        { subpath: "claude-code", type: "claude_code_phantom_agent" },
        { subpath: "codex", type: "codex_phantom_agent" },
      ]),
    );
  });

  it("silently excludes a subpath that doesn't export createServerAdapter()", async () => {
    const dir = await makeFixturePackage(
      {
        "./claude-code": "./claude-code.js",
        "./not-a-runtime": "./not-a-runtime.js",
      },
      {
        "claude-code.js": adapterModuleSource("claude_code_phantom_agent"),
        "not-a-runtime.js": "export const somethingElse = true;\n",
      },
    );

    const runtimes = await discoverPackageRuntimes(dir);
    expect(runtimes).toEqual([{ subpath: "claude-code", type: "claude_code_phantom_agent" }]);
  });
});

describe("loadExternalAdapterPackage with an explicit subpath", () => {
  it("resolves and loads a specific runtime from a facade package", async () => {
    const dir = await makeFixturePackage(
      { "./cursor": "./cursor.js" },
      { "cursor.js": adapterModuleSource("cursor_phantom_agent") },
    );

    const adapter = await loadExternalAdapterPackage("fixture-adapter", dir, "cursor");
    expect(adapter.type).toBe("cursor_phantom_agent");
  });

  it("throws a clear error when the requested subpath isn't exported", async () => {
    const dir = await makeFixturePackage(
      { "./cursor": "./cursor.js" },
      { "cursor.js": adapterModuleSource("cursor_phantom_agent") },
    );

    await expect(loadExternalAdapterPackage("fixture-adapter", dir, "hermes")).rejects.toThrow(
      'Package does not export "./hermes"',
    );
  });

  it("still resolves the root export when no subpath is given (regression check)", async () => {
    const dir = await makeFixturePackage(
      { ".": "./index.js" },
      { "index.js": adapterModuleSource("normal_adapter") },
    );

    const adapter = await loadExternalAdapterPackage("fixture-adapter", dir);
    expect(adapter.type).toBe("normal_adapter");
  });
});
