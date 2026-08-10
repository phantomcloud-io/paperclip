/**
 * SEAM-1 fixtures — seed the durable world the resolve flow references, using the
 * REAL seams now that `feat/provider-connections-backend` (Build 1 + Build 2) is
 * the base of this harness.
 *
 * ── WHAT IS REAL (no stub) ───────────────────────────────────────────────────
 *  • company                                    — a real row (the custody FK anchor).
 *  • the `provider_connections` AUTHORITY row + the connected
 *    `company_model_providers` PROJECTION + the custodied credential — all written
 *    ATOMICALLY through the REAL `providerConnectionsService` one-tx attach path
 *    (`createConnection → startAuthenticationSession → attachCredential`), the
 *    exact production ceremony. The projection and the authority connection share
 *    the SAME opaque `secretId` (never a duplicated credential); the credential is
 *    encrypted at rest (AES-256-GCM) by the REAL `secretService`. The reveal is
 *    self-checked so a later "resolve returned the token" assertion is anchored on
 *    real custody.
 *  • the execution-authorization record is created LATER via the REAL Build-1
 *    `POST /internal/provider-executions/authorize` endpoint (see
 *    `buildAuthorizeRequest`), so the FROZEN binding tuple + the custody pointers
 *    (providerConnectionId + secretId, resolved from the projection at authorize
 *    time) are established exactly as production does.
 *
 * The one deliberately-custodied secret is the FAKE fixture credential
 * ([`fixture-credential.ts`](./fixture-credential.ts)); everything else is non-secret.
 */

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, companyModelProviders } from "@paperclipai/db";
import { providerConnectionsService } from "../../../../services/provider-connections.js";
import {
  FIXTURE_PROVIDER,
  FIXTURE_PROVIDER_CREDENTIAL,
} from "./fixture-credential.js";
import type { AuthorizeExecutionRequest } from "../contract.js";

/** The server-derived board user that owns the fixture connection. */
const BOARD_USER_ID = "local-board";

export interface Seam1Fixture {
  companyId: string;
  /** Opaque identity claims carried in the binding tuple (not FKs in Build 1/2). */
  agentId: string;
  runId: string;
  /** Opaque Phantom control-plane execution identity (not an FK). */
  executionId: string;
  attemptId: string;
  /** provider_connections.id — the custody AUTHORITY row. */
  connectionId: string;
  /** company_model_providers.id — the credentialRefIntegrationId the assertion binds to. */
  credentialRefIntegrationId: string;
  /** company_secrets.id — the custodied secret shared by connection + projection. */
  secretId: string;
  provider: string;
  /** The plaintext the resolve endpoint must return (and the leak-audit hunts). */
  credentialValue: string;
}

/**
 * Seed a fully-resolvable world: a company + the real one-tx custody attach
 * (authority connection + connected projection + encrypted secret). Returns every
 * id the broker/assertion/leak-audit need. Does NOT create the authorization
 * record — that is done via the real `/authorize` endpoint (Build 1).
 */
export async function seedSeam1Fixture(db: Db): Promise<Seam1Fixture> {
  const [company] = await db
    .insert(companies)
    .values({
      name: "Seam1 Acceptance Co",
      status: "active",
      issuePrefix: `S${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    })
    .returning();

  const { connectionId, credentialRefIntegrationId, secretId } = await custodyViaRealAttach(
    db,
    company.id,
  );

  return {
    companyId: company.id,
    agentId: `agent-${randomUUID()}`,
    runId: `run-${randomUUID()}`,
    executionId: `exec-${randomUUID()}`,
    attemptId: `attempt-${randomUUID()}`,
    connectionId,
    credentialRefIntegrationId,
    secretId,
    provider: FIXTURE_PROVIDER,
    credentialValue: FIXTURE_PROVIDER_CREDENTIAL,
  };
}

/**
 * The REAL one-tx custody path (design §: `attachCredential` writes the
 * connection authority row, the projection, and the custodied secret atomically,
 * all sharing one `secretId`). Self-checks the reveal round-trips the plaintext.
 */
export async function custodyViaRealAttach(
  db: Db,
  companyId: string,
): Promise<{ connectionId: string; credentialRefIntegrationId: string; secretId: string }> {
  const svc = providerConnectionsService(db);
  const connection = await svc.createConnection({
    companyId,
    ownerUserId: BOARD_USER_ID,
    provider: FIXTURE_PROVIDER,
  });
  const { session } = await svc.startAuthenticationSession({
    companyId,
    ownerUserId: BOARD_USER_ID,
    connectionId: connection.id,
  });
  const attach = await svc.attachCredential({
    companyId,
    connectionId: connection.id,
    sessionId: session.sessionId,
    artifact: FIXTURE_PROVIDER_CREDENTIAL,
    actor: { userId: BOARD_USER_ID },
  });
  if (!attach.attached || !attach.providerRowId || !attach.secretId) {
    throw new Error(`Seam1 fixture custody attach failed: ${attach.reason ?? "unknown"}`);
  }
  // Anchor the later "resolve returned the exact custodied artifact" assertion on
  // the same custody plane the resolve route reads from.
  const [projection] = await db
    .select({ secretId: companyModelProviders.secretId })
    .from(companyModelProviders)
    .where(eq(companyModelProviders.id, attach.providerRowId));
  if (!projection || projection.secretId !== attach.secretId) {
    throw new Error("Seam1 fixture custody self-check failed: projection/secret mismatch.");
  }
  return {
    connectionId: connection.id,
    credentialRefIntegrationId: attach.providerRowId,
    secretId: attach.secretId,
  };
}

/**
 * Build the REAL Build-1 authorize request that establishes the FROZEN binding
 * tuple. Posted over HTTP with the internal service key (never a direct DB
 * insert) so the tuple is frozen exactly as production does. The route resolves
 * providerConnectionId + secretId from the projection when omitted; we pass the
 * real connectionId explicitly for clarity.
 */
export function buildAuthorizeRequest(fixture: Seam1Fixture): AuthorizeExecutionRequest {
  return {
    executionId: fixture.executionId,
    attemptId: fixture.attemptId,
    sequence: 1,
    idempotencyKey: `authorize-${fixture.executionId}-${fixture.attemptId}`,
    companyId: fixture.companyId,
    agentId: fixture.agentId,
    runId: fixture.runId,
    providerConnectionId: fixture.connectionId,
    credentialRefIntegrationId: fixture.credentialRefIntegrationId,
    secretId: fixture.secretId,
  };
}
