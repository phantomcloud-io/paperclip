import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  companyHasActiveValidatedProvider,
  isTrialCalendarActive,
  resolveLlmFunding,
  resolveLlmFundingFromState,
  type LlmFundingState,
} from "./llm-funding.js";

const mockReadProxyBillingGateState = vi.hoisted(() => vi.fn());
const mockGetRemainingTrialBalanceCents = vi.hoisted(() => vi.fn());

vi.mock("./proxy-collaboration-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./proxy-collaboration-gate.js")>();
  return {
    ...actual,
    readProxyBillingGateState: mockReadProxyBillingGateState,
  };
});

vi.mock("./trial-balance.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./trial-balance.js")>();
  return {
    ...actual,
    getRemainingTrialBalanceCents: mockGetRemainingTrialBalanceCents,
  };
});

const NOW = new Date("2026-07-29T12:00:00.000Z");

function baseState(overrides: Partial<LlmFundingState> = {}): LlmFundingState {
  return {
    hasActiveValidatedProvider: false,
    billingExempt: false,
    trialEndsAt: "2026-08-05T00:00:00.000Z",
    trialBudgetRemainingCents: 500,
    subscriptionTier: "trial",
    stripeStatus: null,
    ...overrides,
  };
}

describe("isTrialCalendarActive", () => {
  it("is active when now < trialEndsAt", () => {
    expect(
      isTrialCalendarActive({ trialEndsAt: "2026-08-05T00:00:00.000Z" }, NOW),
    ).toBe(true);
  });

  it("is inactive when now >= trialEndsAt", () => {
    expect(
      isTrialCalendarActive({ trialEndsAt: "2026-07-20T00:00:00.000Z" }, NOW),
    ).toBe(false);
    expect(
      isTrialCalendarActive({ trialEndsAt: "2026-07-29T12:00:00.000Z" }, NOW),
    ).toBe(false);
  });

  it("treats missing billing fields as open trial window", () => {
    expect(
      isTrialCalendarActive({ trialEndsAt: null, subscriptionTier: null, stripeStatus: null }, NOW),
    ).toBe(true);
  });

  it("with null trialEndsAt, stays active only on trial/trialing", () => {
    expect(
      isTrialCalendarActive(
        { trialEndsAt: null, subscriptionTier: "trial", stripeStatus: null },
        NOW,
      ),
    ).toBe(true);
    expect(
      isTrialCalendarActive(
        { trialEndsAt: null, subscriptionTier: "basic", stripeStatus: "trialing" },
        NOW,
      ),
    ).toBe(true);
    expect(
      isTrialCalendarActive(
        { trialEndsAt: null, subscriptionTier: "basic", stripeStatus: "active" },
        NOW,
      ),
    ).toBe(false);
  });
});

describe("resolveLlmFundingFromState (L1)", () => {
  it("1. active validated provider → customer_byok (overrides Creator)", () => {
    expect(
      resolveLlmFundingFromState(
        baseState({ hasActiveValidatedProvider: true, billingExempt: true }),
        NOW,
      ),
    ).toEqual({ fundingMode: "customer_byok" });
  });

  it("1. active provider → customer_byok even during trial with budget", () => {
    expect(
      resolveLlmFundingFromState(baseState({ hasActiveValidatedProvider: true }), NOW),
    ).toEqual({ fundingMode: "customer_byok" });
  });

  it("2. Creator / billingExempt → platform_funded (creator), uncapped vs trial budget", () => {
    expect(
      resolveLlmFundingFromState(
        baseState({
          billingExempt: true,
          trialEndsAt: null,
          trialBudgetRemainingCents: 0,
          subscriptionTier: "power",
        }),
        NOW,
      ),
    ).toEqual({ fundingMode: "platform_funded", platformFundingReason: "creator" });
  });

  it("3. active trial + budget remaining → platform_funded (trial)", () => {
    expect(resolveLlmFundingFromState(baseState(), NOW)).toEqual({
      fundingMode: "platform_funded",
      platformFundingReason: "trial",
    });
  });

  it("4. active trial + budget exhausted → TRIAL_BUDGET_EXHAUSTED", () => {
    expect(
      resolveLlmFundingFromState(baseState({ trialBudgetRemainingCents: 0 }), NOW),
    ).toEqual({ fundingMode: "blocked", code: "TRIAL_BUDGET_EXHAUSTED" });
  });

  it("5. expired trial → BYOK_REQUIRED (even if budget remains)", () => {
    expect(
      resolveLlmFundingFromState(
        baseState({
          trialEndsAt: "2026-07-01T00:00:00.000Z",
          trialBudgetRemainingCents: 400,
        }),
        NOW,
      ),
    ).toEqual({ fundingMode: "blocked", code: "BYOK_REQUIRED" });
  });

  it("5. paid tier with no providers and no open trial → BYOK_REQUIRED", () => {
    expect(
      resolveLlmFundingFromState(
        baseState({
          trialEndsAt: null,
          subscriptionTier: "basic",
          stripeStatus: "active",
          trialBudgetRemainingCents: 500,
        }),
        NOW,
      ),
    ).toEqual({ fundingMode: "blocked", code: "BYOK_REQUIRED" });
  });

  it("invalid/non-active provider does not flip (hasActiveValidatedProvider false)", () => {
    // Callers pass false when only disconnected/error/no-secret rows exist.
    expect(
      resolveLlmFundingFromState(baseState({ hasActiveValidatedProvider: false }), NOW),
    ).toEqual({ fundingMode: "platform_funded", platformFundingReason: "trial" });
  });

  it("disconnect last provider as Creator returns to platform_funded", () => {
    expect(
      resolveLlmFundingFromState(
        baseState({
          hasActiveValidatedProvider: false,
          billingExempt: true,
          trialEndsAt: null,
        }),
        NOW,
      ),
    ).toEqual({ fundingMode: "platform_funded", platformFundingReason: "creator" });
  });
});

describe("companyHasActiveValidatedProvider", () => {
  function makeDb(rows: Array<{ id: string; secretId: string | null }>) {
    const selectChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      then: vi.fn((fn: (v: unknown[]) => unknown) => Promise.resolve(fn(rows))),
    };
    return { select: vi.fn().mockReturnValue(selectChain) };
  }

  it("returns true when a connected row has a secretId", async () => {
    const db = makeDb([{ id: "p1", secretId: "secret-1" }]) as any;
    expect(await companyHasActiveValidatedProvider(db, "company-1")).toBe(true);
  });

  it("returns false when connected row has no secret (not validated)", async () => {
    const db = makeDb([{ id: "p1", secretId: null }]) as any;
    expect(await companyHasActiveValidatedProvider(db, "company-1")).toBe(false);
  });

  it("returns false when no connected rows", async () => {
    const db = makeDb([]) as any;
    expect(await companyHasActiveValidatedProvider(db, "company-1")).toBe(false);
  });
});

describe("resolveLlmFunding (async)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeProviderDb(rows: Array<{ id: string; secretId: string | null }>) {
    const selectChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      then: vi.fn((fn: (v: unknown[]) => unknown) => Promise.resolve(fn(rows))),
    };
    return { select: vi.fn().mockReturnValue(selectChain) };
  }

  it("Creator with no providers → platform_funded creator", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: true,
      trialEndsAt: null,
      subscriptionTier: "power",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(0);
    const db = makeProviderDb([]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "platform_funded",
      platformFundingReason: "creator",
    });
  });

  it("trial + budget → platform_funded trial", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: false,
      trialEndsAt: "2026-08-05T00:00:00.000Z",
      subscriptionTier: "trial",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(250);
    const db = makeProviderDb([]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "platform_funded",
      platformFundingReason: "trial",
    });
  });

  it("trial exhausted budget → TRIAL_BUDGET_EXHAUSTED", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: false,
      trialEndsAt: "2026-08-05T00:00:00.000Z",
      subscriptionTier: "trial",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(0);
    const db = makeProviderDb([]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "blocked",
      code: "TRIAL_BUDGET_EXHAUSTED",
    });
  });

  it("expired trial → BYOK_REQUIRED", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: false,
      trialEndsAt: "2026-07-01T00:00:00.000Z",
      subscriptionTier: "trial",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(500);
    const db = makeProviderDb([]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "blocked",
      code: "BYOK_REQUIRED",
    });
  });

  it("connected provider with secret → customer_byok", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: true,
      trialEndsAt: null,
      subscriptionTier: "power",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(500);
    const db = makeProviderDb([{ id: "p1", secretId: "sec" }]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "customer_byok",
    });
  });

  it("invalid provider rows (no secret) do not flip to BYOK", async () => {
    mockReadProxyBillingGateState.mockResolvedValue({
      billingExempt: false,
      trialEndsAt: "2026-08-05T00:00:00.000Z",
      subscriptionTier: "trial",
      stripeStatus: null,
    });
    mockGetRemainingTrialBalanceCents.mockResolvedValue(100);
    // Query filters status=connected; empty secret means not validated.
    // Disconnected/error rows are excluded by the where clause (mocked as []).
    const db = makeProviderDb([{ id: "p-invalid", secretId: null }]) as any;

    await expect(resolveLlmFunding(db, "company-1", NOW)).resolves.toEqual({
      fundingMode: "platform_funded",
      platformFundingReason: "trial",
    });
  });
});
