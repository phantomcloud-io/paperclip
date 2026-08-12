/**
 * Fail-closed gate for standing scenario / Proxy contract suites.
 *
 * WHY: `describe.skip` when embedded Postgres cannot start makes vitest exit 0
 * with zero assertions — the exact skip-as-green failure mode that lets a host
 * or CI misconfiguration report green while the founder path is untested.
 *
 * Local ad-hoc `vitest run` without CI/REQUIRED may still skip (loud warn).
 * The Scenario Contract runner always sets PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED=1.
 */
import { describe } from "vitest";
import { getEmbeddedPostgresTestSupport } from "./embedded-postgres.js";

export function embeddedPostgresRequiredByEnv(): boolean {
  return (
    process.env.PAPERCLIP_EMBEDDED_POSTGRES_REQUIRED === "1" ||
    process.env.PAPERCLIP_SCENARIO_CONTRACT_REQUIRED === "1" ||
    process.env.CI === "true"
  );
}

export async function resolveEmbeddedPostgresDescribe(suiteLabel: string) {
  const support = await getEmbeddedPostgresTestSupport();
  if (support.supported) {
    return describe;
  }

  const reason = support.reason ?? "unsupported environment";
  const message = `Embedded Postgres required for ${suiteLabel}, but probe failed: ${reason}`;

  if (embeddedPostgresRequiredByEnv()) {
    throw new Error(`${message} (fail-closed: CI / PAPERCLIP_*_REQUIRED)`);
  }

  console.warn(`Skipping ${suiteLabel} on this host: ${reason}`);
  return describe.skip;
}
