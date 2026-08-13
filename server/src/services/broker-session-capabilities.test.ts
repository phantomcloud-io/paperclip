import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  brokerSessionCapabilities,
  companyModelProviders,
  createDb,
  getEmbeddedPostgresTestSupport,
  providerConnections,
  providerResolutionJtis,
  startEmbeddedPostgresTestDatabase,
  type Db,
  type EmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { brokerSessionCapabilityService } from "./broker-session-capabilities.js";
import { providerExecutionAuthorizationService } from "./provider-execution-authorizations.js";
import { ASSERTION_ACTION, ASSERTION_AUD } from "./provider-assertion-verifier.js";
import type { ProviderResolveAssertionClaims } from "./provider-assertion-verifier.js";
import {
  seedSeam1Fixture,
  type Seam1Fixture,
} from "../__tests__/acceptance/seam1/fixtures/seed.js";

/**
 * Service-level security proof for the two-stage capability (redeem +
 * authorize-request + terminate revocation), against a REAL embedded Postgres and
 * the REAL AES-256-GCM custody (via `seedSeam1Fixture`'s one-tx attach). The
 * assertion signature is verified at the ROUTE (covered separately); here we call
 * the service with already-verified claims to prove the transaction logic:
 * atomic redeem, jti single-use, one-capability-per-authorization, the live
 * fail-closed decision, and terminate-revokes-on-the-same-row.
 */

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping broker-session-capabilities service tests: ${support.reason ?? "unsupported"}`);
}

describeDb("brokerSessionCapabilityService (redeem / authorize-request / revoke)", () => {

/** Mandatory redeem scopes — Claude Messages path (default for anthropic fixture). */
const CLAUDE_SCOPES = {
  permittedModels: ["claude-opus-4-8"],
  permittedOps: ["messages"],
} as const;
const CODEX_SCOPES = {
  permittedModels: ["gpt-5"],
  permittedOps: ["responses"],
} as const;

/** Mutable copies for RedeemInput (string[]) — keep the const fixtures immutable. */
const claudeRedeemScopes = () => ({
  permittedModels: [...CLAUDE_SCOPES.permittedModels],
  permittedOps: [...CLAUDE_SCOPES.permittedOps],
});
const codexRedeemScopes = () => ({
  permittedModels: [...CODEX_SCOPES.permittedModels],
  permittedOps: [...CODEX_SCOPES.permittedOps],
});

  let db!: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;
  let secretsDir: string | null = null;
  const savedMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;

  beforeAll(async () => {
    // Real custody needs a master key file path (generated-if-absent), exactly as
    // the acceptance boot does.
    secretsDir = mkdtempSync(path.join(os.tmpdir(), "bsc-secrets-"));
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsDir, "master.key");
    tempDb = await startEmbeddedPostgresTestDatabase("bsc-service-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
    if (savedMasterKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = savedMasterKey;
  });

  function claimsFor(
    fixture: Seam1Fixture,
    overrides: Partial<ProviderResolveAssertionClaims> = {},
  ): ProviderResolveAssertionClaims {
    const now = Math.floor(Date.now() / 1000);
    return {
      executionId: fixture.executionId,
      attemptId: fixture.attemptId,
      companyId: fixture.companyId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      jti: `jti-${randomUUID()}`,
      iat: now,
      exp: now + 60,
      aud: ASSERTION_AUD,
      iss: "seam1-test-issuer",
      action: ASSERTION_ACTION,
      ...overrides,
    };
  }

  /** Seed a fixture + freeze a live authorization for it (the redeem precondition). */
  async function setupLive(overrides?: { attemptId?: string }) {
    const fixture = await seedSeam1Fixture(db);
    if (overrides?.attemptId) fixture.attemptId = overrides.attemptId;
    const authz = providerExecutionAuthorizationService(db);
    await authz.authorize({
      executionId: fixture.executionId,
      attemptId: fixture.attemptId,
      sequence: 1,
      idempotencyKey: `authorize-${fixture.executionId}-${fixture.attemptId}`,
      companyId: fixture.companyId,
      providerConnectionId: fixture.connectionId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      secretId: fixture.secretId,
    });
    return { fixture, service: brokerSessionCapabilityService(db), authz };
  }

  // ─────────────────────────── redeem (impl B) ───────────────────────────

  it("redeems a live authorization into one capability and consumes the jti atomically", async () => {
    const { fixture, service } = await setupLive();
    const claims = claimsFor(fixture);

    const result = await service.redeem({ claims, runtime: "claude", ...claudeRedeemScopes() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // capability = <tokenId>.<secret>; only the digest is stored.
    const [tokenId, secret] = result.capability.split(".");
    expect(tokenId).toMatch(/^bsc_/);
    expect(secret.length).toBeGreaterThan(20);
    expect(result.provider).toBe("anthropic");
    expect(result.runtime).toBe("claude");

    const [row] = await db
      .select()
      .from(brokerSessionCapabilities)
      .where(eq(brokerSessionCapabilities.tokenId, tokenId));
    expect(row.state).toBe("active");
    expect(row.digest).toBe(createHash("sha256").update(secret).digest("hex"));
    // The stored digest is NOT the secret and NOT the provider credential.
    expect(row.digest).not.toContain(secret);
    expect(row.digest).not.toContain(fixture.credentialValue);

    // The assertion's jti is now spent (single-use).
    const jtis = await db
      .select()
      .from(providerResolutionJtis)
      .where(eq(providerResolutionJtis.jti, claims.jti));
    expect(jtis).toHaveLength(1);
  });

  it("rejects a replayed assertion (same jti) as replay", async () => {
    const { fixture, service } = await setupLive();
    const claims = claimsFor(fixture);
    const first = await service.redeem({ claims, runtime: "claude", ...claudeRedeemScopes() });
    expect(first.ok).toBe(true);

    const replay = await service.redeem({ claims, runtime: "claude", ...claudeRedeemScopes() });
    expect(replay).toEqual({ ok: false, reason: "replay" });
  });

  it("rejects a second redeem of the same authorization (fresh jti) as already_redeemed", async () => {
    const { fixture, service } = await setupLive();
    const first = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(first.ok).toBe(true);

    // A DIFFERENT assertion (new jti) but the SAME authorization ⇒ authorization_id
    // unique index blocks the second capability.
    const second = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(second).toEqual({ ok: false, reason: "already_redeemed" });
  });

  it("fails closed when the authorization is not live (terminated before redeem)", async () => {
    const { fixture, service, authz } = await setupLive();
    await authz.terminate({ executionId: fixture.executionId, attemptId: fixture.attemptId });

    const result = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(result).toEqual({ ok: false, reason: "not_live" });
  });

  it("fails closed on a binding mismatch (assertion names a foreign credentialRefIntegrationId)", async () => {
    const { fixture, service } = await setupLive();
    const claims = claimsFor(fixture, { credentialRefIntegrationId: randomUUID() });
    const result = await service.redeem({ claims, runtime: "claude", ...claudeRedeemScopes() });
    expect(result).toEqual({ ok: false, reason: "binding_mismatch" });
  });

  it("fails closed when the projection is no longer connected", async () => {
    const { fixture, service } = await setupLive();
    await db
      .update(companyModelProviders)
      .set({ status: "disconnected" })
      .where(eq(companyModelProviders.id, fixture.credentialRefIntegrationId));

    const result = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(result).toEqual({ ok: false, reason: "not_connected" });
  });

  // ─────────────────── authorize-request (impl C) ────────────────────────

  it("authorize-request returns the request-local provider credential for a valid capability", async () => {
    const { fixture, service } = await setupLive();
    const redeemed = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    const decision = await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.token).toBe(fixture.credentialValue);
    // The seam1 fixture connects via oauth, so tokenType is derived accordingly.
    expect(decision.tokenType).toBe("provider_oauth_token");
    expect(decision.provider).toBe("anthropic");
    expect(decision.runtime).toBe("claude");
    expect(decision.executionId).toBe(fixture.executionId);
    expect(decision.attemptId).toBe(fixture.attemptId);
  });

  it("authorize-request fails closed for any non-active connection status (positive allowlist)", async () => {
    const { fixture, service } = await setupLive();
    const redeemed = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    // The happy path first — confirms the seeded connection is genuinely `active`.
    expect((await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" })).ok).toBe(true);

    // Every non-active status (incl. mid-revocation, stale, and an unknown future
    // value) FAILS CLOSED — not just the two old denylist entries.
    for (const status of ["revoking", "reauth_required", "pending", "some_future_status"]) {
      await db
        .update(providerConnections)
        .set({ status })
        .where(eq(providerConnections.id, fixture.connectionId));
      const decision = await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" });
      expect(decision).toEqual({ ok: false, reason: "not_connected" });
    }

    // Restoring to active resolves again (proves it was the status, not another gate).
    await db
      .update(providerConnections)
      .set({ status: "active" })
      .where(eq(providerConnections.id, fixture.connectionId));
    expect((await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" })).ok).toBe(true);
  });

  it("authorize-request rejects a tampered secret / unknown token / malformed capability", async () => {
    const { fixture, service } = await setupLive();
    const redeemed = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;
    const [tokenId] = redeemed.capability.split(".");

    for (const bad of [
      `${tokenId}.not-the-real-secret`,
      `bsc_does-not-exist.whatever`,
      "no-dot-here",
      "",
    ]) {
      const d = await service.authorizeRequest({ capability: bad, model: "claude-opus-4-8", op: "messages" });
      expect(d).toEqual({ ok: false, reason: "capability_invalid" });
    }
  });

  it("authorize-request fails closed for an expired capability (server-time bound)", async () => {
    const { fixture, service } = await setupLive();
    // Mint with a 1ms capability lifetime; the authorization itself stays live.
    const redeemed = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", capabilityTtlMs: 1, ...claudeRedeemScopes() });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    const decision = await service.authorizeRequest({
      capability: redeemed.capability,
      now: new Date(Date.now() + 60_000),
    });
    expect(decision).toEqual({ ok: false, reason: "capability_expired" });
  });

  it("authorize-request enforces the permitted-models scope", async () => {
    const { fixture, service } = await setupLive();
    const redeemed = await service.redeem({
      claims: claimsFor(fixture),
      runtime: "claude",
      ...claudeRedeemScopes(),
    });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    const denied = await service.authorizeRequest({ capability: redeemed.capability, model: "some-other-model" });
    expect(denied).toEqual({ ok: false, reason: "model_not_permitted" });

    const allowed = await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" });
    expect(allowed.ok).toBe(true);
  });

  // ──────────────── terminate revocation (impl D) ────────────────────────

  it("terminate revokes the capability on the same row: the next authorize-request fails closed", async () => {
    const { fixture, service, authz } = await setupLive();
    const redeemed = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    // Before terminate: the capability authorizes.
    const before = await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" });
    expect(before.ok).toBe(true);

    // Committed terminate must revoke the capability.
    await authz.terminate({ executionId: fixture.executionId, attemptId: fixture.attemptId });

    const [row] = await db
      .select()
      .from(brokerSessionCapabilities)
      .where(eq(brokerSessionCapabilities.tokenId, redeemed.capability.split(".")[0]));
    expect(row.state).toBe("revoked");
    expect(row.revokedAt).toBeInstanceOf(Date);

    const after = await service.authorizeRequest({ capability: redeemed.capability, model: "claude-opus-4-8", op: "messages" });
    expect(after).toEqual({ ok: false, reason: "revoked" });
  });

  it("serializes a concurrent redeem vs terminate on the same row (no live capability survives a committed terminate)", async () => {
    // Run the race several times to exercise both interleavings.
    for (let i = 0; i < 6; i++) {
      const { fixture, service, authz } = await setupLive({ attemptId: `race-${i}-${randomUUID()}` });
      const claims = claimsFor(fixture);

      const [redeemResult] = await Promise.all([
        service.redeem({ claims, runtime: "claude", ...claudeRedeemScopes() }),
        authz.terminate({ executionId: fixture.executionId, attemptId: fixture.attemptId }),
      ]);

      // Whatever the interleaving, there must be NO usable capability afterwards.
      if (redeemResult.ok) {
        // redeem won the lock first ⇒ terminate then revoked the just-minted capability.
        const decision = await service.authorizeRequest({ capability: redeemResult.capability, model: "claude-opus-4-8", op: "messages" });
        expect(decision).toEqual({ ok: false, reason: "revoked" });
        const [row] = await db
          .select()
          .from(brokerSessionCapabilities)
          .where(eq(brokerSessionCapabilities.tokenId, redeemResult.capability.split(".")[0]));
        expect(row.state).toBe("revoked");
      } else {
        // terminate won the lock first ⇒ redeem saw a non-live authorization.
        expect(redeemResult).toEqual({ ok: false, reason: "not_live" });
        const rows = await db
          .select()
          .from(brokerSessionCapabilities)
          .where(eq(brokerSessionCapabilities.authorizationId, fixture.credentialRefIntegrationId));
        // (no capability was minted for this authorization)
        expect(rows.every((r) => r.state !== "active")).toBe(true);
      }
    }
  });

  it("retry (a new attempt) yields a DISTINCT capability, independent of the prior one", async () => {
    const { fixture, service } = await setupLive();
    const first = await service.redeem({ claims: claimsFor(fixture), runtime: "claude", ...claudeRedeemScopes() });
    expect(first.ok).toBe(true);

    // New attempt for the SAME execution ⇒ new authorization ⇒ new capability.
    const attempt2 = `attempt-${randomUUID()}`;
    const authz = providerExecutionAuthorizationService(db);
    await authz.authorize({
      executionId: fixture.executionId,
      attemptId: attempt2,
      sequence: 1,
      idempotencyKey: `authorize-${fixture.executionId}-${attempt2}`,
      companyId: fixture.companyId,
      providerConnectionId: fixture.connectionId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      secretId: fixture.secretId,
    });
    const second = await service.redeem({
      claims: claimsFor(fixture, { attemptId: attempt2 }),
      runtime: "claude",
      ...claudeRedeemScopes(),
    });
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.capability).not.toBe(first.capability);
  });

  it("authorize-request denies empty frozen permittedModels/permittedOps (legacy/default rows)", async () => {
    // Mutation proof: redeem no longer mints empty scopes, but the DB default is
    // still []. Plant an active capability with empty arrays and prove authorize
    // fails closed (reverting the length===0 deny would otherwise stay green).
    const { fixture, service } = await setupLive();
    const live = await service.redeem({
      claims: claimsFor(fixture),
      runtime: "claude",
      ...claudeRedeemScopes(),
    });
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    const tokenId = live.capability.split(".")[0];

    await db
      .update(brokerSessionCapabilities)
      .set({ permittedModels: [], permittedOps: [] })
      .where(eq(brokerSessionCapabilities.tokenId, tokenId));

    expect(
      await service.authorizeRequest({
        capability: live.capability,
        model: "claude-opus-4-8",
        op: "messages",
      }),
    ).toEqual({ ok: false, reason: "model_not_permitted" });

    // Empty models with nonempty ops still denies on models first; also prove
    // empty ops alone denies after restoring models.
    await db
      .update(brokerSessionCapabilities)
      .set({ permittedModels: ["claude-opus-4-8"], permittedOps: [] })
      .where(eq(brokerSessionCapabilities.tokenId, tokenId));
    expect(
      await service.authorizeRequest({
        capability: live.capability,
        model: "claude-opus-4-8",
        op: "messages",
      }),
    ).toEqual({ ok: false, reason: "op_not_permitted" });
  });

  it("redeem rejects absent, empty, or whitespace-only permittedModels/permittedOps", async () => {
    const { fixture, service } = await setupLive();
    const claims = claimsFor(fixture);
    const cases: Array<{
      permittedModels?: string[];
      permittedOps?: string[];
      runtime?: string;
    }> = [
      { permittedOps: ["messages"] }, // missing models
      { permittedModels: ["claude-opus-4-8"] }, // missing ops
      { permittedModels: [], permittedOps: ["messages"] },
      { permittedModels: ["claude-opus-4-8"], permittedOps: [] },
      { permittedModels: ["  "], permittedOps: ["messages"] },
      { permittedModels: ["claude-opus-4-8"], permittedOps: ["\t"] },
    ];
    for (const bad of cases) {
      const result = await service.redeem({
        claims,
        runtime: "claude",
        permittedModels: bad.permittedModels ?? [],
        permittedOps: bad.permittedOps ?? [],
      });
      expect(result).toEqual({ ok: false, reason: "scope_invalid" });
    }
  });

  it("Claude→messages and Codex→responses scopes authorize only the pinned op", async () => {
    const { fixture, service } = await setupLive();
    const claude = await service.redeem({
      claims: claimsFor(fixture),
      runtime: "claude",
      ...claudeRedeemScopes(),
    });
    expect(claude.ok).toBe(true);
    if (!claude.ok) return;
    expect(
      await service.authorizeRequest({
        capability: claude.capability,
        model: "claude-opus-4-8",
        op: "messages",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await service.authorizeRequest({
        capability: claude.capability,
        model: "claude-opus-4-8",
        op: "responses",
      }),
    ).toEqual({ ok: false, reason: "op_not_permitted" });

    // Fresh authorization for Codex-shaped scope on a new attempt.
    const attempt2 = `codex-${randomUUID()}`;
    const authz = providerExecutionAuthorizationService(db);
    await authz.authorize({
      executionId: fixture.executionId,
      attemptId: attempt2,
      sequence: 1,
      idempotencyKey: `authorize-${fixture.executionId}-${attempt2}`,
      companyId: fixture.companyId,
      providerConnectionId: fixture.connectionId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      secretId: fixture.secretId,
    });
    const codex = await service.redeem({
      claims: claimsFor(fixture, { attemptId: attempt2 }),
      runtime: "codex",
      ...codexRedeemScopes(),
    });
    expect(codex.ok).toBe(true);
    if (!codex.ok) return;
    expect(
      await service.authorizeRequest({
        capability: codex.capability,
        model: "gpt-5",
        op: "responses",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await service.authorizeRequest({
        capability: codex.capability,
        model: "gpt-5",
        op: "messages",
      }),
    ).toEqual({ ok: false, reason: "op_not_permitted" });
  });

});
