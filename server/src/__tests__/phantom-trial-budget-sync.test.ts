import { describe, expect, it } from "vitest";
import { shouldSeedTrialBudgetToPhantom } from "../services/phantom-trial-budget-sync.js";

describe("shouldSeedTrialBudgetToPhantom", () => {
  it("seeds finite trial allotment for normal trial/paid host budgets", () => {
    expect(shouldSeedTrialBudgetToPhantom(500)).toBe(true);
    expect(shouldSeedTrialBudgetToPhantom(1000)).toBe(true);
  });

  it("skips seed for Creator / unset host budget (≤0)", () => {
    expect(shouldSeedTrialBudgetToPhantom(0)).toBe(false);
    expect(shouldSeedTrialBudgetToPhantom(null)).toBe(false);
    expect(shouldSeedTrialBudgetToPhantom(undefined)).toBe(false);
  });
});
