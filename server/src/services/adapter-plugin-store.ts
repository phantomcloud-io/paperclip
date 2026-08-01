/**
 * JSON-file-backed store for external adapter registrations.
 *
 * Stores metadata about externally installed adapter packages at
 * ~/.paperclip/adapter-plugins.json. This is the source of truth for which
 * external adapters should be loaded at startup.
 *
 * Both the plugin store and the settings store are cached in memory after
 * the first read. Writes invalidate the cache so the next read picks up
 * the new state without a redundant disk round-trip.
 *
 * @module server/services/adapter-plugin-store
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolvePaperclipHomeDir } from "../home-paths.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AdapterPluginRecord {
  /** npm package name (e.g., "droid-paperclip-adapter") */
  packageName: string;
  /** Absolute local filesystem path (for locally linked adapters) */
  localPath?: string;
  /** Installed version string (for npm packages) */
  version?: string;
  /** Adapter type identifier (matches ServerAdapterModule.type) */
  type: string;
  /** Which named export subpath (e.g. "claude-code") resolved this record's
   * entry point, for a multi-runtime facade package. Undefined for a normal
   * package installed via its root export. */
  entrySubpath?: string;
  /** ISO 8601 timestamp of when the adapter was installed */
  installedAt: string;
  /** Whether this adapter is disabled (hidden from menus but still functional) */
  disabled?: boolean;
}

interface AdapterSettings {
  disabledTypes: string[];
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function adapterPluginPaths() {
  const paperclipDir = resolvePaperclipHomeDir();
  return {
    adapterPluginsDir: path.join(paperclipDir, "adapter-plugins"),
    adapterPluginsStorePath: path.join(paperclipDir, "adapter-plugins.json"),
    adapterSettingsPath: path.join(paperclipDir, "adapter-settings.json"),
  };
}

// ---------------------------------------------------------------------------
// In-memory caches (invalidated on write)
// ---------------------------------------------------------------------------

let storeCache: { path: string; records: AdapterPluginRecord[] } | null = null;
let settingsCache: { path: string; settings: AdapterSettings } | null = null;

// ---------------------------------------------------------------------------
// Store functions
// ---------------------------------------------------------------------------

interface ManagedAdapterPluginsPackageJson {
  name: string;
  version: string;
  private: boolean;
  description: string;
  dependencies?: Record<string, string>;
}

const MANAGED_ADAPTER_PLUGINS_PACKAGE: ManagedAdapterPluginsPackageJson = {
  name: "paperclip-adapter-plugins",
  version: "0.0.0",
  private: true,
  description: "Managed directory for Paperclip external adapter plugins. Do not edit manually.",
};

function readManagedAdapterPluginsPackageJson(): ManagedAdapterPluginsPackageJson {
  const { adapterPluginsDir } = adapterPluginPaths();
  const pkgJsonPath = path.join(adapterPluginsDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    return { ...MANAGED_ADAPTER_PLUGINS_PACKAGE };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8")) as Partial<ManagedAdapterPluginsPackageJson>;
    return {
      ...MANAGED_ADAPTER_PLUGINS_PACKAGE,
      ...parsed,
      dependencies:
        parsed.dependencies && typeof parsed.dependencies === "object" && !Array.isArray(parsed.dependencies)
          ? parsed.dependencies
          : undefined,
    };
  } catch {
    return { ...MANAGED_ADAPTER_PLUGINS_PACKAGE };
  }
}

function writeManagedAdapterPluginsPackageJson(pkg: ManagedAdapterPluginsPackageJson): void {
  const { adapterPluginsDir } = adapterPluginPaths();
  fs.mkdirSync(adapterPluginsDir, { recursive: true });
  fs.writeFileSync(
    path.join(adapterPluginsDir, "package.json"),
    `${JSON.stringify(pkg, null, 2)}\n`,
    "utf-8",
  );
}

function ensureDirs(): string {
  const { adapterPluginsDir } = adapterPluginPaths();
  fs.mkdirSync(adapterPluginsDir, { recursive: true });
  const pkgJsonPath = path.join(adapterPluginsDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    writeManagedAdapterPluginsPackageJson({ ...MANAGED_ADAPTER_PLUGINS_PACKAGE });
  }
  return adapterPluginsDir;
}

/**
 * Build an npm install spec. Reinstall/upgrade paths use `@latest` so stale
 * direct dependencies (e.g. an old `@phantomagent/adapter-core` pin) cannot
 * block transitive dependency updates.
 */
export function buildAdapterNpmInstallSpec(packageName: string, version?: string): string {
  const trimmedVersion = version?.trim();
  if (trimmedVersion && trimmedVersion !== "latest") {
    return `${packageName}@${trimmedVersion}`;
  }
  return `${packageName}@latest`;
}

/**
 * Keep adapter-plugins/package.json dependencies aligned with installed adapter
 * records only. Removes orphaned direct deps (such as transitive packages
 * installed manually) that can pin outdated nested versions.
 *
 * Always tracks installed adapters as `"latest"` (never preserves exact/range
 * pins from a prior npm --save). WHY: a stale pin + bare `npm install`/`npm prune`
 * reconciles node_modules back to package-lock and undoes `pkg@latest` upgrades
 * when the lockfile was not updated (e.g. historical `--no-save` installs).
 *
 * Uses `npm prune` (not bare `npm install`) so we only drop extraneous packages
 * and never re-resolve the tree from a stale lockfile.
 */
export function pruneAdapterPluginDependencies(): void {
  const dir = ensureDirs();
  const installedPackageNames = new Set(
    readStore()
      .filter((record) => !record.localPath)
      .map((record) => record.packageName.trim())
      .filter((name) => name.length > 0),
  );

  const pkg = readManagedAdapterPluginsPackageJson();
  const nextDependencies: Record<string, string> = {};
  for (const packageName of installedPackageNames) {
    nextDependencies[packageName] = "latest";
  }

  writeManagedAdapterPluginsPackageJson({
    ...pkg,
    dependencies: Object.keys(nextDependencies).length > 0 ? nextDependencies : undefined,
  });

  if (Object.keys(nextDependencies).length === 0) {
    // Still prune when the managed package has no adapter deps left (after remove).
    execFileSync("npm", ["prune"], { cwd: dir, stdio: "pipe", timeout: 120_000 });
    return;
  }

  execFileSync("npm", ["prune"], { cwd: dir, stdio: "pipe", timeout: 120_000 });
}

function readStore(): AdapterPluginRecord[] {
  const { adapterPluginsStorePath } = adapterPluginPaths();
  if (storeCache?.path === adapterPluginsStorePath) return storeCache.records;
  try {
    const raw = fs.readFileSync(adapterPluginsStorePath, "utf-8");
    const parsed = JSON.parse(raw);
    storeCache = {
      path: adapterPluginsStorePath,
      records: Array.isArray(parsed) ? (parsed as AdapterPluginRecord[]) : [],
    };
  } catch {
    storeCache = { path: adapterPluginsStorePath, records: [] };
  }
  return storeCache.records;
}

function writeStore(records: AdapterPluginRecord[]): void {
  ensureDirs();
  const { adapterPluginsStorePath } = adapterPluginPaths();
  fs.writeFileSync(adapterPluginsStorePath, JSON.stringify(records, null, 2), "utf-8");
  storeCache = { path: adapterPluginsStorePath, records };
}

function readSettings(): AdapterSettings {
  const { adapterSettingsPath } = adapterPluginPaths();
  if (settingsCache?.path === adapterSettingsPath) return settingsCache.settings;
  try {
    const raw = fs.readFileSync(adapterSettingsPath, "utf-8");
    const parsed = JSON.parse(raw);
    settingsCache = {
      path: adapterSettingsPath,
      settings: parsed && Array.isArray(parsed.disabledTypes)
        ? (parsed as AdapterSettings)
        : { disabledTypes: [] },
    };
  } catch {
    settingsCache = { path: adapterSettingsPath, settings: { disabledTypes: [] } };
  }
  return settingsCache.settings;
}

function writeSettings(settings: AdapterSettings): void {
  ensureDirs();
  const { adapterSettingsPath } = adapterPluginPaths();
  fs.writeFileSync(adapterSettingsPath, JSON.stringify(settings, null, 2), "utf-8");
  settingsCache = { path: adapterSettingsPath, settings };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function listAdapterPlugins(): AdapterPluginRecord[] {
  return readStore();
}

export function addAdapterPlugin(record: AdapterPluginRecord): void {
  const store = [...readStore()];
  const idx = store.findIndex((r) => r.type === record.type);
  if (idx >= 0) {
    store[idx] = record;
  } else {
    store.push(record);
  }
  writeStore(store);
}

export function removeAdapterPlugin(type: string): boolean {
  const store = [...readStore()];
  const idx = store.findIndex((r) => r.type === type);
  if (idx < 0) return false;
  store.splice(idx, 1);
  writeStore(store);
  return true;
}

export function getAdapterPluginByType(type: string): AdapterPluginRecord | undefined {
  return readStore().find((r) => r.type === type);
}

export function getAdapterPluginsDir(): string {
  return ensureDirs();
}

// ---------------------------------------------------------------------------
// Adapter enable/disable (settings)
// ---------------------------------------------------------------------------

export function getDisabledAdapterTypes(): string[] {
  return readSettings().disabledTypes;
}

export function isAdapterDisabled(type: string): boolean {
  return readSettings().disabledTypes.includes(type);
}

export function setAdapterDisabled(type: string, disabled: boolean): boolean {
  const settings = { ...readSettings(), disabledTypes: [...readSettings().disabledTypes] };
  const idx = settings.disabledTypes.indexOf(type);

  if (disabled && idx < 0) {
    settings.disabledTypes.push(type);
    writeSettings(settings);
    return true;
  }
  if (!disabled && idx >= 0) {
    settings.disabledTypes.splice(idx, 1);
    writeSettings(settings);
    return true;
  }
  return false;
}
