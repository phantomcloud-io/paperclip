/**
 * Stripe Checkout / Customer Portal + webhook handlers for Proxy billing.
 *
 * Secrets stay on the host (STRIPE_* env). Plugin state holds per-company
 * customer/subscription/tier/trial mapping; identity map subscriptionTier is
 * kept in sync so bootstrap idempotent reads stay accurate.
 *
 * V1 scope: monthly base fee (Basic $5 / Pro $10 / Power User $15) plus a
 * one-time 7-day Stripe trial on first paid Checkout, plus a metered Linux
 * execution line item (Basic/Pro $0.008/min · Power $0.002/min). Usage records
 * are posted by the Paperclip host after finance_events ingest.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { PluginApiRequestInput, PluginApiResponse, PluginContext, PluginWebhookInput } from "@paperclipai/plugin-sdk";
import {
  catalogPlan,
  resolveBillingCatalog,
  type CatalogPlanId,
} from "./billing-catalog.js";

export type SubscriptionTier = "trial" | "basic" | "pro" | "power";

export const TRIAL_PERIOD_DAYS = 7;

/** Governance caps — keep aligned with billing-catalog embedded defaults. */
export const TIER_BUDGETS: Record<SubscriptionTier, { companyBudgetMonthlyCents: number; aiMonthlyLimitUsd: number }> = {
  trial: { companyBudgetMonthlyCents: 500, aiMonthlyLimitUsd: 5 },
  basic: { companyBudgetMonthlyCents: 1500, aiMonthlyLimitUsd: 15 },
  pro: { companyBudgetMonthlyCents: 2500, aiMonthlyLimitUsd: 25 },
  power: { companyBudgetMonthlyCents: 5000, aiMonthlyLimitUsd: 50 },
};

const BILLING_NAMESPACE = "proxy.billing";
const BILLING_STATE_KEY = "subscription";
const CUSTOMER_INDEX_NAMESPACE = "proxy.billing.customers";
export const STRIPE_WEBHOOK_ENDPOINT_KEY = "stripe";

export type StripeStatus =
  | "trialing"
  | "active"
  | "canceled"
  | "unpaid"
  | "incomplete"
  | "incomplete_expired"
  | "past_due"
  | "paused"
  | string;

export type CompanyBillingState = {
  companyId: string;
  subscriptionTier: SubscriptionTier;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  /**
   * Stripe subscription item id for the metered Linux execution price.
   * Used by the host to post usage_records after finance_events ingest.
   */
  stripeMeteredItemId: string | null;
  /** Latest Stripe subscription.status when known. */
  stripeStatus: StripeStatus | null;
  trialStartedAt: string | null;
  trialEndsAt: string | null;
  /** Set once a Stripe trial (or paid sub) has been granted — blocks re-grant. */
  trialConsumedAt: string | null;
  /**
   * Operator dogfood unrestricted from *charging* (env allowlist). Not a
   * catalog SKU — gates report `power`. Host compute budget
   * (`company.budgetMonthlyCents` / `budget_policies`) is left alone by
   * billing refreshes so an exempt account can keep a real host budget while
   * staying unbilled. Phantom OU AI allotment is separate: Creator always
   * syncs `aiMonthlyLimitUsd: null` (uncapped / no trial pot). See
   * `EXEMPT_BUDGETS` for the fresh-company-only host default.
   */
  billingExempt: boolean;
  updatedAt: string;
};

/**
 * Creator / billingExempt defaults.
 *
 * - `companyBudgetMonthlyCents: 0` — fresh-company-only host default
 *   (see `worker.ts` bootstrap). Host treats ≤ 0 as no hard cap. Must NOT
 *   overwrite an already-configured host budget on every billing refresh —
 *   `applyTier`/`ensureBillingExemptIfAllowed` read back the company's real
 *   compute budget instead.
 * - `aiMonthlyLimitUsd: null` — Phantom OU AI allotment is always uncapped
 *   for Creator. Do not map host `budgetMonthlyCents/100` into this field
 *   (compute ≠ AI). Refresh paths must re-push null so a racey finite trial
 *   seed cannot stick.
 */
export const EXEMPT_BUDGETS = {
  companyBudgetMonthlyCents: 0,
  aiMonthlyLimitUsd: null as number | null,
};

/** Catalog tier used for Phase 4 / share-create gates when exempt. */
export const EXEMPT_GATE_TIER: SubscriptionTier = "power";

/** Stable code for Proxy clients when create-share is denied. */
export const COLLABORATION_REQUIRED_CODE = "collaboration_required";

/** Stable code for Proxy clients — surface Upgrade CTA; never name the host product. */
export const COLLABORATION_REQUIRED_MESSAGE =
  "Sharing projects requires Builder or Operator. Upgrade to invite others.";

const CANCELED_STRIPE_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

/**
 * Phase 4 — Collaboration capability for create-share.
 * Personal may accept invites; only inviting/creating a share needs this.
 * Active trial includes Collaboration ("7 days of full access").
 */
export function hasCollaborationCapability(
  state: Pick<CompanyBillingState, "subscriptionTier" | "stripeStatus" | "trialEndsAt" | "billingExempt"> | null,
  now: Date = new Date(),
): boolean {
  if (!state) return true;
  if (state.billingExempt) return true;
  if (state.stripeStatus && CANCELED_STRIPE_STATUSES.has(state.stripeStatus)) return false;
  if (state.subscriptionTier === "pro" || state.subscriptionTier === "power") return true;
  const onTrial = state.subscriptionTier === "trial" || state.stripeStatus === "trialing";
  if (!onTrial) return false;
  if (state.trialEndsAt) {
    const endMs = Date.parse(state.trialEndsAt);
    if (Number.isFinite(endMs) && endMs <= now.getTime()) return false;
  }
  return true;
}

/**
 * Enhanced Memory (LLM wiki) — same tier matrix as collaboration on hosted billing:
 * active trial preview, Pro, Power User, or billingExempt; not Basic or expired trial.
 */
export function hasEnhancedMemoryCapability(
  state: Pick<CompanyBillingState, "subscriptionTier" | "stripeStatus" | "trialEndsAt" | "billingExempt"> | null,
  now: Date = new Date(),
): boolean {
  return hasCollaborationCapability(state, now);
}

type StripeEnv = {
  secretKey: string;
  webhookSecret: string;
  priceBasic: string;
  pricePro: string | null;
  pricePower: string;
  /** Metered Linux $/min — Basic + Pro share this band. */
  priceExecLinuxBasicPro: string | null;
  /** Metered Linux $/min — Power band. */
  priceExecLinuxPower: string | null;
};

type HttpFetch = PluginContext["http"]["fetch"];

type PhantomPluginConfig = {
  phantomApiUrl?: string;
  applicationClientId?: string;
  applicationClientSecret?: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseSubscriptionTier(value: unknown): SubscriptionTier {
  if (value === "basic" || value === "pro" || value === "power" || value === "trial") return value;
  return "trial";
}

export function addDaysIso(from: Date, days: number): string {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function unixSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

/** True when Checkout should attach subscription_data[trial_period_days]=7. */
export function shouldGrantStripeTrial(state: CompanyBillingState | null): boolean {
  if (!state) return true;
  if (state.billingExempt) return false;
  if (state.trialConsumedAt) return false;
  if (state.stripeSubscriptionId) return false;
  if (state.stripeStatus === "trialing" || state.stripeStatus === "active") return false;
  return state.subscriptionTier === "trial" || !state.stripeCustomerId;
}

function parseCsvAllowlist(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

/** Host env allowlists — only operator can grant exemption. */
export function readBillingExemptAllowlists(env: NodeJS.ProcessEnv = process.env): {
  emails: Set<string>;
  subjects: Set<string>;
} {
  return {
    emails: parseCsvAllowlist(env.PROXY_BILLING_EXEMPT_EMAILS),
    subjects: parseCsvAllowlist(env.PROXY_BILLING_EXEMPT_SUBJECTS),
  };
}

export function isActorBillingExempt(opts: {
  email?: string | null;
  subjectId?: string | null;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const { emails, subjects } = readBillingExemptAllowlists(opts.env);
  const email = opts.email?.trim().toLowerCase() ?? "";
  if (email && emails.has(email)) return true;
  const subject = opts.subjectId?.trim().toLowerCase() ?? "";
  if (subject && subjects.has(subject)) return true;
  return false;
}

/**
 * Server-side provider sign-in entitlement — the exact precedence proxy-mobile
 * applies (`src/api/entitlements.ts`): the server kill switch wins when set,
 * otherwise Creator (billingExempt) is the whole audience today, otherwise no
 * purchasable tier unlocks it. Keeping this in lockstep with the client is what
 * lets the mobile pre-gate the UI while the worker stays the real authority.
 */
export function hasProviderSignInEntitlement(input: {
  providerSignIn?: boolean;
  billingExempt: boolean;
}): boolean {
  if (typeof input.providerSignIn === "boolean") return input.providerSignIn;
  if (input.billingExempt) return true;
  return false;
}

/**
 * Operator kill switch for provider sign-in, read from `PROXY_PROVIDER_SIGN_IN`.
 * "on"/"true" force-enable, "off"/"false" force-disable (beating even a Creator
 * account); anything unset or unrecognised leaves the decision to entitlement
 * precedence (returns undefined).
 */
export function readProviderSignInCapability(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = env.PROXY_PROVIDER_SIGN_IN?.trim().toLowerCase();
  if (raw === "on" || raw === "true") return true;
  if (raw === "off" || raw === "false") return false;
  return undefined;
}

function readStripeEnv(): StripeEnv | { error: string } {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  const priceBasic = process.env.STRIPE_PRICE_BASIC?.trim() ?? "";
  const pricePro = process.env.STRIPE_PRICE_PRO?.trim() ?? "";
  const pricePower = process.env.STRIPE_PRICE_POWER?.trim() ?? "";
  const priceExecLinuxBasicPro = process.env.STRIPE_PRICE_EXEC_LINUX_BASIC_PRO?.trim() ?? "";
  const priceExecLinuxPower = process.env.STRIPE_PRICE_EXEC_LINUX_POWER?.trim() ?? "";
  if (!secretKey.startsWith("sk_test_")) {
    return { error: "STRIPE_SECRET_KEY must be a test-mode sk_test_… key" };
  }
  if (!priceBasic || !pricePower) {
    return { error: "STRIPE_PRICE_BASIC and STRIPE_PRICE_POWER are required" };
  }
  return {
    secretKey,
    webhookSecret,
    priceBasic,
    pricePro: pricePro || null,
    pricePower,
    priceExecLinuxBasicPro: priceExecLinuxBasicPro || null,
    priceExecLinuxPower: priceExecLinuxPower || null,
  };
}

function priceIdForTier(env: StripeEnv, tier: "basic" | "pro" | "power"): string | { error: string } {
  const fromCatalog = catalogPlan(resolveBillingCatalog(), tier)?.stripePriceId?.trim();
  if (fromCatalog) return fromCatalog;
  if (tier === "basic") return env.priceBasic;
  if (tier === "pro") {
    if (!env.pricePro) return { error: "STRIPE_PRICE_PRO is required for the Builder plan" };
    return env.pricePro;
  }
  return env.pricePower;
}

/** Metered Linux price for Checkout line_items[1] — Personal/Builder share one band. */
function meteredPriceIdForTier(env: StripeEnv, tier: "basic" | "pro" | "power"): string | { error: string } {
  const fromCatalog = catalogPlan(resolveBillingCatalog(), tier)?.stripeMeteredPriceId?.trim();
  if (fromCatalog) return fromCatalog;
  if (tier === "power") {
    if (!env.priceExecLinuxPower) {
      return { error: "STRIPE_PRICE_EXEC_LINUX_POWER is required for Checkout" };
    }
    return env.priceExecLinuxPower;
  }
  if (!env.priceExecLinuxBasicPro) {
    return { error: "STRIPE_PRICE_EXEC_LINUX_BASIC_PRO is required for Checkout" };
  }
  return env.priceExecLinuxBasicPro;
}

function isMeteredExecPriceId(env: StripeEnv, priceId: string | null | undefined): boolean {
  if (!priceId) return false;
  return priceId === env.priceExecLinuxBasicPro || priceId === env.priceExecLinuxPower;
}

function tierForPriceId(env: StripeEnv, priceId: string | null | undefined): SubscriptionTier | null {
  if (!priceId) return null;
  if (priceId === env.priceBasic) return "basic";
  if (env.pricePro && priceId === env.pricePro) return "pro";
  if (priceId === env.pricePower) return "power";
  return null;
}

type ResolvedSubscriptionItems = {
  flatPriceId: string | null;
  flatTier: SubscriptionTier | null;
  meteredItemId: string | null;
};

function resolveSubscriptionItems(env: StripeEnv, items: unknown[]): ResolvedSubscriptionItems {
  let flatPriceId: string | null = null;
  let flatTier: SubscriptionTier | null = null;
  let meteredItemId: string | null = null;
  for (const raw of items) {
    if (!isPlainRecord(raw)) continue;
    const itemId = stringField(raw.id);
    const price = isPlainRecord(raw.price) ? raw.price : null;
    const priceId = price ? stringField(price.id) : null;
    if (!priceId) continue;
    const tier = tierForPriceId(env, priceId);
    if (tier === "basic" || tier === "pro" || tier === "power") {
      flatPriceId = priceId;
      flatTier = tier;
      continue;
    }
    const usageType =
      price && isPlainRecord(price.recurring) ? stringField(price.recurring.usage_type) : null;
    if (isMeteredExecPriceId(env, priceId) || usageType === "metered") {
      meteredItemId = itemId;
    }
  }
  return { flatPriceId, flatTier, meteredItemId };
}

async function stripeForm<T>(
  fetchImpl: HttpFetch,
  secretKey: string,
  method: "GET" | "POST",
  path: string,
  fields?: Record<string, string>,
  opts?: { idempotencyKey?: string },
): Promise<T> {
  const body = fields ? new URLSearchParams(fields).toString() : undefined;
  const response = await fetchImpl(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(opts?.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
    },
    body,
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) {
    const message = json.error?.message ?? `Stripe ${method} ${path} failed (${response.status})`;
    throw new Error(message);
  }
  return json;
}

function parseBillingState(companyId: string, value: Record<string, unknown>): CompanyBillingState {
  const tier = parseSubscriptionTier(value.subscriptionTier);
  return {
    companyId,
    subscriptionTier: tier,
    stripeCustomerId: stringField(value.stripeCustomerId),
    stripeSubscriptionId: stringField(value.stripeSubscriptionId),
    stripePriceId: stringField(value.stripePriceId),
    stripeMeteredItemId: stringField(value.stripeMeteredItemId),
    stripeStatus: stringField(value.stripeStatus),
    trialStartedAt: stringField(value.trialStartedAt),
    trialEndsAt: stringField(value.trialEndsAt),
    trialConsumedAt: stringField(value.trialConsumedAt),
    billingExempt: value.billingExempt === true,
    updatedAt: stringField(value.updatedAt) ?? new Date().toISOString(),
  };
}

export async function readBillingState(ctx: PluginContext, companyId: string): Promise<CompanyBillingState | null> {
  const value = await ctx.state.get({
    scopeKind: "company",
    scopeId: companyId,
    namespace: BILLING_NAMESPACE,
    stateKey: BILLING_STATE_KEY,
  });
  if (!isPlainRecord(value)) return null;
  return parseBillingState(companyId, value);
}

export async function writeBillingState(ctx: PluginContext, state: CompanyBillingState): Promise<void> {
  await ctx.state.set(
    { scopeKind: "company", scopeId: state.companyId, namespace: BILLING_NAMESPACE, stateKey: BILLING_STATE_KEY },
    state,
  );
  if (state.stripeCustomerId) {
    await ctx.state.set(
      {
        scopeKind: "instance",
        namespace: CUSTOMER_INDEX_NAMESPACE,
        stateKey: state.stripeCustomerId,
      },
      { companyId: state.companyId },
    );
  }
}

/** Persist trial billing window for a newly bootstrapped company. */
export async function initializeTrialBillingState(
  ctx: PluginContext,
  companyId: string,
  tier: SubscriptionTier = "trial",
  now: Date = new Date(),
): Promise<CompanyBillingState> {
  const state: CompanyBillingState = {
    companyId,
    subscriptionTier: tier,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    stripeMeteredItemId: null,
    stripeStatus: null,
    trialStartedAt: now.toISOString(),
    trialEndsAt: addDaysIso(now, TRIAL_PERIOD_DAYS),
    trialConsumedAt: null,
    billingExempt: false,
    updatedAt: now.toISOString(),
  };
  await writeBillingState(ctx, state);
  return state;
}

/** Persist unrestricted dogfood billing state (no trial clock, no Stripe). */
export async function initializeExemptBillingState(
  ctx: PluginContext,
  companyId: string,
  now: Date = new Date(),
): Promise<CompanyBillingState> {
  const state: CompanyBillingState = {
    companyId,
    subscriptionTier: EXEMPT_GATE_TIER,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    stripeMeteredItemId: null,
    stripeStatus: null,
    trialStartedAt: null,
    trialEndsAt: null,
    trialConsumedAt: null,
    billingExempt: true,
    updatedAt: now.toISOString(),
  };
  await writeBillingState(ctx, state);
  return state;
}

/**
 * Read back the company's real host compute budget (`budgetMonthlyCents`).
 * Do not treat this as Phantom AI monthly limit — those axes are independent.
 * Best-effort: falls back to 0 rather than throwing, so a transient read
 * failure can never block a billing-status/webhook response.
 */
async function readCurrentCompanyBudgetCents(ctx: PluginContext, companyId: string): Promise<number> {
  try {
    const company = await ctx.companies.get(companyId);
    if (company && Number.isFinite(company.budgetMonthlyCents)) {
      return Math.max(0, Math.floor(company.budgetMonthlyCents));
    }
  } catch {
    // best-effort read only
  }
  return 0;
}

/**
 * Keep identity map + Phantom OU AI allotment consistent for Creator.
 * Host compute cents stay as configured; Phantom AI is always uncapped.
 */
async function refreshExemptAiBudgetUncapped(
  ctx: PluginContext,
  companyId: string,
  updateIdentityMap: IdentityMapUpdater,
): Promise<void> {
  const companyBudgetMonthlyCents = await readCurrentCompanyBudgetCents(ctx, companyId);
  await updateIdentityMap(ctx, companyId, {
    subscriptionTier: EXEMPT_GATE_TIER,
    companyBudgetMonthlyCents,
    aiMonthlyLimitUsd: EXEMPT_BUDGETS.aiMonthlyLimitUsd,
  });
  // Do not write companyBudgetMonthlyCents back to the host: the value is
  // unchanged. Always re-push null so a racey finite trial seed cannot stick.
  void syncOuBudgetBestEffort(ctx, companyId, EXEMPT_BUDGETS.aiMonthlyLimitUsd);
}

/**
 * If actor matches host allowlist, stamp billingExempt (bypass Stripe/
 * charging). Does NOT touch the company's configured host compute budget —
 * exempt means "do not charge" + uncapped Phantom AI, not "reset host
 * budget_policies". Idempotent; returns the (possibly updated) state.
 */
export async function ensureBillingExemptIfAllowed(
  ctx: PluginContext,
  companyId: string,
  opts: { email?: string | null; subjectId?: string | null },
  updateIdentityMap: IdentityMapUpdater,
): Promise<CompanyBillingState> {
  let state = await readBillingState(ctx, companyId);
  if (!isActorBillingExempt(opts)) {
    if (!state) {
      state = await initializeTrialBillingState(ctx, companyId, "trial");
    }
    return state;
  }

  if (!(state?.billingExempt && state.subscriptionTier === EXEMPT_GATE_TIER)) {
    state = await initializeExemptBillingState(ctx, companyId);
  }

  await refreshExemptAiBudgetUncapped(ctx, companyId, updateIdentityMap);
  return state;
}

async function companyIdForCustomer(ctx: PluginContext, customerId: string): Promise<string | null> {
  const value = await ctx.state.get({
    scopeKind: "instance",
    namespace: CUSTOMER_INDEX_NAMESPACE,
    stateKey: customerId,
  });
  return isPlainRecord(value) ? stringField(value.companyId) : null;
}

export type IdentityMapUpdater = (
  ctx: PluginContext,
  companyId: string,
  patch: {
    subscriptionTier: SubscriptionTier;
    companyBudgetMonthlyCents: number;
    aiMonthlyLimitUsd: number | null;
  },
) => Promise<void>;

function isPhantomConfigReady(
  config: PhantomPluginConfig | null | undefined,
): config is Required<Pick<PhantomPluginConfig, "phantomApiUrl" | "applicationClientId" | "applicationClientSecret">> {
  return Boolean(
    config?.phantomApiUrl?.trim()
      && config?.applicationClientId?.trim()
      && config?.applicationClientSecret?.trim(),
  );
}

/**
 * Best-effort Phantom OU budget-policy sync (aiMonthlyLimitUsd).
 * Mirrors host phantom-trial-budget-sync.ts but takes an explicit USD cap
 * so paid tiers push $10/$50 rather than remaining trial balance.
 */
export async function syncOuBudgetBestEffort(
  ctx: PluginContext,
  companyId: string,
  aiMonthlyLimitUsd: number | null,
): Promise<void> {
  try {
    const config = (await ctx.config.get()) as PhantomPluginConfig | null;
    if (!isPhantomConfigReady(config)) {
      ctx.logger.debug("Phantom OU budget sync skipped: plugin config incomplete", { companyId });
      return;
    }
    const baseUrl = config.phantomApiUrl.replace(/\/+$/, "");
    const authResp = await ctx.http.fetch(`${baseUrl}/v1/auth/application/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientId: config.applicationClientId,
        clientSecret: config.applicationClientSecret,
      }),
    });
    if (!authResp.ok) {
      ctx.logger.warn("Phantom OU budget sync auth failed", { companyId, status: authResp.status });
      return;
    }
    const authBody = (await authResp.json()) as { accessToken?: unknown };
    const token = typeof authBody.accessToken === "string" ? authBody.accessToken.trim() : "";
    if (!token) {
      ctx.logger.warn("Phantom OU budget sync auth returned no token", { companyId });
      return;
    }

    let tenantName: string | undefined;
    try {
      const company = await ctx.companies.get(companyId);
      tenantName = company?.name?.trim() || undefined;
    } catch {
      tenantName = undefined;
    }

    const resp = await ctx.http.fetch(`${baseUrl}/v1/internal/application-tenant-ous/budget-policy`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Phantom-Source": "paperclip-plugin-billing-tier-sync",
      },
      body: JSON.stringify({
        applicationId: config.applicationClientId,
        tenantId: companyId,
        tenantName,
        aiMonthlyLimitUsd,
      }),
    });
    if (!resp.ok) {
      ctx.logger.warn("Phantom OU budget sync PUT failed", { companyId, status: resp.status });
      return;
    }
    ctx.logger.info("Synced Phantom OU budget", { companyId, aiMonthlyLimitUsd });
  } catch (err) {
    ctx.logger.warn("Phantom OU budget sync error", {
      companyId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function syncCompanyBudgetMonthlyCents(
  ctx: PluginContext,
  companyId: string,
  budgetMonthlyCents: number,
): Promise<void> {
  try {
    await ctx.companies.update({ companyId, budgetMonthlyCents });
  } catch (err) {
    ctx.logger.warn("Failed to update company budgetMonthlyCents", {
      companyId,
      budgetMonthlyCents,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export type ApplyTierStripe = {
  customerId?: string | null;
  subscriptionId?: string | null;
  priceId?: string | null;
  meteredItemId?: string | null;
  status?: string | null;
  trialEnd?: number | null;
  trialStart?: number | null;
  markTrialConsumed?: boolean;
};

export async function applyTier(
  ctx: PluginContext,
  companyId: string,
  tier: SubscriptionTier,
  stripe: ApplyTierStripe,
  updateIdentityMap: IdentityMapUpdater,
): Promise<CompanyBillingState> {
  const paidPlan =
    tier === "basic" || tier === "pro" || tier === "power"
      ? catalogPlan(resolveBillingCatalog(), tier as CatalogPlanId)
      : null;
  const budget = paidPlan?.budgets ?? TIER_BUDGETS[tier];
  const prev = await readBillingState(ctx, companyId);
  const nowIso = new Date().toISOString();
  const stripeStatus = stripe.status !== undefined ? (stripe.status ?? null) : (prev?.stripeStatus ?? null);
  const trialEndsFromStripe = unixSecondsToIso(stripe.trialEnd ?? undefined);
  const trialStartsFromStripe = unixSecondsToIso(stripe.trialStart ?? undefined);

  let trialEndsAt = prev?.trialEndsAt ?? null;
  let trialStartedAt = prev?.trialStartedAt ?? null;
  if (stripeStatus === "trialing" && trialEndsFromStripe) {
    trialEndsAt = trialEndsFromStripe;
    if (trialStartsFromStripe) trialStartedAt = trialStartsFromStripe;
  } else if (stripeStatus === "active" && tier !== "trial") {
    // Paid period after Stripe trial: keep historical trialEndsAt for audit;
    // product period is the paid tier window (client derives from budgets).
  } else if (tier === "trial" && !trialEndsAt) {
    trialStartedAt = trialStartedAt ?? nowIso;
    trialEndsAt = addDaysIso(new Date(), TRIAL_PERIOD_DAYS);
  }

  const markConsumed =
    Boolean(stripe.markTrialConsumed)
    || stripeStatus === "trialing"
    || (tier !== "trial" && Boolean(stripe.subscriptionId));

  // Env-exempt companies stay unbilled even if a stale Stripe event arrives.
  // Exempt must never overwrite the company's host compute budget
  // (budget_policies) on a refresh — but Phantom AI must stay uncapped
  // (null), never mapped from host cents/100.
  if (prev?.billingExempt) {
    const kept: CompanyBillingState = {
      ...prev,
      updatedAt: nowIso,
      billingExempt: true,
      subscriptionTier: EXEMPT_GATE_TIER,
      trialStartedAt: null,
      trialEndsAt: null,
    };
    await writeBillingState(ctx, kept);
    await refreshExemptAiBudgetUncapped(ctx, companyId, updateIdentityMap);
    return kept;
  }

  const next: CompanyBillingState = {
    companyId,
    subscriptionTier: tier,
    stripeCustomerId: stripe.customerId !== undefined ? (stripe.customerId ?? null) : (prev?.stripeCustomerId ?? null),
    stripeSubscriptionId:
      stripe.subscriptionId !== undefined ? (stripe.subscriptionId ?? null) : (prev?.stripeSubscriptionId ?? null),
    stripePriceId: stripe.priceId !== undefined ? (stripe.priceId ?? null) : (prev?.stripePriceId ?? null),
    stripeMeteredItemId:
      stripe.meteredItemId !== undefined
        ? (stripe.meteredItemId ?? null)
        : (prev?.stripeMeteredItemId ?? null),
    stripeStatus,
    trialStartedAt,
    trialEndsAt,
    trialConsumedAt: markConsumed ? (prev?.trialConsumedAt ?? nowIso) : (prev?.trialConsumedAt ?? null),
    billingExempt: false,
    updatedAt: nowIso,
  };
  await writeBillingState(ctx, next);
  await updateIdentityMap(ctx, companyId, {
    subscriptionTier: tier,
    companyBudgetMonthlyCents: budget.companyBudgetMonthlyCents,
    aiMonthlyLimitUsd: budget.aiMonthlyLimitUsd,
  });
  await syncCompanyBudgetMonthlyCents(ctx, companyId, budget.companyBudgetMonthlyCents);
  void syncOuBudgetBestEffort(ctx, companyId, budget.aiMonthlyLimitUsd);
  return next;
}

function headerValue(headers: Record<string, string | string[]>, name: string): string | null {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.length > 0) return raw[0] ?? null;
  return null;
}

/** Verify Stripe-Signature (v1) against raw body. */
export function verifyStripeWebhookSignature(rawBody: string, signatureHeader: string, secret: string): boolean {
  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of parts) {
    const [k, v] = part.split("=");
    if (k === "t") timestamp = v ?? "";
    if (k === "v1" && v) signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return false;
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(ageSec) || ageSec > 60 * 5) return false;

  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  return signatures.some((sig) => {
    const got = Buffer.from(sig, "utf8");
    return got.length === expectedBuf.length && timingSafeEqual(got, expectedBuf);
  });
}

async function billingStatusBody(
  ctx: PluginContext,
  companyId: string,
  state: CompanyBillingState | null,
) {
  const exempt = state?.billingExempt === true;
  const tier = exempt ? EXEMPT_GATE_TIER : (state?.subscriptionTier ?? "trial");
  // Exempt: host compute budget stays whatever is configured; Phantom AI is
  // always reported uncapped (null). Paid/trial tiers use catalog TIER_BUDGETS.
  const companyBudgetMonthlyCents = exempt
    ? await readCurrentCompanyBudgetCents(ctx, companyId)
    : TIER_BUDGETS[tier].companyBudgetMonthlyCents;
  const aiMonthlyLimitUsd = exempt
    ? EXEMPT_BUDGETS.aiMonthlyLimitUsd
    : TIER_BUDGETS[tier].aiMonthlyLimitUsd;
  return {
    companyId,
    subscriptionTier: tier,
    companyBudgetMonthlyCents,
    aiMonthlyLimitUsd,
    billingExempt: exempt,
    stripeCustomerId: state?.stripeCustomerId ?? null,
    stripeSubscriptionId: state?.stripeSubscriptionId ?? null,
    hasStripeCustomer: Boolean(state?.stripeCustomerId),
    stripeStatus: exempt ? null : (state?.stripeStatus ?? null),
    trialStartedAt: exempt ? null : (state?.trialStartedAt ?? null),
    trialEndsAt: exempt ? null : (state?.trialEndsAt ?? null),
    trialConsumedAt: exempt ? null : (state?.trialConsumedAt ?? null),
    /** Phase 4 — create-share (invite) capability; accept stays ungated. */
    capabilities: {
      createSharedProject: hasCollaborationCapability(
        exempt
          ? { subscriptionTier: EXEMPT_GATE_TIER, stripeStatus: null, trialEndsAt: null, billingExempt: true }
          : state ?? { subscriptionTier: "trial", stripeStatus: null, trialEndsAt: null, billingExempt: false },
      ),
      enhancedMemory: hasEnhancedMemoryCapability(
        exempt
          ? { subscriptionTier: EXEMPT_GATE_TIER, stripeStatus: null, trialEndsAt: null, billingExempt: true }
          : state ?? { subscriptionTier: "trial", stripeStatus: null, trialEndsAt: null, billingExempt: false },
      ),
    },
    updatedAt: state?.updatedAt ?? null,
  };
}

function actorEmailFromInput(input: PluginApiRequestInput): string | null {
  return stringField(input.actor.email);
}

function subjectIdFromInput(input: PluginApiRequestInput): string | null {
  const body = isPlainRecord(input.body) ? input.body : {};
  const query = input.query ?? {};
  return (
    stringField(body.subjectId)
    ?? stringField(typeof query.subjectId === "string" ? query.subjectId : null)
  );
}

export async function handleBillingStatus(
  ctx: PluginContext,
  input: PluginApiRequestInput,
  updateIdentityMap: IdentityMapUpdater,
): Promise<PluginApiResponse> {
  const state = await ensureBillingExemptIfAllowed(
    ctx,
    input.companyId,
    { email: actorEmailFromInput(input), subjectId: subjectIdFromInput(input) },
    updateIdentityMap,
  );
  return { body: await billingStatusBody(ctx, input.companyId, state) };
}

/** Company-agnostic Subscription catalog (labels, prices, bullets, Stripe price ids). */
export async function handleBillingCatalog(
  _ctx: PluginContext,
  _input: PluginApiRequestInput,
): Promise<PluginApiResponse> {
  return { body: resolveBillingCatalog() };
}

function exemptLocalPlanResponse(tier: SubscriptionTier = EXEMPT_GATE_TIER): PluginApiResponse {
  return {
    body: {
      mode: "local",
      tier,
      url: null,
      reason: "billing_exempt",
      billingExempt: true,
    },
  };
}

export async function handleBillingCheckout(
  ctx: PluginContext,
  input: PluginApiRequestInput,
): Promise<PluginApiResponse> {
  const existing = await readBillingState(ctx, input.companyId);
  if (
    existing?.billingExempt
    || isActorBillingExempt({ email: actorEmailFromInput(input), subjectId: subjectIdFromInput(input) })
  ) {
    return exemptLocalPlanResponse();
  }

  const env = readStripeEnv();
  if ("error" in env) return { status: 503, body: { error: env.error } };

  const body = isPlainRecord(input.body) ? input.body : {};
  const tier = parseSubscriptionTier(body.tier);
  if (tier !== "basic" && tier !== "pro" && tier !== "power") {
    return { status: 400, body: { error: "tier must be basic, pro, or power" } };
  }
  const successUrl = stringField(body.successUrl);
  const cancelUrl = stringField(body.cancelUrl);
  if (!successUrl || !cancelUrl) {
    return { status: 400, body: { error: "successUrl and cancelUrl are required" } };
  }

  const state = existing;
  const priceId = priceIdForTier(env, tier);
  if (typeof priceId === "object") {
    return { status: 503, body: { error: priceId.error } };
  }
  const meteredPriceId = meteredPriceIdForTier(env, tier);
  if (typeof meteredPriceId === "object") {
    return { status: 503, body: { error: meteredPriceId.error } };
  }
  const grantTrial = shouldGrantStripeTrial(state);
  const fields: Record<string, string> = {
    mode: "subscription",
    success_url: successUrl,
    cancel_url: cancelUrl,
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    // Metered Linux execution — no quantity on Checkout; usage_records later.
    "line_items[1][price]": meteredPriceId,
    client_reference_id: input.companyId,
    "metadata[companyId]": input.companyId,
    "metadata[proxyTier]": tier,
    "subscription_data[metadata][companyId]": input.companyId,
    "subscription_data[metadata][proxyTier]": tier,
  };
  if (grantTrial) {
    fields["subscription_data[trial_period_days]"] = String(TRIAL_PERIOD_DAYS);
  }
  const promotionCode = stringField(body.promotionCode);
  let attachedPromo = false;
  if (promotionCode) {
    try {
      const listed = await stripeForm<{ data?: Array<{ id?: string; active?: boolean }> }>(
        ctx.http.fetch,
        env.secretKey,
        "GET",
        `/promotion_codes?code=${encodeURIComponent(promotionCode)}&active=true&limit=1`,
      );
      const promoId = listed.data?.[0]?.id;
      if (promoId) {
        fields["discounts[0][promotion_code]"] = promoId;
        attachedPromo = true;
      }
    } catch {
      // Fall through to Checkout's coupon field.
    }
  }
  if (!attachedPromo) {
    fields.allow_promotion_codes = "true";
  }
  if (state?.stripeCustomerId) {
    fields.customer = state.stripeCustomerId;
  } else {
    const company = await ctx.companies.get(input.companyId);
    const email = stringField(body.customerEmail);
    if (email) fields.customer_email = email;
    if (company?.name) fields["metadata[companyName]"] = company.name;
  }

  try {
    const session = await stripeForm<{ id: string; url: string | null }>(
      ctx.http.fetch,
      env.secretKey,
      "POST",
      "/checkout/sessions",
      fields,
    );
    if (!session.url) {
      return { status: 502, body: { error: "Stripe Checkout session did not return a URL" } };
    }
    return {
      body: {
        url: session.url,
        sessionId: session.id,
        mode: "checkout",
        tier,
        trialPeriodDays: grantTrial ? TRIAL_PERIOD_DAYS : 0,
      },
    };
  } catch (err) {
    return { status: 502, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export async function handleBillingPortal(
  ctx: PluginContext,
  input: PluginApiRequestInput,
): Promise<PluginApiResponse> {
  const existing = await readBillingState(ctx, input.companyId);
  if (
    existing?.billingExempt
    || isActorBillingExempt({ email: actorEmailFromInput(input), subjectId: subjectIdFromInput(input) })
  ) {
    return exemptLocalPlanResponse();
  }

  const env = readStripeEnv();
  if ("error" in env) return { status: 503, body: { error: env.error } };

  const body = isPlainRecord(input.body) ? input.body : {};
  const returnUrl = stringField(body.returnUrl);
  if (!returnUrl) return { status: 400, body: { error: "returnUrl is required" } };

  const state = existing;
  if (!state?.stripeCustomerId) {
    return { status: 400, body: { error: "No Stripe customer for this company — start with Checkout first" } };
  }

  try {
    const session = await stripeForm<{ id: string; url: string }>(
      ctx.http.fetch,
      env.secretKey,
      "POST",
      "/billing_portal/sessions",
      {
        customer: state.stripeCustomerId,
        return_url: returnUrl,
      },
    );
    return {
      body: {
        url: session.url,
        sessionId: session.id,
        mode: "portal",
      },
    };
  } catch (err) {
    return { status: 502, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

/**
 * Decide Checkout vs Portal for a requested tier change.
 * Trial → paid: Checkout. Already has customer: Portal (manage/switch/cancel).
 */
export async function handleBillingChangePlan(
  ctx: PluginContext,
  input: PluginApiRequestInput,
): Promise<PluginApiResponse> {
  const body = isPlainRecord(input.body) ? input.body : {};
  const tier = parseSubscriptionTier(body.tier);
  const state = await readBillingState(ctx, input.companyId);

  if (
    state?.billingExempt
    || isActorBillingExempt({ email: actorEmailFromInput(input), subjectId: subjectIdFromInput(input) })
  ) {
    return exemptLocalPlanResponse(EXEMPT_GATE_TIER);
  }

  if (tier === "trial") {
    if (!state?.stripeCustomerId) {
      return {
        body: {
          mode: "local",
          tier: "trial",
          url: null,
          reason: "no_stripe_customer",
        },
      };
    }
    return handleBillingPortal(ctx, input);
  }

  if (state?.stripeCustomerId && state.subscriptionTier !== "trial" && state.stripeStatus !== "trialing") {
    return handleBillingPortal(ctx, input);
  }

  return handleBillingCheckout(ctx, {
    ...input,
    body: { ...body, tier },
  });
}

function paidTierFromMeta(metaTier: SubscriptionTier): "basic" | "pro" | "power" {
  if (metaTier === "power") return "power";
  if (metaTier === "pro") return "pro";
  return "basic";
}

export async function handleStripeWebhook(
  ctx: PluginContext,
  input: PluginWebhookInput,
  updateIdentityMap: IdentityMapUpdater,
): Promise<void> {
  if (input.endpointKey !== STRIPE_WEBHOOK_ENDPOINT_KEY) {
    throw new Error(`Unsupported webhook endpoint "${input.endpointKey}"`);
  }

  const env = readStripeEnv();
  if ("error" in env) {
    ctx.logger.error("Stripe webhook rejected: env not configured", { err: env.error });
    throw new Error(env.error);
  }
  if (!env.webhookSecret.startsWith("whsec_")) {
    throw new Error("STRIPE_WEBHOOK_SECRET must be a whsec_… signing secret");
  }

  const signature = headerValue(input.headers, "stripe-signature");
  if (!signature || !verifyStripeWebhookSignature(input.rawBody, signature, env.webhookSecret)) {
    throw new Error("Invalid Stripe webhook signature");
  }

  const event = isPlainRecord(input.parsedBody) ? input.parsedBody : null;
  if (!event) throw new Error("Stripe webhook body was not JSON");
  const type = stringField(event.type);
  const dataObject = isPlainRecord(event.data) && isPlainRecord(event.data.object) ? event.data.object : null;
  if (!type || !dataObject) throw new Error("Stripe webhook missing type/data.object");

  if (type === "checkout.session.completed") {
    const companyId =
      stringField(dataObject.client_reference_id)
      ?? (isPlainRecord(dataObject.metadata) ? stringField(dataObject.metadata.companyId) : null);
    if (!companyId) {
      ctx.logger.warn("checkout.session.completed missing companyId", { sessionId: dataObject.id });
      return;
    }
    const metaTier =
      isPlainRecord(dataObject.metadata) ? parseSubscriptionTier(dataObject.metadata.proxyTier) : "trial";
    const paid = paidTierFromMeta(metaTier === "trial" ? "basic" : metaTier);
    const customerId = stringField(dataObject.customer);
    const subscriptionId = stringField(dataObject.subscription);
    // Checkout may complete while subscription is still trialing — fetch status + items.
    let stripeStatus: string | null = "active";
    let trialEnd: number | null = null;
    let trialStart: number | null = null;
    let meteredItemId: string | null = null;
    let priceIdFromSub: string | null = null;
    if (subscriptionId) {
      try {
        const sub = await stripeForm<{
          status?: string;
          trial_end?: number | null;
          trial_start?: number | null;
          items?: { data?: unknown[] };
        }>(
          ctx.http.fetch,
          env.secretKey,
          "GET",
          `/subscriptions/${subscriptionId}?expand[]=items.data.price`,
        );
        stripeStatus = stringField(sub.status) ?? "active";
        trialEnd = numberField(sub.trial_end);
        trialStart = numberField(sub.trial_start);
        const resolved = resolveSubscriptionItems(
          env,
          Array.isArray(sub.items?.data) ? sub.items.data : [],
        );
        meteredItemId = resolved.meteredItemId;
        priceIdFromSub = resolved.flatPriceId;
      } catch (err) {
        ctx.logger.warn("Could not fetch subscription after checkout", {
          subscriptionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const priceId = priceIdFromSub ?? priceIdForTier(env, paid);
    if (typeof priceId === "object") {
      ctx.logger.error("checkout.session.completed missing Stripe price", {
        companyId,
        tier: paid,
        err: priceId.error,
      });
      throw new Error(priceId.error);
    }
    await applyTier(
      ctx,
      companyId,
      paid,
      {
        customerId,
        subscriptionId,
        priceId,
        meteredItemId,
        status: stripeStatus,
        trialEnd,
        trialStart,
        markTrialConsumed: true,
      },
      updateIdentityMap,
    );
    ctx.logger.info("Applied Stripe checkout.session.completed", {
      companyId,
      tier: paid,
      stripeStatus,
      meteredItemId,
    });
    return;
  }

  if (type === "customer.subscription.updated" || type === "customer.subscription.created") {
    const companyId = isPlainRecord(dataObject.metadata) ? stringField(dataObject.metadata.companyId) : null;
    const customerId = stringField(dataObject.customer);
    const subscriptionId = stringField(dataObject.id);
    const status = stringField(dataObject.status);
    const trialEnd = numberField(dataObject.trial_end);
    const trialStart = numberField(dataObject.trial_start);
    const items = isPlainRecord(dataObject.items) && Array.isArray(dataObject.items.data)
      ? dataObject.items.data
      : [];
    const resolvedItems = resolveSubscriptionItems(env, items);
    const priceId = resolvedItems.flatPriceId;
    const meteredItemId = resolvedItems.meteredItemId;
    const tierFromPrice = resolvedItems.flatTier;
    const tierFromMeta =
      isPlainRecord(dataObject.metadata) ? parseSubscriptionTier(dataObject.metadata.proxyTier) : null;

    const canceled =
      status === "canceled" || status === "unpaid" || status === "incomplete_expired";
    // trialing / active / past_due: keep the selected paid tier for product features
    const paidTier: "basic" | "pro" | "power" =
      tierFromPrice === "pro" || tierFromPrice === "power" || tierFromPrice === "basic"
        ? tierFromPrice
        : tierFromMeta === "pro" || tierFromMeta === "power" || tierFromMeta === "basic"
          ? tierFromMeta
          : "basic";
    const tier: SubscriptionTier = canceled ? "trial" : paidTier;

    let resolvedCompanyId = companyId;
    if (!resolvedCompanyId && customerId) {
      resolvedCompanyId = await companyIdForCustomer(ctx, customerId);
    }
    if (!resolvedCompanyId) {
      ctx.logger.warn("subscription event missing companyId", { subscriptionId, customerId });
      return;
    }

    await applyTier(
      ctx,
      resolvedCompanyId,
      tier,
      {
        customerId,
        subscriptionId: canceled ? null : subscriptionId,
        priceId: canceled ? null : priceId,
        meteredItemId: canceled ? null : meteredItemId,
        status,
        trialEnd,
        trialStart,
        markTrialConsumed: !canceled,
      },
      updateIdentityMap,
    );
    ctx.logger.info("Applied Stripe subscription event", {
      companyId: resolvedCompanyId,
      tier,
      status,
      meteredItemId: canceled ? null : meteredItemId,
    });
    return;
  }

  if (type === "customer.subscription.deleted") {
    const companyIdFromMeta = isPlainRecord(dataObject.metadata) ? stringField(dataObject.metadata.companyId) : null;
    const customerId = stringField(dataObject.customer);
    const companyId =
      companyIdFromMeta
      ?? (customerId ? await companyIdForCustomer(ctx, customerId) : null);
    if (!companyId) {
      ctx.logger.warn("subscription.deleted missing companyId", { subscriptionId: dataObject.id });
      return;
    }
    await applyTier(
      ctx,
      companyId,
      "trial",
      {
        customerId,
        subscriptionId: null,
        priceId: null,
        meteredItemId: null,
        status: "canceled",
      },
      updateIdentityMap,
    );
    ctx.logger.info("Stripe subscription deleted → trial", { companyId });
  }
}
