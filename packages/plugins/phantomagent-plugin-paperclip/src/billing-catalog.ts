/**
 * Server-owned Subscription catalog for Proxy.
 * Stripe holds charge price IDs; this blob owns labels, bullets, display $ amounts.
 * Optional host file overrides the embedded default (see resolveBillingCatalog).
 */

import { readFileSync, existsSync } from "node:fs";

export type CatalogPlanId = "basic" | "pro" | "power";

export type CatalogEntitlement =
  | "collaboration"
  | "enhanced_memory"
  | "execution_host_picker"
  | "execution_byo";

export type BillingCatalogPlan = {
  id: CatalogPlanId;
  label: string;
  description: string;
  bullets: string[];
  basePriceUsdPerMonth: number;
  /** Flat Stripe price id — filled from env at serve time when empty. */
  stripePriceId: string;
  /** Metered Linux Stripe price id — filled from env at serve time when empty. */
  stripeMeteredPriceId: string;
  execution: {
    linuxUsdPerMinute: number;
    windowsUsdPerMinute: number | null;
    macUsdPerMinute: number | null;
    windowsComingSoon: boolean;
    macComingSoon: boolean;
    requiresOwnEnvironment: boolean;
  };
  budgets: {
    companyBudgetMonthlyCents: number;
    aiMonthlyLimitUsd: number;
  };
  entitlements: CatalogEntitlement[];
};

export type BillingCatalog = {
  version: 1;
  updatedAt: string;
  currency: "usd";
  trial: {
    periodDays: number;
    description: string;
    bullets: string[];
    displayLinuxRateUsdPerMinute: number;
  };
  trialPreviewEntitlements: CatalogEntitlement[];
  plans: BillingCatalogPlan[];
};

/** Embedded default — Personal / Builder / Operator @ $15 / $25 / $50. */
export function embeddedBillingCatalog(now: Date = new Date()): BillingCatalog {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    currency: "usd",
    trial: {
      periodDays: 7,
      description: "7 days of full access, then choose a plan.",
      bullets: [
        "$5 of included AI to start",
        "Unlimited projects",
        "Unlimited agents",
        "Shared projects during the trial",
      ],
      displayLinuxRateUsdPerMinute: 0.008,
    },
    trialPreviewEntitlements: ["collaboration", "enhanced_memory"],
    plans: [
      {
        id: "basic",
        label: "Personal",
        description: "Solo hosted for your agents.",
        bullets: [
          "Unlimited projects",
          "Unlimited agents",
          "Billed only while agents are running",
        ],
        basePriceUsdPerMonth: 15,
        stripePriceId: "",
        stripeMeteredPriceId: "",
        execution: {
          linuxUsdPerMinute: 0.008,
          windowsUsdPerMinute: null,
          macUsdPerMinute: null,
          windowsComingSoon: false,
          macComingSoon: false,
          requiresOwnEnvironment: false,
        },
        budgets: { companyBudgetMonthlyCents: 1500, aiMonthlyLimitUsd: 15 },
        entitlements: [],
      },
      {
        id: "pro",
        label: "Builder",
        description: "Share projects and work with others.",
        bullets: [
          "Everything in Personal",
          "Shared projects",
          "Enhanced Memory",
          "Available runtimes",
        ],
        basePriceUsdPerMonth: 25,
        stripePriceId: "",
        stripeMeteredPriceId: "",
        execution: {
          linuxUsdPerMinute: 0.008,
          windowsUsdPerMinute: null,
          macUsdPerMinute: 0.1,
          windowsComingSoon: true,
          macComingSoon: true,
          requiresOwnEnvironment: false,
        },
        budgets: { companyBudgetMonthlyCents: 2500, aiMonthlyLimitUsd: 25 },
        entitlements: ["collaboration", "enhanced_memory", "execution_host_picker"],
      },
      {
        id: "power",
        label: "Operator",
        description: "Bring your own compute for a lower standard rate.",
        bullets: [
          "Everything in Builder",
          "Connect your own execution environment",
          "Available runtimes",
        ],
        basePriceUsdPerMonth: 50,
        stripePriceId: "",
        stripeMeteredPriceId: "",
        execution: {
          linuxUsdPerMinute: 0.002,
          windowsUsdPerMinute: null,
          macUsdPerMinute: 0.1,
          windowsComingSoon: true,
          macComingSoon: true,
          requiresOwnEnvironment: true,
        },
        budgets: { companyBudgetMonthlyCents: 5000, aiMonthlyLimitUsd: 50 },
        entitlements: [
          "collaboration",
          "enhanced_memory",
          "execution_host_picker",
          "execution_byo",
        ],
      },
    ],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parsePlanId(value: unknown): CatalogPlanId | null {
  if (value === "basic" || value === "pro" || value === "power") return value;
  return null;
}

function parseEntitlements(value: unknown): CatalogEntitlement[] {
  if (!Array.isArray(value)) return [];
  const out: CatalogEntitlement[] = [];
  for (const row of value) {
    if (
      row === "collaboration"
      || row === "enhanced_memory"
      || row === "execution_host_picker"
      || row === "execution_byo"
    ) {
      out.push(row);
    }
  }
  return out;
}

function parsePlan(raw: unknown): BillingCatalogPlan | null {
  if (!isPlainRecord(raw)) return null;
  const id = parsePlanId(raw.id);
  if (!id) return null;
  const label = stringField(raw.label);
  const description = stringField(raw.description);
  if (!label || !description) return null;
  const bullets = Array.isArray(raw.bullets)
    ? raw.bullets.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
    : [];
  const basePriceUsdPerMonth = numberField(raw.basePriceUsdPerMonth);
  if (basePriceUsdPerMonth == null) return null;
  const execution = isPlainRecord(raw.execution) ? raw.execution : null;
  const budgets = isPlainRecord(raw.budgets) ? raw.budgets : null;
  if (!execution || !budgets) return null;
  const linux = numberField(execution.linuxUsdPerMinute);
  const companyBudget = numberField(budgets.companyBudgetMonthlyCents);
  const aiLimit = numberField(budgets.aiMonthlyLimitUsd);
  if (linux == null || companyBudget == null || aiLimit == null) return null;
  return {
    id,
    label,
    description,
    bullets,
    basePriceUsdPerMonth,
    stripePriceId: stringField(raw.stripePriceId) ?? "",
    stripeMeteredPriceId: stringField(raw.stripeMeteredPriceId) ?? "",
    execution: {
      linuxUsdPerMinute: linux,
      windowsUsdPerMinute: numberField(execution.windowsUsdPerMinute),
      macUsdPerMinute: numberField(execution.macUsdPerMinute),
      windowsComingSoon: execution.windowsComingSoon === true,
      macComingSoon: execution.macComingSoon === true,
      requiresOwnEnvironment: execution.requiresOwnEnvironment === true,
    },
    budgets: {
      companyBudgetMonthlyCents: companyBudget,
      aiMonthlyLimitUsd: aiLimit,
    },
    entitlements: parseEntitlements(raw.entitlements),
  };
}

/** Validate / normalize a catalog JSON object. Returns null if unusable. */
export function parseBillingCatalog(value: unknown): BillingCatalog | null {
  if (!isPlainRecord(value)) return null;
  if (value.version !== 1) return null;
  const trial = isPlainRecord(value.trial) ? value.trial : null;
  if (!trial) return null;
  const periodDays = numberField(trial.periodDays);
  const trialDescription = stringField(trial.description);
  const displayLinux = numberField(trial.displayLinuxRateUsdPerMinute);
  if (periodDays == null || !trialDescription || displayLinux == null) return null;
  const plansRaw = Array.isArray(value.plans) ? value.plans : [];
  const plans = plansRaw.map(parsePlan).filter((p): p is BillingCatalogPlan => p != null);
  if (plans.length < 3) return null;
  const byId = new Map(plans.map((p) => [p.id, p]));
  if (!byId.has("basic") || !byId.has("pro") || !byId.has("power")) return null;
  return {
    version: 1,
    updatedAt: stringField(value.updatedAt) ?? new Date().toISOString(),
    currency: "usd",
    trial: {
      periodDays,
      description: trialDescription,
      bullets: Array.isArray(trial.bullets)
        ? trial.bullets.filter((b): b is string => typeof b === "string")
        : [],
      displayLinuxRateUsdPerMinute: displayLinux,
    },
    trialPreviewEntitlements: parseEntitlements(value.trialPreviewEntitlements),
    plans: ["basic", "pro", "power"].map((id) => byId.get(id as CatalogPlanId)!),
  };
}

export type StripePriceEnvOverlay = {
  priceBasic?: string | null;
  pricePro?: string | null;
  pricePower?: string | null;
  priceExecLinuxBasicPro?: string | null;
  priceExecLinuxPower?: string | null;
};

/** Fill empty stripe*PriceId fields from host env (vault). */
export function applyStripePriceEnvOverlay(
  catalog: BillingCatalog,
  env: StripePriceEnvOverlay,
): BillingCatalog {
  return {
    ...catalog,
    plans: catalog.plans.map((plan) => {
      let stripePriceId = plan.stripePriceId;
      let stripeMeteredPriceId = plan.stripeMeteredPriceId;
      if (!stripePriceId) {
        if (plan.id === "basic") stripePriceId = env.priceBasic?.trim() || "";
        if (plan.id === "pro") stripePriceId = env.pricePro?.trim() || "";
        if (plan.id === "power") stripePriceId = env.pricePower?.trim() || "";
      }
      if (!stripeMeteredPriceId) {
        if (plan.id === "power") {
          stripeMeteredPriceId = env.priceExecLinuxPower?.trim() || "";
        } else {
          stripeMeteredPriceId = env.priceExecLinuxBasicPro?.trim() || "";
        }
      }
      return { ...plan, stripePriceId, stripeMeteredPriceId };
    }),
  };
}

function catalogPathFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.PAPERCLIP_BILLING_CATALOG_PATH?.trim();
  if (explicit) return explicit;
  // Hosted default next to paperclip.env
  const hosted = "/opt/paperclip/billing-catalog.json";
  if (existsSync(hosted)) return hosted;
  return null;
}

/**
 * Load catalog: optional host JSON → else embedded default.
 * Always overlays STRIPE_PRICE_* from env onto empty price id fields.
 */
export function resolveBillingCatalog(env: NodeJS.ProcessEnv = process.env): BillingCatalog {
  let catalog = embeddedBillingCatalog();
  const path = catalogPathFromEnv(env);
  if (path) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      const parsed = parseBillingCatalog(raw);
      if (parsed) catalog = parsed;
    } catch {
      // Keep embedded default on parse/IO failure.
    }
  }
  return applyStripePriceEnvOverlay(catalog, {
    priceBasic: env.STRIPE_PRICE_BASIC,
    pricePro: env.STRIPE_PRICE_PRO,
    pricePower: env.STRIPE_PRICE_POWER,
    priceExecLinuxBasicPro: env.STRIPE_PRICE_EXEC_LINUX_BASIC_PRO,
    priceExecLinuxPower: env.STRIPE_PRICE_EXEC_LINUX_POWER,
  });
}

export function catalogPlan(
  catalog: BillingCatalog,
  tier: CatalogPlanId,
): BillingCatalogPlan | null {
  return catalog.plans.find((p) => p.id === tier) ?? null;
}

export function catalogLabel(catalog: BillingCatalog, tier: CatalogPlanId | "trial"): string {
  if (tier === "trial") return "Trial";
  return catalogPlan(catalog, tier)?.label ?? tier;
}
