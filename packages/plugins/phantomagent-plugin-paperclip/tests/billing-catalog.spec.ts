import { describe, expect, it } from "vitest";
import {
  applyStripePriceEnvOverlay,
  embeddedBillingCatalog,
  parseBillingCatalog,
} from "../src/billing-catalog.js";

describe("billing catalog", () => {
  it("embeds Personal / Builder / Operator at 15 / 25 / 50", () => {
    const catalog = embeddedBillingCatalog(new Date("2026-08-01T00:00:00.000Z"));
    expect(catalog.plans.map((p) => p.label)).toEqual(["Personal", "Builder", "Operator"]);
    expect(catalog.plans.map((p) => p.basePriceUsdPerMonth)).toEqual([15, 25, 50]);
    expect(catalog.plans.map((p) => p.id)).toEqual(["basic", "pro", "power"]);
  });

  it("overlays env price ids onto empty fields", () => {
    const catalog = applyStripePriceEnvOverlay(embeddedBillingCatalog(), {
      priceBasic: "price_basic",
      pricePro: "price_pro",
      pricePower: "price_power",
      priceExecLinuxBasicPro: "price_exec_bp",
      priceExecLinuxPower: "price_exec_pw",
    });
    expect(catalog.plans[0]?.stripePriceId).toBe("price_basic");
    expect(catalog.plans[1]?.stripeMeteredPriceId).toBe("price_exec_bp");
    expect(catalog.plans[2]?.stripeMeteredPriceId).toBe("price_exec_pw");
  });

  it("round-trips parse", () => {
    const embedded = embeddedBillingCatalog();
    const parsed = parseBillingCatalog(embedded);
    expect(parsed?.plans[1]?.label).toBe("Builder");
  });
});
