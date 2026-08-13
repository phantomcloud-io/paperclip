/**
 * The single deliberately-custodied fixture credential.
 *
 * Everything else the harness seeds is NON-secret (company ids, agent ids, key
 * material for signature checks, etc.). This is the ONE value that is genuinely
 * pushed through Paperclip's REAL secretService custody (AES-256-GCM at rest)
 * and later revealed by the resolve endpoint — so it is exactly the string the
 * leak-audit hunts for across every instrumentation surface.
 *
 * It is an obviously-fake, self-identifying constant. It is NOT and MUST NOT be
 * a real provider credential. The `sk-ant-` shape mimics an Anthropic key only
 * so the value-aware redactors (server/src/redaction.ts JWT/`sk-` heuristics)
 * are exercised on a realistically-shaped token; the body says FAKE loudly.
 *
 * A fresh random suffix per process guarantees the string is unique to this run,
 * so a leak-audit "not found" can never be a false pass against stale output.
 */

import { randomBytes } from "node:crypto";

/** Build the fixture credential value (fresh per call). */
export function makeFixtureProviderCredential(): string {
  const nonce = randomBytes(9).toString("hex");
  return `sk-ant-FAKE-seam1-acceptance-DO-NOT-USE-${nonce}`;
}

/** A per-process default, so all fixtures/leak-audits in one run agree on the string. */
export const FIXTURE_PROVIDER_CREDENTIAL = makeFixtureProviderCredential();

/** Human-facing metadata carried alongside the custodied value in the fixtures. */
export const FIXTURE_PROVIDER = "anthropic" as const;
export const FIXTURE_SECRET_NAME = "seam1-acceptance-provider-connection-anthropic" as const;
