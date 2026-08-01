/**
 * Post Stripe usage_records for Linux execution minutes after finance_events ingest.
 *
 * Phantom owns runtime truth (ledger → finance_events). This host module reads
 * Proxy billing state (plugin_state) and posts classic subscription-item usage
 * with Idempotency-Key fe_{financeEventId}. Never blocks heartbeat on Stripe.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { pluginState, plugins } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import {
  PROXY_BILLING_NAMESPACE,
  PROXY_BILLING_STATE_KEY,
  PROXY_PLUGIN_KEY,
} from "./proxy-collaboration-gate.js";

const CANCELED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

export type CreatedFinanceEventForUsage = {
  id: string;
  quantity: number | null;
  unit: string | null;
};

type BillingUsageState = {
  subscriptionTier: string | null;
  stripeStatus: string | null;
  stripeMeteredItemId: string | null;
  billingExempt: boolean;
};

/** ceil(seconds/60), min 1 when seconds > 0. */
export function billableMinutesFromRuntimeSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.max(1, Math.ceil(seconds / 60));
}

function parseBillingUsageValue(value: unknown): BillingUsageState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    subscriptionTier: typeof row.subscriptionTier === "string" ? row.subscriptionTier : null,
    stripeStatus: typeof row.stripeStatus === "string" ? row.stripeStatus : null,
    stripeMeteredItemId:
      typeof row.stripeMeteredItemId === "string" && row.stripeMeteredItemId.trim().length > 0
        ? row.stripeMeteredItemId.trim()
        : null,
    billingExempt: row.billingExempt === true,
  };
}

export async function readProxyBillingUsageState(
  db: Db,
  companyId: string,
): Promise<BillingUsageState | null> {
  const plugin = await db
    .select({ id: plugins.id })
    .from(plugins)
    .where(eq(plugins.pluginKey, PROXY_PLUGIN_KEY))
    .then((rows) => rows[0] ?? null);
  if (!plugin) return null;

  const row = await db
    .select({ valueJson: pluginState.valueJson })
    .from(pluginState)
    .where(
      and(
        eq(pluginState.pluginId, plugin.id),
        eq(pluginState.scopeKind, "company"),
        eq(pluginState.scopeId, companyId),
        eq(pluginState.namespace, PROXY_BILLING_NAMESPACE),
        eq(pluginState.stateKey, PROXY_BILLING_STATE_KEY),
      ),
    )
    .then((rows) => rows[0] ?? null);

  if (!row) return null;
  return parseBillingUsageValue(row.valueJson);
}

export function shouldReportStripeExecutionUsage(state: BillingUsageState | null): boolean {
  if (!state) return false;
  if (state.billingExempt) return false;
  if (!state.stripeMeteredItemId) return false;
  if (state.subscriptionTier === "trial") return false;
  if (state.stripeStatus === "trialing") return false;
  if (state.stripeStatus && CANCELED_STATUSES.has(state.stripeStatus)) return false;
  return true;
}

async function postStripeUsageRecord(opts: {
  secretKey: string;
  subscriptionItemId: string;
  quantityMinutes: number;
  idempotencyKey: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    quantity: String(opts.quantityMinutes),
    timestamp: String(Math.floor(Date.now() / 1000)),
    action: "increment",
  }).toString();
  const response = await fetchImpl(
    `https://api.stripe.com/v1/subscription_items/${encodeURIComponent(opts.subscriptionItemId)}/usage_records`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": opts.idempotencyKey,
      },
      body,
    },
  );
  if (!response.ok) {
    const json = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    const message = json?.error?.message ?? `Stripe usage_records failed (${response.status})`;
    throw new Error(message);
  }
}

/**
 * Fire-and-forget safe: logs and returns; never throws to callers that await.
 * Prefer calling with `void …catch` from heartbeat so Stripe never fails a run.
 */
export async function reportStripeExecutionUsageForFinanceEvents(
  db: Db,
  companyId: string,
  events: CreatedFinanceEventForUsage[],
  opts?: { fetchImpl?: typeof fetch; secretKey?: string },
): Promise<{ posted: number; skipped: number; failed: number }> {
  const candidates = events.filter(
    (e) => e.unit === "runtime_seconds" && typeof e.quantity === "number" && e.quantity > 0,
  );
  if (candidates.length === 0) {
    return { posted: 0, skipped: 0, failed: 0 };
  }

  const billing = await readProxyBillingUsageState(db, companyId);
  if (!shouldReportStripeExecutionUsage(billing) || !billing?.stripeMeteredItemId) {
    logger.debug(
      {
        companyId,
        candidates: candidates.length,
        hasMeteredItem: Boolean(billing?.stripeMeteredItemId),
        tier: billing?.subscriptionTier,
        status: billing?.stripeStatus,
        exempt: billing?.billingExempt,
      },
      "stripe execution usage skipped",
    );
    return { posted: 0, skipped: candidates.length, failed: 0 };
  }

  const secretKey = (opts?.secretKey ?? process.env.STRIPE_SECRET_KEY)?.trim() ?? "";
  if (!secretKey.startsWith("sk_")) {
    logger.warn({ companyId }, "stripe execution usage skipped: STRIPE_SECRET_KEY missing");
    return { posted: 0, skipped: candidates.length, failed: 0 };
  }

  let posted = 0;
  let failed = 0;
  for (const event of candidates) {
    const minutes = billableMinutesFromRuntimeSeconds(event.quantity!);
    if (minutes <= 0) {
      continue;
    }
    const idempotencyKey = `fe_${event.id}`;
    try {
      await postStripeUsageRecord({
        secretKey,
        subscriptionItemId: billing.stripeMeteredItemId,
        quantityMinutes: minutes,
        idempotencyKey,
        fetchImpl: opts?.fetchImpl,
      });
      posted += 1;
      logger.info(
        {
          companyId,
          financeEventId: event.id,
          quantityMinutes: minutes,
          subscriptionItemId: billing.stripeMeteredItemId,
        },
        "stripe execution usage posted",
      );
    } catch (err) {
      failed += 1;
      logger.warn(
        {
          companyId,
          financeEventId: event.id,
          quantityMinutes: minutes,
          err: err instanceof Error ? err.message : String(err),
        },
        "stripe execution usage post failed",
      );
    }
  }

  return { posted, skipped: 0, failed };
}
