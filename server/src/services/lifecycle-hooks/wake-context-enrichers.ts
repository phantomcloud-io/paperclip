import type { Db } from "@paperclipai/db";

export type WakeContextEnricherInput = {
  db: Db;
  companyId: string;
  contextSnapshot: Record<string, unknown>;
};

export type WakeContextEnricher = (
  input: WakeContextEnricherInput,
) => Promise<Record<string, unknown> | null>;

const enrichers: WakeContextEnricher[] = [];

export function registerWakeContextEnricher(enricher: WakeContextEnricher) {
  enrichers.push(enricher);
}

export async function runWakeContextEnrichers(
  input: WakeContextEnricherInput,
): Promise<Record<string, unknown>> {
  const merged: Record<string, unknown> = {};
  for (const enricher of enrichers) {
    const patch = await enricher(input);
    if (patch) {
      Object.assign(merged, patch);
    }
  }
  return merged;
}

export function resetWakeContextEnrichersForTests() {
  enrichers.length = 0;
}
