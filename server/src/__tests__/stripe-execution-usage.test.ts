import { describe, expect, it, vi } from "vitest";
import {
  billableMinutesFromRuntimeSeconds,
  shouldReportStripeExecutionUsage,
  reportStripeExecutionUsageForFinanceEvents,
} from "../services/stripe-execution-usage.js";

describe("billableMinutesFromRuntimeSeconds", () => {
  it("ceils seconds to minutes with min 1", () => {
    expect(billableMinutesFromRuntimeSeconds(0)).toBe(0);
    expect(billableMinutesFromRuntimeSeconds(-1)).toBe(0);
    expect(billableMinutesFromRuntimeSeconds(1)).toBe(1);
    expect(billableMinutesFromRuntimeSeconds(60)).toBe(1);
    expect(billableMinutesFromRuntimeSeconds(61)).toBe(2);
    expect(billableMinutesFromRuntimeSeconds(45)).toBe(1);
  });
});

describe("shouldReportStripeExecutionUsage", () => {
  const paid = {
    subscriptionTier: "basic",
    stripeStatus: "active",
    stripeMeteredItemId: "si_metered",
    billingExempt: false,
  };

  it("allows active paid with metered item", () => {
    expect(shouldReportStripeExecutionUsage(paid)).toBe(true);
  });

  it("skips trial, exempt, canceled, and missing item", () => {
    expect(shouldReportStripeExecutionUsage(null)).toBe(false);
    expect(shouldReportStripeExecutionUsage({ ...paid, billingExempt: true })).toBe(false);
    expect(shouldReportStripeExecutionUsage({ ...paid, subscriptionTier: "trial" })).toBe(false);
    expect(shouldReportStripeExecutionUsage({ ...paid, stripeStatus: "trialing" })).toBe(false);
    expect(shouldReportStripeExecutionUsage({ ...paid, stripeStatus: "canceled" })).toBe(false);
    expect(shouldReportStripeExecutionUsage({ ...paid, stripeMeteredItemId: null })).toBe(false);
  });
});

describe("reportStripeExecutionUsageForFinanceEvents", () => {
  it("posts usage with fe_ idempotency key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "mbur_1" }),
    });

    let calls = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () =>
            Promise.resolve(
              ++calls === 1
                ? [{ id: "plugin-1" }]
                : [
                    {
                      valueJson: {
                        subscriptionTier: "pro",
                        stripeStatus: "active",
                        stripeMeteredItemId: "si_linux",
                        billingExempt: false,
                      },
                    },
                  ],
            ),
        }),
      }),
    };

    const result = await reportStripeExecutionUsageForFinanceEvents(
      db as never,
      "company-1",
      [{ id: "fin-99", quantity: 90, unit: "runtime_seconds" }],
      { fetchImpl: fetchImpl as unknown as typeof fetch, secretKey: "sk_test_dummy" },
    );

    expect(result.posted).toBe(1);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toContain("/subscription_items/si_linux/usage_records");
    expect((init as RequestInit).headers).toMatchObject({
      "Idempotency-Key": "fe_fin-99",
    });
    expect(String((init as RequestInit).body)).toContain("quantity=2");
  });
});
