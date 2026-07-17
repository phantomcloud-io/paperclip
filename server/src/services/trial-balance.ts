import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, companyModelProviders, costEvents, financeEvents } from "@paperclipai/db";

/**
 * Cap is loaded from env TRIAL_BALANCE_CAP_CENTS. Default is a clearly
 * named placeholder — the product dollar amount has not been fixed yet.
 * Set TRIAL_BALANCE_CAP_CENTS in the environment to override.
 */
const TRIAL_BALANCE_CAP_CENTS_DEFAULT = 500; // placeholder — not a fixed product number

export function getTrialBalanceCapCents(): number {
  const raw = process.env.TRIAL_BALANCE_CAP_CENTS;
  if (raw) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return TRIAL_BALANCE_CAP_CENTS_DEFAULT;
}

/**
 * A company is on the trial path when it has never connected a model provider.
 * Once any companyModelProviders row exists for the company the trial is over
 * (BYOK path).
 */
export async function isTrialActive(db: Db, companyId: string): Promise<boolean> {
  const rows = await db
    .select({ id: companyModelProviders.id })
    .from(companyModelProviders)
    .where(eq(companyModelProviders.companyId, companyId))
    .limit(1);
  return rows.length === 0;
}

/**
 * Compute remaining trial balance in cents.
 * cap - sum(cost_events + finance_events since trialStartedAt)
 * Returns the cap if trialStartedAt is null (company just created, no spend yet).
 */
export async function getRemainingTrialBalanceCents(
  db: Db,
  companyId: string,
): Promise<number> {
  const cap = getTrialBalanceCapCents();

  const [company] = await db
    .select({ trialStartedAt: companies.trialStartedAt })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (!company) return 0;
  const since = company.trialStartedAt;
  if (!since) return cap;

  const costConditions = [
    eq(costEvents.companyId, companyId),
    gte(costEvents.occurredAt, since),
  ];

  const [costRow] = await db
    .select({
      total: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
    })
    .from(costEvents)
    .where(and(...costConditions));

  const financeConditions = [
    eq(financeEvents.companyId, companyId),
    gte(financeEvents.occurredAt, since),
  ];

  const [finRow] = await db
    .select({
      total: sql<number>`coalesce(sum(${financeEvents.amountCents}), 0)::double precision`,
    })
    .from(financeEvents)
    .where(and(...financeConditions));

  const spent = Number(costRow?.total ?? 0) + Number(finRow?.total ?? 0);
  return Math.max(0, cap - Math.round(spent));
}
