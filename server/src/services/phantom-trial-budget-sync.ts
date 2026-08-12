import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { PHANTOM_AGENT_PLUGIN_KEY } from "./phantom-execution-policy.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { getTrialBalanceCapCents } from "./trial-balance.js";

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

function isPhantomConfigReady(
  config: PhantomPluginConfig | null | undefined,
): config is Required<Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">> {
  return Boolean(
    config?.phantomApiUrl?.trim()
      && config?.applicationClientId?.trim()
      && config?.applicationClientSecret?.trim(),
  );
}

async function readPhantomPluginConfig(db: Db): Promise<PhantomPluginConfig | null> {
  const registry = pluginRegistryService(db);
  const plugin = await registry.getByKey(PHANTOM_AGENT_PLUGIN_KEY);
  if (!plugin) return null;
  const configRow = await registry.getConfig(plugin.id);
  const configJson = configRow?.configJson;
  if (!configJson || typeof configJson !== "object" || Array.isArray(configJson)) {
    return null;
  }
  return configJson as PhantomPluginConfig;
}

async function authenticateApplicationClient(
  config: Required<Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">>,
): Promise<string> {
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const response = await fetch(`${baseUrl}/v1/auth/application/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      clientId: config.applicationClientId,
      clientSecret: config.applicationClientSecret,
    }),
  });
  if (!response.ok) {
    throw new Error(`Phantom application auth failed with status ${response.status}`);
  }
  const body = (await response.json()) as { accessToken?: unknown };
  if (typeof body.accessToken !== "string" || !body.accessToken.trim()) {
    throw new Error("Phantom application auth returned no accessToken");
  }
  return body.accessToken.trim();
}

async function resolveCompanyName(db: Db, companyId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.name?.trim() || undefined;
}

/**
 * Seed Phantom BudgetPolicy from TRIAL_BALANCE_CAP_CENTS (seed-only).
 *
 * WHY: Phantom owns live allotment after seed. Pushing cap−spend after every
 * cost event overwrote operator raises in Phantom and dual-gated heartbeats.
 * Call this at company creation (and explicit re-seed), not after each spend.
 *
 * Do not call for Creator / billingExempt bootstrap (host budgetMonthlyCents
 * ≤ 0): those tenants must get aiMonthlyLimitUsd null from the billing
 * plugin, and a finite seed can race past that uncapped sync.
 */
export function shouldSeedTrialBudgetToPhantom(
  budgetMonthlyCents: number | null | undefined,
): boolean {
  return (budgetMonthlyCents ?? 0) > 0;
}

export async function syncTrialBudgetToPhantom(
  db: Db,
  companyId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const config = await readPhantomPluginConfig(db);
  if (!isPhantomConfigReady(config)) return;

  const seedUsd = getTrialBalanceCapCents() / 100;
  const tenantName = await resolveCompanyName(db, companyId);
  const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
  const token = await authenticateApplicationClient(config);

  const resp = await fetchImpl(`${baseUrl}/v1/internal/application-tenant-ous/budget-policy`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Phantom-Source": "paperclip-trial-budget-seed",
    },
    body: JSON.stringify({
      applicationId: config.applicationClientId,
      tenantId: companyId,
      tenantName,
      aiMonthlyLimitUsd: seedUsd,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Phantom budget sync PUT failed with status ${resp.status}`);
  }
}

/**
 * Fire-and-forget wrapper: logs errors, never throws.
 * Intended for company-creation seed only — not per-cost remaining sync.
 */
export function syncTrialBudgetToPhantomFireAndForget(
  db: Db,
  companyId: string,
  fetchImpl?: typeof fetch,
): void {
  syncTrialBudgetToPhantom(db, companyId, fetchImpl).catch((err) => {
    console.error("[phantom-trial-budget-sync] seed failed:", err instanceof Error ? err.message : String(err));
  });
}
