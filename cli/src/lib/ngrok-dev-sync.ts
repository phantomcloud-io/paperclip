import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createDb } from "@paperclipai/db";
import type { PaperclipConfig } from "../config/schema.js";
import { normalizeHostnameInput } from "../config/hostnames.js";
import { readConfig, resolveConfigPath, writeConfig } from "../config/store.js";
import { resolveRuntimeLikePath } from "../checks/path-resolver.js";

export type NgrokDevSyncSummary = {
  publicUrl: string;
  hostname: string;
  hostnameAdded: boolean;
  github: {
    synced: number;
    skipped: number;
    failures: number;
    details: string[];
  };
};

type ClosableDb = ReturnType<typeof createDb> & {
  $client?: {
    end?: (options?: { timeout?: number }) => Promise<void>;
  };
};

function isNgrokSyncDisabled(): boolean {
  const raw = process.env.PAPERCLIP_NGROK_SYNC_GITHUB?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "no";
}

export function applyNgrokDevEnvironment(publicUrl: string): void {
  const normalized = publicUrl.replace(/\/$/, "");
  process.env.PAPERCLIP_PUBLIC_URL = normalized;
  process.env.PAPERCLIP_GITHUB_WEBHOOK_URL = normalized;
  process.env.PAPERCLIP_API_URL = normalized;
}

export function ensureAllowedHostnameInConfig(
  config: PaperclipConfig,
  host: string,
): { added: boolean; hostname: string } {
  const normalized = normalizeHostnameInput(host);
  const current = new Set(
    (config.server.allowedHostnames ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean),
  );
  const existed = current.has(normalized);
  current.add(normalized);
  config.server.allowedHostnames = Array.from(current).sort();
  return { added: !existed, hostname: normalized };
}

export function persistAllowedHostname(configPath: string | undefined, host: string): boolean {
  const config = readConfig(configPath);
  if (!config) return false;
  const { added, hostname } = ensureAllowedHostnameInConfig(config, host);
  if (!added) return false;
  config.$meta.updatedAt = new Date().toISOString();
  config.$meta.source = "configure";
  writeConfig(config, configPath);
  return true;
}

function readPidFilePort(postmasterPidFile: string): number | null {
  if (!fs.existsSync(postmasterPidFile)) return null;
  try {
    const lines = fs.readFileSync(postmasterPidFile, "utf8").split("\n");
    const port = Number(lines[3]?.trim());
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function readRunningPostmasterPid(postmasterPidFile: string): number | null {
  if (!fs.existsSync(postmasterPidFile)) return null;
  try {
    const pid = Number(fs.readFileSync(postmasterPidFile, "utf8").split("\n")[0]?.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isPortReachable(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(750);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function resolveEmbeddedPostgresPort(config: PaperclipConfig, configPath?: string): Promise<number | null> {
  const dataDir = resolveRuntimeLikePath(config.database.embeddedPostgresDataDir, configPath);
  const postmasterPidFile = path.join(dataDir, "postmaster.pid");
  const pid = readRunningPostmasterPid(postmasterPidFile);
  if (pid && !isProcessAlive(pid)) return null;
  const portFromPid = readPidFilePort(postmasterPidFile);
  if (portFromPid && (await isPortReachable(portFromPid))) return portFromPid;
  const configuredPort = config.database.embeddedPostgresPort;
  if (configuredPort && (await isPortReachable(configuredPort))) return configuredPort;
  return null;
}

export async function resolveLocalDatabaseConnectionString(
  config: PaperclipConfig,
  configPath?: string,
): Promise<string | null> {
  if (config.database.mode === "postgres") {
    const connectionString = config.database.connectionString?.trim();
    return connectionString && connectionString.length > 0 ? connectionString : null;
  }

  if (config.database.mode === "embedded-postgres") {
    const port = await resolveEmbeddedPostgresPort(config, configPath);
    if (!port) return null;
    return `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
  }

  return null;
}

export async function syncNgrokDevTargets(options: {
  publicUrl: string;
  configPath?: string;
  log?: (message: string) => void;
}): Promise<NgrokDevSyncSummary> {
  const log = options.log ?? (() => undefined);
  const publicUrl = options.publicUrl.replace(/\/$/, "");
  const hostname = normalizeHostnameInput(publicUrl);
  const configPath = resolveConfigPath(options.configPath);
  const config = readConfig(configPath);

  const summary: NgrokDevSyncSummary = {
    publicUrl,
    hostname,
    hostnameAdded: false,
    github: {
      synced: 0,
      skipped: 0,
      failures: 0,
      details: [],
    },
  };

  if (config) {
    summary.hostnameAdded = persistAllowedHostname(configPath, hostname);
    if (summary.hostnameAdded) {
      log(`Allowed ngrok hostname: ${hostname}`);
    }
  } else {
    summary.github.details.push("No Paperclip config found; skipped allowed-hostname update");
  }

  if (isNgrokSyncDisabled()) {
    summary.github.details.push("GitHub sync disabled via PAPERCLIP_NGROK_SYNC_GITHUB");
    return summary;
  }

  if (!config) {
    summary.github.failures += 1;
    summary.github.details.push("No Paperclip config found; skipped GitHub sync");
    return summary;
  }

  const connectionString = await resolveLocalDatabaseConnectionString(config, configPath);
  if (!connectionString) {
    summary.github.failures += 1;
    summary.github.details.push("Database is not reachable yet; skipped GitHub sync");
    return summary;
  }

  const { secretService } = await import("../../../server/src/services/secrets.js");
  const { syncConnectedGitHubAppWebhooksForDev } = await import(
    "../../../server/src/services/github-app-dev-sync.js"
  );

  const db = createDb(connectionString) as ClosableDb;
  try {
    const appIdFilter = process.env.PAPERCLIP_NGROK_GITHUB_APP_ID?.trim() || null;
    const result = await syncConnectedGitHubAppWebhooksForDev(db, secretService(db), publicUrl, {
      appIdFilter,
      deploymentMode: config.server.deploymentMode,
    });

    for (const item of result.synced) {
      if (item.skipped) {
        summary.github.skipped += 1;
        summary.github.details.push(
          `GitHub App ${item.appId} webhook already set (${item.webhookUrl})`,
        );
      } else {
        summary.github.synced += 1;
        summary.github.details.push(
          `Updated GitHub App ${item.appId} webhook → ${item.webhookUrl}`,
        );
      }
    }

    for (const failure of result.failures) {
      summary.github.failures += 1;
      const label = failure.appId ? `GitHub App ${failure.appId}` : "GitHub sync";
      summary.github.details.push(`${label}: ${failure.error}`);
    }
  } finally {
    await db.$client?.end?.();
  }

  return summary;
}

export function formatNgrokDevSyncSummary(summary: NgrokDevSyncSummary): string[] {
  const lines = [`ngrok: ${summary.publicUrl}`];
  if (summary.hostnameAdded) {
    lines.push(`allowed hostname: ${summary.hostname}`);
  }
  if (summary.github.details.length === 0) {
    lines.push("github: no connected GitHub App integrations found");
  } else {
    for (const detail of summary.github.details) {
      lines.push(`github: ${detail}`);
    }
  }
  return lines;
}
