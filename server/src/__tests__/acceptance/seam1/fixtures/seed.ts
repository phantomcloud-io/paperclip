/**
 * SEAM-1 fixtures — seed the durable world the resolve flow references, using
 * the REAL seams that exist on `main`, and DESIGNING IN (as clearly-marked
 * TODOs) the two rows that only exist once `feat/provider-connections-backend`
 * lands here.
 *
 * ── WHAT IS REAL RIGHT NOW (no stub) ─────────────────────────────────────────
 *  • company / agent / goal / issue / active heartbeat run  — real rows.
 *  • the custodied credential                               — pushed through the
 *      REAL secretService (AES-256-GCM at rest) via `secrets.create`, the exact
 *      primitive `attachCredential` calls internally, and proven to round-trip
 *      via `resolveSecretValue`. This is REAL custody, not a stub.
 *  • the company_model_providers projection (status=connected, shared secretId)
 *      — a real row; its `id` is the `credentialRefIntegrationId` the assertion
 *      binds to and the resolve route reads `projection.secretId` from.
 *
 * ── WHAT IS DESIGNED-IN + TODO (absent on `main`) ────────────────────────────
 *  • the `provider_connections` authority row — table not on `main`. The REAL
 *      `attachCredential` writes BOTH the connection AND the projection AND the
 *      secret in ONE tx. Here we custody + project directly; the connection-
 *      authority row + one-tx orchestration land when Build 2 merges. See
 *      `attachCredentialFixtureTODO` for the exact signature to swap in.
 *  • the execution-authorization record — created via the REAL Build-1
 *      `POST /internal/provider-executions/authorize` endpoint (absent on
 *      `main`). See `authorizeExecutionTODO`.
 */

import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companies,
  companyModelProviders,
  goals,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { secretService } from "../../../../services/secrets.js";
import {
  FIXTURE_PROVIDER,
  FIXTURE_PROVIDER_CREDENTIAL,
  FIXTURE_SECRET_NAME,
} from "./fixture-credential.js";
import type { AuthorizeExecutionRequest } from "../contract.js";

export interface Seam1Fixture {
  companyId: string;
  agentId: string;
  runId: string;
  goalId: string;
  issueId: string;
  /** Opaque Phantom control-plane execution identity (not an FK). */
  executionId: string;
  attemptId: string;
  /** company_model_providers.id — the credentialRefIntegrationId the assertion binds to. */
  credentialRefIntegrationId: string;
  /** company_secrets.id — the custodied secret shared by connection + projection. */
  secretId: string;
  provider: string;
  /** The plaintext the resolve endpoint must return (and the leak-audit hunts). */
  credentialValue: string;
}

const BOARD_USER_ID = "seam1-board-user";

/**
 * Seed company/agent/goal/issue/run + REAL custody + REAL connected projection.
 * Returns every id the broker/assertion/leak-audit need. Requires
 * `PAPERCLIP_SECRETS_MASTER_KEY_FILE` (bootPaperclip sets it) so custody +
 * reveal use a stable master key.
 */
export async function seedSeam1Fixture(db: Db): Promise<Seam1Fixture> {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const goalId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();

  await db.insert(companies).values({
    id: companyId,
    name: "Seam1 Acceptance Co",
    status: "active",
    issuePrefix: "S1AC",
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Seam1 provider-lane agent",
    role: "engineer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
    permissions: {},
  });
  await db.insert(goals).values({
    id: goalId,
    companyId,
    title: "Run a provider-lane inference",
    level: "task",
    status: "active",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    goalId,
    title: "Execute a model call through the hardened provider lane",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: agentId,
    assigneeUserId: null,
    createdByUserId: BOARD_USER_ID,
  });
  // An ACTIVE run — the design binds resolution to a live execution/run.
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    invocationSource: "assignment",
    status: "running",
    contextSnapshot: { issueId },
  });

  const { secretId } = await custodyFixtureCredential(db, companyId);
  const credentialRefIntegrationId = await seedConnectedProjection(db, {
    companyId,
    secretId,
    provider: FIXTURE_PROVIDER,
  });

  return {
    companyId,
    agentId,
    runId,
    goalId,
    issueId,
    executionId: `exec-${randomUUID()}`,
    attemptId: `attempt-${randomUUID()}`,
    credentialRefIntegrationId,
    secretId,
    provider: FIXTURE_PROVIDER,
    credentialValue: FIXTURE_PROVIDER_CREDENTIAL,
  };
}

/**
 * Custody the fixture credential through the REAL secretService (the exact
 * `secrets.create` primitive `attachCredential` uses). Encrypts at rest with
 * AES-256-GCM; asserts the plaintext round-trips via `resolveSecretValue` so a
 * later "resolve returned the token" assertion is anchored on real custody.
 */
export async function custodyFixtureCredential(
  db: Db,
  companyId: string,
): Promise<{ secretId: string }> {
  const secrets = secretService(db);
  const created = await secrets.create(
    companyId,
    {
      name: FIXTURE_SECRET_NAME,
      key: `provider-connection-${randomUUID()}`,
      provider: "local_encrypted",
      value: FIXTURE_PROVIDER_CREDENTIAL,
      managedMode: "paperclip_managed",
      description: "Seam-1 acceptance fixture credential (FAKE; deliberately custodied).",
    },
    { userId: BOARD_USER_ID },
  );
  const revealed = await secrets.resolveSecretValue(companyId, created.id, "latest");
  if (revealed !== FIXTURE_PROVIDER_CREDENTIAL) {
    throw new Error("Seam1 fixture custody self-check failed: reveal did not round-trip the credential.");
  }
  return { secretId: created.id };
}

/**
 * Seed the connected company_model_providers projection sharing the custodied
 * secretId. On `main` this table has no `providerConnectionId` column yet; when
 * Build 2 lands, add `providerConnectionId` here to satisfy the projection-
 * integrity check (design §3.7: projection.providerConnectionId === connection
 * AND projection.secretId === connection.secretId).
 */
export async function seedConnectedProjection(
  db: Db,
  input: { companyId: string; secretId: string; provider: string },
): Promise<string> {
  const id = randomUUID();
  await db.insert(companyModelProviders).values({
    id,
    companyId: input.companyId,
    provider: input.provider,
    status: "connected",
    secretId: input.secretId,
    config: {},
    isDefault: true,
    // TODO(build2): providerConnectionId: <provider_connections.id> once the
    // authority row + column exist here — required for PROJECTION_INTEGRITY.
  });
  return id;
}

// ---------------------------------------------------------------------------
// DESIGNED-IN, TODO (need the merged Build 1/2 source on this base).
// ---------------------------------------------------------------------------

/**
 * TODO(build2): replace `custodyFixtureCredential` + `seedConnectedProjection`
 * with the REAL one-tx custody path once `provider_connections` exists here:
 *
 *   import { providerConnectionsService } from "../../../../services/provider-connections.js";
 *   const svc = providerConnectionsService(db);        // real secretService inside
 *   const conn = await svc.createConnection({ companyId, provider, authenticationMethod, ... });
 *   const session = await svc.startAuthenticationSession({ companyId, connectionId: conn.id, ... });
 *   const { attached, secretId, providerRowId } = await svc.attachCredential({
 *     companyId, connectionId: conn.id, sessionId: session.sessionId,
 *     artifact: FIXTURE_PROVIDER_CREDENTIAL, actor: { userId: BOARD_USER_ID },
 *   });
 *   // providerRowId === company_model_providers.id === credentialRefIntegrationId
 *
 * This writes the connection authority row, the projection, and the custodied
 * secret atomically — the faithful fixture once the table is present.
 */
export const attachCredentialFixtureTODO = true;

/**
 * TODO(build1): create the execution-authorization record via the REAL
 * `POST /internal/provider-executions/authorize` endpoint over HTTP (not a DB
 * insert) so the FROZEN binding tuple is established exactly as production does:
 *
 *   await fetch(`${paperclipBaseUrl}${PROVIDER_EXECUTIONS_ROUTES.authorize}`, {
 *     method: "POST",
 *     headers: { "content-type": "application/json",
 *                [INTERNAL_SERVICE_KEY_HEADER]: serviceKey },
 *     body: JSON.stringify(buildAuthorizeRequest(fixture)),
 *   });
 *
 * `checkAuthorized({executionId, attemptId})` then gates the resolve route.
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
    providerConnectionId: null, // TODO(build2): the provider_connections.id
    credentialRefIntegrationId: fixture.credentialRefIntegrationId,
    secretId: fixture.secretId,
  };
}
