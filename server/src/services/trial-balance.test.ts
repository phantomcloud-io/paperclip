import { describe, expect, it, vi, beforeEach } from "vitest";
import { isTrialActive, getRemainingTrialBalanceCents, getTrialBalanceCapCents } from "./trial-balance.js";

function makeDb(opts: {
  modelProviderRows?: Array<{ id: string }>;
  company?: { trialStartedAt: Date | null } | null;
  costTotal?: number;
  financeTotal?: number;
}) {
  const { modelProviderRows = [], company = null, costTotal = 0, financeTotal = 0 } = opts;

  let selectCallIndex = 0;
  return {
    select: vi.fn().mockImplementation(() => {
      const callIndex = selectCallIndex++;
      return {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockImplementation(() => {
          // call 0 in isTrialActive: companyModelProviders lookup
          if (callIndex === 0) return Promise.resolve(modelProviderRows);
          return Promise.resolve([]);
        }),
        then: vi.fn().mockImplementation((fn: (v: unknown[]) => unknown) => {
          if (callIndex === 0) return Promise.resolve(fn(modelProviderRows));
          return Promise.resolve(fn([]));
        }),
      };
    }),
  };
}

function makeDbForBalance(opts: {
  modelProviderRows?: Array<{ id: string }>;
  company?: { trialStartedAt: Date | null } | null;
  costTotal?: number;
  financeTotal?: number;
}) {
  const { modelProviderRows = [], company = null, costTotal = 0, financeTotal = 0 } = opts;

  const selectCalls: Array<Promise<unknown[]>> = [
    // call 0: company row for trialStartedAt
    Promise.resolve(company ? [company] : []),
    // call 1: costEvents sum
    Promise.resolve([{ total: costTotal }]),
    // call 2: financeEvents sum
    Promise.resolve([{ total: financeTotal }]),
  ];
  let selectCallIndex = 0;

  return {
    select: vi.fn().mockImplementation(() => {
      const callIndex = selectCallIndex++;
      return {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        then: vi.fn().mockImplementation((fn: (v: unknown[]) => unknown) => {
          return (selectCalls[callIndex] ?? Promise.resolve([])).then((v) => fn(v));
        }),
        // For aggregation queries that return an array directly (no .then)
        [Symbol.iterator]: undefined as any,
        // resolves as a thenable
        ...(callIndex < selectCalls.length
          ? {
              __callIndex: callIndex,
            }
          : {}),
      };
    }),
  };
}

// Simpler approach: build a db mock where each .select().from().where() returns
// specific results based on call order.
function buildBalanceDb(opts: {
  company: { trialStartedAt: Date | null } | null;
  costTotal: number;
  financeTotal: number;
}) {
  const results = [
    opts.company ? [opts.company] : [],
    [{ total: opts.costTotal }],
    [{ total: opts.financeTotal }],
  ];
  let idx = 0;

  const makeChain = () => {
    const myIdx = idx++;
    const chain: Record<string, unknown> = {};
    const methods = ["from", "where", "orderBy", "limit"];
    for (const m of methods) {
      chain[m] = vi.fn().mockReturnValue(chain);
    }
    // Make thenable so await works
    chain["then"] = (fn: (v: unknown[]) => unknown, _reject?: unknown) => {
      return Promise.resolve(results[myIdx] ?? []).then(fn);
    };
    chain["catch"] = (fn: (e: unknown) => unknown) => {
      return Promise.resolve(results[myIdx] ?? []).catch(fn);
    };
    return chain;
  };

  return {
    select: vi.fn().mockImplementation(() => makeChain()),
  };
}

describe("isTrialActive", () => {
  it("returns true when no model providers exist", async () => {
    const db = makeDb({ modelProviderRows: [] }) as any;
    expect(await isTrialActive(db, "company-1")).toBe(true);
  });

  it("returns false when a model provider exists (BYOK connected)", async () => {
    const db = makeDb({ modelProviderRows: [{ id: "mp-1" }] }) as any;
    expect(await isTrialActive(db, "company-1")).toBe(false);
  });
});

describe("getRemainingTrialBalanceCents", () => {
  it("returns cap when no events and trialStartedAt is set", async () => {
    const db = buildBalanceDb({
      company: { trialStartedAt: new Date("2026-01-01") },
      costTotal: 0,
      financeTotal: 0,
    }) as any;
    const cap = getTrialBalanceCapCents();
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(cap);
  });

  it("returns zero when spent equals cap exactly", async () => {
    const cap = getTrialBalanceCapCents();
    const db = buildBalanceDb({
      company: { trialStartedAt: new Date("2026-01-01") },
      costTotal: cap,
      financeTotal: 0,
    }) as any;
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(0);
  });

  it("returns zero (not negative) when overspent", async () => {
    const cap = getTrialBalanceCapCents();
    const db = buildBalanceDb({
      company: { trialStartedAt: new Date("2026-01-01") },
      costTotal: cap + 100,
      financeTotal: 0,
    }) as any;
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(0);
  });

  it("returns cap when company has no trialStartedAt (null)", async () => {
    const cap = getTrialBalanceCapCents();
    const db = buildBalanceDb({
      company: { trialStartedAt: null },
      costTotal: 0,
      financeTotal: 0,
    }) as any;
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(cap);
  });

  it("returns zero when company not found", async () => {
    const db = buildBalanceDb({
      company: null,
      costTotal: 0,
      financeTotal: 0,
    }) as any;
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(0);
  });

  it("accounts for both cost and finance events", async () => {
    const cap = getTrialBalanceCapCents();
    const db = buildBalanceDb({
      company: { trialStartedAt: new Date("2026-01-01") },
      costTotal: Math.floor(cap / 2),
      financeTotal: Math.floor(cap / 4),
    }) as any;
    const expected = cap - Math.floor(cap / 2) - Math.floor(cap / 4);
    expect(await getRemainingTrialBalanceCents(db, "company-1")).toBe(expected);
  });
});
