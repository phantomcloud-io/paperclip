/**
 * M2 — Authoritative derived LLM funding resolver (chat).
 *
 * Locked decision L1 (PROXY_TRIAL_PLATFORM_LLM_AND_BUDGET_PLAN):
 * fundingMode is derived only — no tenant-writable fundingMode toggle.
 * platformFundingReason is a resolved result for callers, never trusted input.
 *
 * Provider “exists” = status connected + secretId present (active/validated/enabled).
 * Pending/error/disconnected/revoked-style rows do not flip to BYOK.
 *
 * M3: wire resolvePhantomRouting / stream-via-phantom to this resolver.
 *
 * Speech (STT/TTS conversation): SPEECH_FUNDING_MVP = always platform — see
 * voice routes / phantom-speech; this resolver does not gate speech funding.
 */

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyModelProviders } from "@paperclipai/db";
import {
  readProxyBillingGateState,
  type ProxyBillingGateInput,
} from "./proxy-collaboration-gate.js";
import { getRemainingTrialBalanceCents } from "./trial-balance.js";

export type LlmFundingMode = "platform_funded" | "customer_byok" | "blocked";

/** Resolved only — never accept as a tenant-writable field. */
export type PlatformFundingReason = "trial" | "creator";

export type LlmFundingBlockCode = "TRIAL_BUDGET_EXHAUSTED" | "BYOK_REQUIRED";

export type LlmFundingResult =
  | { fundingMode: "customer_byok"; platformFundingReason?: undefined; code?: undefined }
  | {
      fundingMode: "platform_funded";
      platformFundingReason: PlatformFundingReason;
      code?: undefined;
    }
  | {
      fundingMode: "blocked";
      code: LlmFundingBlockCode;
      platformFundingReason?: undefined;
    };

/** Pure inputs for the L1 decision tree (unit-testable without DB). */
export type LlmFundingState = {
  /** At least one connected provider row with a stored secret. */
  hasActiveValidatedProvider: boolean;
  billingExempt: boolean;
  /** ISO timestamp from billing plugin state; null when unset / Creator / missing. */
  trialEndsAt: string | null;
  /** Remaining trial pot in cents; ignored for Creator. */
  trialBudgetRemainingCents: number;
  /**
   * Used only when trialEndsAt is absent: treat as calendar-active when still
   * on trial/trialing (matches collaboration-gate trial semantics).
   */
  subscriptionTier?: string | null;
  stripeStatus?: string | null;
};

/**
 * True when the company still has an open trial calendar window.
 * Prefer billing plugin `trialEndsAt` (Subscription source of truth).
 * Missing billing state → open window (pre-billing / dogfood), same spirit as
 * collaboration gate’s “no row → allow”.
 */
export function isTrialCalendarActive(
  state: Pick<LlmFundingState, "trialEndsAt" | "subscriptionTier" | "stripeStatus">,
  now: Date = new Date(),
): boolean {
  const endsAt = typeof state.trialEndsAt === "string" ? state.trialEndsAt.trim() : "";
  if (endsAt) {
    const endMs = Date.parse(endsAt);
    if (!Number.isFinite(endMs)) return false;
    return now.getTime() < endMs;
  }

  // No endsAt: only calendar-active while still on trial/trialing.
  // Paid basic/power with null endsAt → not trial (BYOK_REQUIRED unless Creator).
  const tier = typeof state.subscriptionTier === "string" ? state.subscriptionTier : null;
  const status = typeof state.stripeStatus === "string" ? state.stripeStatus : null;
  if (tier === "trial" || status === "trialing") return true;

  // Missing billing fields entirely (implicit trial for dogfood).
  if (tier == null && status == null && state.trialEndsAt == null) return true;

  return false;
}

/**
 * Authoritative L1 resolver from already-loaded state.
 * Callers that need DB I/O should use {@link resolveLlmFunding}.
 */
export function resolveLlmFundingFromState(
  state: LlmFundingState,
  now: Date = new Date(),
): LlmFundingResult {
  // 1. Any active validated enabled company provider → customer_byok
  if (state.hasActiveValidatedProvider) {
    return { fundingMode: "customer_byok" };
  }

  // 2. Creator / billingExempt → platform_funded (creator)
  if (state.billingExempt) {
    return { fundingMode: "platform_funded", platformFundingReason: "creator" };
  }

  const trialActive = isTrialCalendarActive(state, now);

  // 3–4. Trial calendar + independent budget gate
  if (trialActive) {
    if (state.trialBudgetRemainingCents > 0) {
      return { fundingMode: "platform_funded", platformFundingReason: "trial" };
    }
    return { fundingMode: "blocked", code: "TRIAL_BUDGET_EXHAUSTED" };
  }

  // 5. Expired / no trial entitlement → Connect Provider required
  return { fundingMode: "blocked", code: "BYOK_REQUIRED" };
}

/**
 * Active + validated + enabled provider for BYOK override.
 * Schema statuses are connected | disconnected | error — “connected” with a
 * secretId is the live Connect Provider path used elsewhere in model-providers.
 */
export async function companyHasActiveValidatedProvider(
  db: Db,
  companyId: string,
): Promise<boolean> {
  const rows = await db
    .select({
      id: companyModelProviders.id,
      secretId: companyModelProviders.secretId,
    })
    .from(companyModelProviders)
    .where(
      and(
        eq(companyModelProviders.companyId, companyId),
        eq(companyModelProviders.status, "connected"),
      ),
    );

  return rows.some((row) => typeof row.secretId === "string" && row.secretId.length > 0);
}

function billingToFundingFields(billing: ProxyBillingGateInput | null): Pick<
  LlmFundingState,
  "billingExempt" | "trialEndsAt" | "subscriptionTier" | "stripeStatus"
> {
  if (!billing) {
    return {
      billingExempt: false,
      trialEndsAt: null,
      subscriptionTier: null,
      stripeStatus: null,
    };
  }
  return {
    billingExempt: billing.billingExempt === true,
    trialEndsAt: typeof billing.trialEndsAt === "string" ? billing.trialEndsAt : null,
    subscriptionTier: typeof billing.subscriptionTier === "string" ? billing.subscriptionTier : null,
    stripeStatus: typeof billing.stripeStatus === "string" ? billing.stripeStatus : null,
  };
}

/**
 * Resolve derived LLM funding for a company (chat).
 * Conversation speech uses SPEECH_FUNDING_MVP (always platform) separately.
 * Loads Connect Provider rows, proxy.billing subscription state, and trial balance.
 */
export async function resolveLlmFunding(
  db: Db,
  companyId: string,
  now: Date = new Date(),
): Promise<LlmFundingResult> {
  const [hasActiveValidatedProvider, billing, trialBudgetRemainingCents] = await Promise.all([
    companyHasActiveValidatedProvider(db, companyId),
    readProxyBillingGateState(db, companyId),
    getRemainingTrialBalanceCents(db, companyId),
  ]);

  return resolveLlmFundingFromState(
    {
      hasActiveValidatedProvider,
      trialBudgetRemainingCents,
      ...billingToFundingFields(billing),
    },
    now,
  );
}
