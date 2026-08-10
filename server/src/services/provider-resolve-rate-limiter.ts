/**
 * provider-resolve-rate-limiter — a minimal per-key sliding-window rate limiter
 * for the provider-credential resolve endpoint. Two independent keys are gated:
 * per-execution and per-company.
 *
 * MULTI-REPLICA CAVEAT (documented, accepted for this build): the window is held
 * in-process, so each API replica enforces the cap independently. The effective
 * cluster-wide cap is therefore up to `cap x replicaCount`. A globally-consistent
 * limit needs a shared store (Redis/DB token bucket); this in-memory window is a
 * per-replica abuse brake, not a cluster-exact quota. The AUTHORITATIVE security
 * gates (assertion, replay store, liveness, connected projection) are all durable
 * and cross-replica; the rate limit is defense-in-depth on top of them.
 */

export type SlidingWindowConfig = {
  /** Max hits allowed within the window. */
  limit: number;
  /** Window length in milliseconds (default 60_000 = 1 minute). */
  windowMs?: number;
};

export type ProviderResolveRateLimitConfig = {
  perExecution: SlidingWindowConfig;
  perCompany: SlidingWindowConfig;
};

const DEFAULT_WINDOW_MS = 60_000;

function parsePositiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

/** Read the configurable env caps (defaults chosen to be generous but bounded). */
export function rateLimitConfigFromEnv(): ProviderResolveRateLimitConfig {
  return {
    perExecution: {
      limit: parsePositiveIntEnv(process.env.PROVIDER_RESOLVE_RATE_LIMIT_PER_EXECUTION_PER_MIN, 60),
      windowMs: DEFAULT_WINDOW_MS,
    },
    perCompany: {
      limit: parsePositiveIntEnv(process.env.PROVIDER_RESOLVE_RATE_LIMIT_PER_COMPANY_PER_MIN, 600),
      windowMs: DEFAULT_WINDOW_MS,
    },
  };
}

class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /**
   * Record a hit for `key` and return whether it is allowed (i.e. the count in
   * the trailing window, INCLUDING this hit, does not exceed the limit).
   */
  hit(key: string, now: number): boolean {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    recent.push(now);
    this.hits.set(key, recent);
    return recent.length <= this.limit;
  }

  /** Drop keys whose most recent hit has fully aged out (bounds memory). */
  sweep(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.hits) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
        this.hits.delete(key);
      }
    }
  }
}

export type RateLimitDecision = { allowed: true } | { allowed: false; scope: "execution" | "company" };

export function providerResolveRateLimiter(config: ProviderResolveRateLimitConfig) {
  const executionWindow = new SlidingWindow(
    config.perExecution.limit,
    config.perExecution.windowMs ?? DEFAULT_WINDOW_MS,
  );
  const companyWindow = new SlidingWindow(
    config.perCompany.limit,
    config.perCompany.windowMs ?? DEFAULT_WINDOW_MS,
  );

  return {
    /**
     * Check BOTH windows for one resolution attempt. Both are recorded (so a
     * per-execution reject still counts toward the company window and vice
     * versa) and the first exceeded cap denies.
     */
    check(input: { executionId: string; companyId: string; now?: number }): RateLimitDecision {
      const now = input.now ?? Date.now();
      const executionOk = executionWindow.hit(input.executionId, now);
      const companyOk = companyWindow.hit(input.companyId, now);
      if (!executionOk) return { allowed: false, scope: "execution" };
      if (!companyOk) return { allowed: false, scope: "company" };
      return { allowed: true };
    },

    sweep(now: number = Date.now()): void {
      executionWindow.sweep(now);
      companyWindow.sweep(now);
    },
  };
}

export type ProviderResolveRateLimiter = ReturnType<typeof providerResolveRateLimiter>;
