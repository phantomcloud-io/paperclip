import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import {
  addDaysIso,
  applyTier,
  EXEMPT_GATE_TIER,
  hasCollaborationCapability,
  isActorBillingExempt,
  shouldGrantStripeTrial,
  TIER_BUDGETS,
  TRIAL_PERIOD_DAYS,
  verifyStripeWebhookSignature,
  type CompanyBillingState,
  type IdentityMapUpdater,
} from "../src/billing.js";

const EXEMPT_ENV_KEYS = ["PROXY_BILLING_EXEMPT_EMAILS", "PROXY_BILLING_EXEMPT_SUBJECTS"] as const;

afterEach(() => {
  for (const key of EXEMPT_ENV_KEYS) delete process.env[key];
});

describe("billing signature", () => {
  it("accepts a valid Stripe-Signature v1 header", () => {
    const secret = "whsec_test_secret";
    const rawBody = "{\"id\":\"evt_1\"}";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
    expect(verifyStripeWebhookSignature(rawBody, `t=${timestamp},v1=${v1}`, secret)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const secret = "whsec_test_secret";
    const rawBody = "{\"id\":\"evt_1\"}";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
    expect(verifyStripeWebhookSignature("{}", `t=${timestamp},v1=${v1}`, secret)).toBe(false);
  });
});

describe("trial helpers", () => {
  it("uses a 7-day trial period", () => {
    expect(TRIAL_PERIOD_DAYS).toBe(7);
    const from = new Date("2026-07-28T00:00:00.000Z");
    expect(addDaysIso(from, TRIAL_PERIOD_DAYS)).toBe("2026-08-04T00:00:00.000Z");
  });

  it("grants Stripe trial only once for fresh trial companies", () => {
    expect(shouldGrantStripeTrial(null)).toBe(true);
    const fresh: CompanyBillingState = {
      companyId: "co_1",
      subscriptionTier: "trial",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      stripePriceId: null,
      stripeMeteredItemId: null,
      stripeStatus: null,
      trialStartedAt: new Date().toISOString(),
      trialEndsAt: addDaysIso(new Date(), 7),
      trialConsumedAt: null,
      billingExempt: false,
      updatedAt: new Date().toISOString(),
    };
    expect(shouldGrantStripeTrial(fresh)).toBe(true);
    expect(shouldGrantStripeTrial({ ...fresh, trialConsumedAt: new Date().toISOString() })).toBe(false);
    expect(shouldGrantStripeTrial({ ...fresh, stripeStatus: "trialing" })).toBe(false);
    expect(shouldGrantStripeTrial({ ...fresh, billingExempt: true })).toBe(false);
  });
});

describe("hasCollaborationCapability (Phase 4)", () => {
  const now = new Date("2026-07-28T12:00:00.000Z");
  const base: CompanyBillingState = {
    companyId: "co_1",
    subscriptionTier: "trial",
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    stripeMeteredItemId: null,
    stripeStatus: null,
    trialStartedAt: "2026-07-21T00:00:00.000Z",
    trialEndsAt: "2026-07-28T00:00:00.000Z",
    trialConsumedAt: null,
    billingExempt: false,
    updatedAt: now.toISOString(),
  };

  it("allows active trial and paid tiers; denies expired trial and canceled", () => {
    expect(hasCollaborationCapability(null, now)).toBe(true);
    expect(
      hasCollaborationCapability({ ...base, trialEndsAt: "2026-08-04T00:00:00.000Z" }, now),
    ).toBe(true);
    expect(hasCollaborationCapability({ ...base, subscriptionTier: "basic" }, now)).toBe(false);
    expect(hasCollaborationCapability({ ...base, subscriptionTier: "pro" }, now)).toBe(true);
    expect(hasCollaborationCapability({ ...base, billingExempt: true }, now)).toBe(true);
    expect(
      hasCollaborationCapability({ ...base, trialEndsAt: "2026-07-20T00:00:00.000Z" }, now),
    ).toBe(false);
    expect(
      hasCollaborationCapability({ ...base, stripeStatus: "canceled", trialEndsAt: "2026-08-04T00:00:00.000Z" }, now),
    ).toBe(false);
  });
});

describe("billingExempt allowlist", () => {
  it("matches emails and subjects from env (case-insensitive)", () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "bvanhou@gmail.com,ben@phantomagent.io";
    process.env.PROXY_BILLING_EXEMPT_SUBJECTS = "google:Sub_Dogfood";
    expect(isActorBillingExempt({ email: "Bvanhou@gmail.com" })).toBe(true);
    expect(isActorBillingExempt({ email: "ben@phantomagent.io" })).toBe(true);
    expect(isActorBillingExempt({ email: "other@example.com" })).toBe(false);
    expect(isActorBillingExempt({ subjectId: "google:sub_dogfood" })).toBe(true);
    expect(isActorBillingExempt({ subjectId: "google:other" })).toBe(false);
  });
});

describe("billing-change-plan local trial", () => {
  it("returns local mode when switching to trial with no Stripe customer", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Billing Co",
      budgetMonthlyCents: 500,
      ownerPrincipalId: "board-user-1",
      actorUserId: "board-user-1",
    });

    const res = await plugin.definition.onApiRequest?.({
      routeKey: "billing-change-plan",
      method: "POST",
      path: "/billing/change-plan",
      params: {},
      query: {},
      body: {
        companyId: company.id,
        tier: "trial",
        returnUrl: "proxy://subscription-billing",
      },
      actor: {
        actorType: "user",
        actorId: "board-user-1",
        userId: "board-user-1",
        agentId: null,
        runId: null,
        email: "customer@example.com",
      },
      companyId: company.id,
      headers: {},
    });

    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toMatchObject({
      mode: "local",
      tier: "trial",
      url: null,
    });
  });
});

describe("billingExempt dogfood", () => {
  it("stamps exempt status, keeps host compute budget, and reports Phantom AI uncapped", async () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "bvanhou@gmail.com";
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    // Company already has a real, user-configured $5 host compute budget
    // (e.g. set via PATCH /companies/:companyId/budgets before -- or while --
    // the account is exempt). billingExempt must bypass charging without
    // silently resetting host budget_policies — but Phantom AI must stay
    // uncapped (null), never mapped from host cents/100.
    const { company } = await harness.ctx.companies.bootstrap({
      name: "Exempt Co",
      budgetMonthlyCents: 500,
      ownerPrincipalId: "board-user-exempt",
      actorUserId: "board-user-exempt",
    });

    const requestBillingStatus = () =>
      plugin.definition.onApiRequest?.({
        routeKey: "billing-status",
        method: "GET",
        path: "/billing/status",
        params: {},
        query: { companyId: company.id },
        body: null,
        actor: {
          actorType: "user",
          actorId: "board-user-exempt",
          userId: "board-user-exempt",
          agentId: null,
          runId: null,
          email: "bvanhou@gmail.com",
        },
        companyId: company.id,
        headers: {},
      });

    const res = await requestBillingStatus();
    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toMatchObject({
      billingExempt: true,
      subscriptionTier: "power",
      companyBudgetMonthlyCents: 500,
      aiMonthlyLimitUsd: null,
      trialEndsAt: null,
      stripeStatus: null,
    });
    const updated = await harness.ctx.companies.get(company.id);
    expect(updated?.budgetMonthlyCents).toBe(500);

    // A second refresh (simulating a repeated GET /billing/status) must not
    // erode the configured host budget, and must keep reporting AI uncapped
    // so a racey finite trial seed cannot stick via status replies.
    const res2 = await requestBillingStatus();
    expect(res2?.body).toMatchObject({
      companyBudgetMonthlyCents: 500,
      aiMonthlyLimitUsd: null,
    });
    const updatedAgain = await harness.ctx.companies.get(company.id);
    expect(updatedAgain?.budgetMonthlyCents).toBe(500);
  });

  it("defaults to unset/no-cap (not a hard $0 block) for a fresh exempt company with no configured budget", async () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "bvanhou@gmail.com";
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Fresh Exempt Co",
      budgetMonthlyCents: 0,
      ownerPrincipalId: "board-user-exempt-fresh",
      actorUserId: "board-user-exempt-fresh",
    });

    const res = await plugin.definition.onApiRequest?.({
      routeKey: "billing-status",
      method: "GET",
      path: "/billing/status",
      params: {},
      query: { companyId: company.id },
      body: null,
      actor: {
        actorType: "user",
        actorId: "board-user-exempt-fresh",
        userId: "board-user-exempt-fresh",
        agentId: null,
        runId: null,
        email: "bvanhou@gmail.com",
      },
      companyId: company.id,
      headers: {},
    });

    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toMatchObject({
      billingExempt: true,
      subscriptionTier: "power",
      companyBudgetMonthlyCents: 0,
      aiMonthlyLimitUsd: null,
    });
  });

  it("does not stamp exempt for non-allowlisted email", async () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "bvanhou@gmail.com";
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Trial Co",
      budgetMonthlyCents: 500,
      ownerPrincipalId: "board-user-trial",
      actorUserId: "board-user-trial",
    });

    const res = await plugin.definition.onApiRequest?.({
      routeKey: "billing-status",
      method: "GET",
      path: "/billing/status",
      params: {},
      query: { companyId: company.id },
      body: null,
      actor: {
        actorType: "user",
        actorId: "board-user-trial",
        userId: "board-user-trial",
        agentId: null,
        runId: null,
        email: "customer@example.com",
      },
      companyId: company.id,
      headers: {},
    });

    expect(res?.status ?? 200).toBe(200);
    const body = res?.body as Record<string, unknown>;
    expect(body.billingExempt).toBe(false);
    expect(body.subscriptionTier).toBe("trial");
    expect(body.aiMonthlyLimitUsd).toBe(5);
    expect(body.companyBudgetMonthlyCents).toBe(500);
    expect(typeof body.trialEndsAt).toBe("string");
  });

  it("skips Stripe checkout for allowlisted actor (no Stripe env required)", async () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "ben@phantomagent.io";
    delete process.env.STRIPE_SECRET_KEY;
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Exempt Checkout Co",
      budgetMonthlyCents: 0,
      ownerPrincipalId: "board-user-ex2",
      actorUserId: "board-user-ex2",
    });

    const res = await plugin.definition.onApiRequest?.({
      routeKey: "billing-change-plan",
      method: "POST",
      path: "/billing/change-plan",
      params: {},
      query: {},
      body: {
        companyId: company.id,
        tier: "basic",
        successUrl: "proxy://ok",
        cancelUrl: "proxy://cancel",
      },
      actor: {
        actorType: "user",
        actorId: "board-user-ex2",
        userId: "board-user-ex2",
        agentId: null,
        runId: null,
        email: "ben@phantomagent.io",
      },
      companyId: company.id,
      headers: {},
    });

    expect(res?.status ?? 200).toBe(200);
    expect(res?.body).toMatchObject({
      mode: "local",
      billingExempt: true,
      url: null,
      tier: "power",
    });
  });
});

describe("applyTier", () => {
  const noopIdentityMap: IdentityMapUpdater = async () => {};

  it("keeps an exempt company's configured host budget and pushes uncapped Phantom AI across refreshes", async () => {
    process.env.PROXY_BILLING_EXEMPT_EMAILS = "bvanhou@gmail.com";
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Exempt Refresh Co",
      budgetMonthlyCents: 500,
      ownerPrincipalId: "board-user-refresh",
      actorUserId: "board-user-refresh",
    });

    // Establish exempt state the same way handleBillingStatus does.
    const initial = await plugin.definition.onApiRequest?.({
      routeKey: "billing-status",
      method: "GET",
      path: "/billing/status",
      params: {},
      query: { companyId: company.id },
      body: null,
      actor: {
        actorType: "user",
        actorId: "board-user-refresh",
        userId: "board-user-refresh",
        agentId: null,
        runId: null,
        email: "bvanhou@gmail.com",
      },
      companyId: company.id,
      headers: {},
    });
    expect(initial?.body).toMatchObject({
      billingExempt: true,
      companyBudgetMonthlyCents: 500,
      aiMonthlyLimitUsd: null,
    });

    const patches: Array<{
      subscriptionTier: string;
      companyBudgetMonthlyCents: number;
      aiMonthlyLimitUsd: number | null;
    }> = [];
    const recordingIdentityMap: IdentityMapUpdater = async (_ctx, _companyId, patch) => {
      patches.push(patch);
    };

    // Simulate the harness re-running applyTier's already-exempt branch
    // directly, the same path a stray/replayed Stripe webhook would hit.
    for (let i = 0; i < 3; i++) {
      const kept = await applyTier(
        harness.ctx,
        company.id,
        "trial",
        { status: "canceled" },
        recordingIdentityMap,
      );
      expect(kept.billingExempt).toBe(true);
      expect(kept.subscriptionTier).toBe(EXEMPT_GATE_TIER);
      const current = await harness.ctx.companies.get(company.id);
      expect(current?.budgetMonthlyCents).toBe(500);
    }
    expect(patches.length).toBe(3);
    for (const patch of patches) {
      expect(patch).toEqual({
        subscriptionTier: EXEMPT_GATE_TIER,
        companyBudgetMonthlyCents: 500,
        aiMonthlyLimitUsd: null,
      });
    }
  });

  it("still applies TIER_BUDGETS for a non-exempt company (tier logic unaffected)", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Paid Tier Co",
      budgetMonthlyCents: TIER_BUDGETS.trial.companyBudgetMonthlyCents,
      ownerPrincipalId: "board-user-paid",
      actorUserId: "board-user-paid",
    });

    const patches: Array<{
      subscriptionTier: string;
      companyBudgetMonthlyCents: number;
      aiMonthlyLimitUsd: number | null;
    }> = [];
    const recordingIdentityMap: IdentityMapUpdater = async (_ctx, _companyId, patch) => {
      patches.push(patch);
    };

    const next = await applyTier(
      harness.ctx,
      company.id,
      "power",
      { status: "active", subscriptionId: "sub_123", markTrialConsumed: true },
      recordingIdentityMap,
    );

    expect(next.billingExempt).toBe(false);
    expect(next.subscriptionTier).toBe("power");
    const updated = await harness.ctx.companies.get(company.id);
    expect(updated?.budgetMonthlyCents).toBe(TIER_BUDGETS.power.companyBudgetMonthlyCents);
    expect(patches).toContainEqual({
      subscriptionTier: "power",
      companyBudgetMonthlyCents: TIER_BUDGETS.power.companyBudgetMonthlyCents,
      aiMonthlyLimitUsd: TIER_BUDGETS.power.aiMonthlyLimitUsd,
    });
  });
});

describe("billing-status trial window", () => {
  it("seeds a 7-day trialEndsAt when no billing state exists yet", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);

    const { company } = await harness.ctx.companies.bootstrap({
      name: "Trial Status Co",
      budgetMonthlyCents: 500,
      ownerPrincipalId: "board-user-2",
      actorUserId: "board-user-2",
    });

    const before = Date.now();
    const res = await plugin.definition.onApiRequest?.({
      routeKey: "billing-status",
      method: "GET",
      path: "/billing/status",
      params: {},
      query: { companyId: company.id },
      body: null,
      actor: {
        actorType: "user",
        actorId: "board-user-2",
        userId: "board-user-2",
        agentId: null,
        runId: null,
        email: "customer@example.com",
      },
      companyId: company.id,
      headers: {},
    });
    const after = Date.now();

    expect(res?.status ?? 200).toBe(200);
    const body = res?.body as Record<string, unknown>;
    expect(body.subscriptionTier).toBe("trial");
    expect(body.billingExempt).toBe(false);
    expect(body.aiMonthlyLimitUsd).toBe(5);
    expect(body.companyBudgetMonthlyCents).toBe(500);
    expect(body.capabilities).toEqual({ createSharedProject: true, enhancedMemory: true });
    expect(typeof body.trialStartedAt).toBe("string");
    expect(typeof body.trialEndsAt).toBe("string");
    const started = new Date(body.trialStartedAt as string).getTime();
    const ends = new Date(body.trialEndsAt as string).getTime();
    expect(started).toBeGreaterThanOrEqual(before - 1000);
    expect(started).toBeLessThanOrEqual(after + 1000);
    expect(ends - started).toBe(TRIAL_PERIOD_DAYS * 24 * 60 * 60 * 1000);
  });
});
