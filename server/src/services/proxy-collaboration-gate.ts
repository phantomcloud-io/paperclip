/**
 * Phase 4 — Collaboration tier gate for create-share (project grant invite).
 *
 * Product lock (proxy-mobile docs/SHARED_PROJECTS.md):
 * - Personal may accept invites; only creating a share requires Collaboration.
 * - Trial includes Collaboration ("7 days of full access") while the trial window is open.
 * - Creator / billingExempt always passes.
 *
 * Billing state lives in phantom plugin `plugin_state` (proxy.billing / subscription).
 * Missing plugin or missing row → treat as active trial (allow) so grant tests and
 * pre-billing dogfood keep working; bootstrap always writes real state in product paths.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { pluginState, plugins } from "@paperclipai/db";
import { HttpError } from "../errors.js";

export const PROXY_PLUGIN_KEY = "phantomagent.plugin-paperclip";
export const PROXY_BILLING_NAMESPACE = "proxy.billing";
export const PROXY_BILLING_STATE_KEY = "subscription";

/** Stable code for Proxy clients — surface Upgrade CTA, never say Paperclip. */
export const COLLABORATION_REQUIRED_CODE = "collaboration_required";

export const COLLABORATION_REQUIRED_MESSAGE =
  "Sharing projects requires Builder or Operator. Upgrade to invite others.";

/** Stable code when Enhanced Memory (LLM wiki) is denied — matches Proxy mobile. */
export const ENHANCED_MEMORY_REQUIRED_CODE = "enhanced_memory_required";

export const ENHANCED_MEMORY_REQUIRED_MESSAGE =
  "Enhanced Memory requires Pro or Power User. Upgrade to connect a knowledge wiki.";

export type ProxyBillingGateInput = {
  subscriptionTier?: string | null;
  stripeStatus?: string | null;
  trialEndsAt?: string | null;
  billingExempt?: boolean | null;
};

const CANCELED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

/**
 * True when the company may create a shared project / invite a collaborator.
 * Accepting an invite is never gated by this helper.
 */
export function hasCollaborationCapability(
  input: ProxyBillingGateInput | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!input) return true; // no billing row yet → treat as trial (allow)
  if (input.billingExempt === true) return true;

  const status = typeof input.stripeStatus === "string" ? input.stripeStatus : null;
  if (status && CANCELED_STATUSES.has(status)) return false;

  const tier = typeof input.subscriptionTier === "string" ? input.subscriptionTier : null;
  if (tier === "pro" || tier === "power") return true;

  const onTrial = tier === "trial" || status === "trialing";
  if (!onTrial) return false;

  const endsAt = typeof input.trialEndsAt === "string" ? input.trialEndsAt : null;
  if (endsAt) {
    const endMs = Date.parse(endsAt);
    if (Number.isFinite(endMs) && endMs <= now.getTime()) return false;
  }
  return true;
}

/**
 * True when the company may enable Enhanced Memory (LLM wiki / company knowledge).
 * Matches Proxy mobile `hasEntitlement(..., "enhanced_memory")`:
 * billingExempt, active trial preview, Pro, or Power User — not Basic or expired trial.
 */
export function hasEnhancedMemoryCapability(
  input: ProxyBillingGateInput | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!input) return true;
  if (input.billingExempt === true) return true;

  const status = typeof input.stripeStatus === "string" ? input.stripeStatus : null;
  if (status && CANCELED_STATUSES.has(status)) return false;

  const tier = typeof input.subscriptionTier === "string" ? input.subscriptionTier : null;
  if (tier === "pro" || tier === "power") return true;

  const onTrial = tier === "trial" || status === "trialing";
  if (!onTrial) return false;

  const endsAt = typeof input.trialEndsAt === "string" ? input.trialEndsAt : null;
  if (endsAt) {
    const endMs = Date.parse(endsAt);
    if (Number.isFinite(endMs) && endMs <= now.getTime()) return false;
  }
  return true;
}

function parseBillingGateValue(value: unknown): ProxyBillingGateInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    subscriptionTier: typeof row.subscriptionTier === "string" ? row.subscriptionTier : null,
    stripeStatus: typeof row.stripeStatus === "string" ? row.stripeStatus : null,
    trialEndsAt: typeof row.trialEndsAt === "string" ? row.trialEndsAt : null,
    billingExempt: row.billingExempt === true,
  };
}

/** Read Proxy billing gate fields from plugin_state for a company. */
export async function readProxyBillingGateState(
  db: Db,
  companyId: string,
): Promise<ProxyBillingGateInput | null> {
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
  return parseBillingGateValue(row.valueJson);
}

/**
 * Deny create-share when the owner company lacks Collaboration.
 * Does not gate accept / leave / revoke.
 */
export async function assertCanCreateSharedProject(db: Db, ownerCompanyId: string): Promise<void> {
  const state = await readProxyBillingGateState(db, ownerCompanyId);
  if (hasCollaborationCapability(state)) return;
  throw new HttpError(403, COLLABORATION_REQUIRED_MESSAGE, {
    code: COLLABORATION_REQUIRED_CODE,
  });
}

/** Deny enabling Enhanced Memory when the company lacks Pro, Power, or active trial. */
export async function assertCanUseEnhancedMemory(db: Db, companyId: string): Promise<void> {
  const state = await readProxyBillingGateState(db, companyId);
  if (hasEnhancedMemoryCapability(state)) return;
  throw new HttpError(403, ENHANCED_MEMORY_REQUIRED_MESSAGE, {
    code: ENHANCED_MEMORY_REQUIRED_CODE,
  });
}
