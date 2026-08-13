/**
 * BROKER-SESSIONS ROUTE ACCEPTANCE — the two-stage capability over the REAL
 * Phantom↔Paperclip HTTP boundary, REAL custody, and the REAL instrumentation
 * sandwich, with the leak-audit guardrail.
 *
 * Proves, end to end through the real routes:
 *   • signed-assertion /redeem happy path → one capability;
 *   • /authorize-request returns the exact custodied credential;
 *   • Layer-1 M2M: no/!wrong service key ⇒ 401 on BOTH endpoints;
 *   • the assertion/binding failure matrix (bad sig / expired / wrong aud / wrong
 *     iss / replayed jti / foreign execution / foreign company / foreign
 *     credentialRef / terminated authz / disconnected connection);
 *   • capability failures (invalid capability, revoked-after-terminate);
 *   • the custodied credential AND the capability secret never leak into any
 *     instrumentation surface outside their sanctioned response bodies.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { companyModelProviders } from "@paperclipai/db";
import { bootPaperclip, paperclipBootSupport, type BootedPaperclip } from "./boot/paperclip-server.js";
import { installLeakAudit, LEAK_SOURCES, type LeakAudit } from "./leak-audit/leak-audit.js";
import {
  buildAssertionClaims,
  generateAssertionKeyPair,
  generateServiceKey,
  signAssertion,
  type AssertionKeyPair,
  type RequiredAssertionBinding,
  type SignAssertionOptions,
  type AssertionClaimOverrides,
} from "./fixtures/keys.js";
import { buildAuthorizeRequest, seedSeam1Fixture, type Seam1Fixture } from "./fixtures/seed.js";
import { providerExecutionRoutes } from "../../../routes/provider-executions.js";
import { brokerSessionRoutes } from "../../../routes/broker-sessions.js";
import { ASSERTION_HEADER, INTERNAL_SERVICE_KEY_HEADER, PROVIDER_EXECUTIONS_ROUTES } from "./contract.js";

const ASSERTION_ISSUER = "phantom-api-seam1-test";
const CAPABILITY_HEADER = "x-broker-session-capability";
const REDEEM_URL = (base: string) => `${base}/internal/broker-sessions/redeem`;

const DEFAULT_REDEEM_SCOPES = {
  permittedModels: ["claude-opus-4-8"],
  permittedOps: ["messages"],
} as const;

const AUTHORIZE_REQUEST_URL = (base: string) => `${base}/internal/broker-sessions/authorize-request`;

const bootSupport = await paperclipBootSupport();
const describeBoot = bootSupport.supported ? describe : describe.skip;
if (!bootSupport.supported) {
  console.warn(`Skipping broker-sessions route acceptance: ${bootSupport.reason ?? "embedded Postgres unavailable"}`);
}

describeBoot("broker-sessions route acceptance (real HTTP + real custody + leak-audit)", () => {
  let booted!: BootedPaperclip;
  let keys!: AssertionKeyPair;
  let serviceKey!: string;
  let audit!: LeakAudit;

  const nowSec = () => Math.floor(Date.now() / 1000);

  function bindingOf(fixture: Seam1Fixture, over: Partial<RequiredAssertionBinding> = {}): RequiredAssertionBinding {
    return {
      executionId: fixture.executionId,
      attemptId: fixture.attemptId,
      companyId: fixture.companyId,
      credentialRefIntegrationId: fixture.credentialRefIntegrationId,
      issuer: ASSERTION_ISSUER,
      ...over,
    };
  }

  async function postAuthorize(body: Record<string, unknown>) {
    const res = await fetch(`${booted.baseUrl}${PROVIDER_EXECUTIONS_ROUTES.authorize}`, {
      method: "POST",
      headers: { "content-type": "application/json", [INTERNAL_SERVICE_KEY_HEADER]: serviceKey },
      body: JSON.stringify(body),
    });
    return res.status;
  }

  async function postTerminate(executionId: string, attemptId: string) {
    const res = await fetch(`${booted.baseUrl}${PROVIDER_EXECUTIONS_ROUTES.terminate}`, {
      method: "POST",
      headers: { "content-type": "application/json", [INTERNAL_SERVICE_KEY_HEADER]: serviceKey },
      body: JSON.stringify({ executionId, attemptId }),
    });
    return res.status;
  }

  /** Seed custody + freeze the binding via the REAL authorize endpoint. */
  async function seedResolvable() {
    const fixture = await seedSeam1Fixture(booted.db);
    expect(await postAuthorize(buildAuthorizeRequest(fixture))).toBe(200);
    return fixture;
  }

  interface RedeemOpts {
    omitServiceKey?: boolean;
    serviceKeyOverride?: string;
    omitAssertion?: boolean;
    assertionKeys?: AssertionKeyPair;
    claimOverrides?: AssertionClaimOverrides;
    signOptions?: SignAssertionOptions;
    presignedToken?: string;
    runtime?: string;
    label?: string;
    permittedModels?: string[];
    permittedOps?: string[];
    omitScopes?: boolean;
    bodyOverride?: Record<string, unknown>;
  }

  async function postRedeem(binding: RequiredAssertionBinding, opts: RedeemOpts = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!opts.omitServiceKey) headers[INTERNAL_SERVICE_KEY_HEADER] = opts.serviceKeyOverride ?? serviceKey;
    if (opts.presignedToken !== undefined) {
      headers[ASSERTION_HEADER] = opts.presignedToken;
    } else if (!opts.omitAssertion) {
      const claims = buildAssertionClaims(binding, opts.claimOverrides ?? {});
      headers[ASSERTION_HEADER] = signAssertion(opts.assertionKeys ?? keys, claims, opts.signOptions ?? {}).token;
    }
    const redeemBody =
      opts.bodyOverride ??
      (opts.omitScopes
        ? { runtime: opts.runtime ?? "claude" }
        : {
            runtime: opts.runtime ?? "claude",
            permittedModels: opts.permittedModels ?? [...DEFAULT_REDEEM_SCOPES.permittedModels],
            permittedOps: opts.permittedOps ?? [...DEFAULT_REDEEM_SCOPES.permittedOps],
          });
    const res = await fetch(REDEEM_URL(booted.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(redeemBody),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    audit.recordResponseBody(opts.label ?? `redeem:${res.status}`, body);
    return { status: res.status, body };
  }

  async function postAuthorizeRequest(
    capability: string | undefined,
    opts: { omitServiceKey?: boolean; model?: string; op?: string; label?: string } = {},
  ) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!opts.omitServiceKey) headers[INTERNAL_SERVICE_KEY_HEADER] = serviceKey;
    if (capability !== undefined) headers[CAPABILITY_HEADER] = capability;
    const payload: Record<string, string> = {};
    if (opts.model !== undefined) {
      if (opts.model) payload.model = opts.model;
    } else {
      payload.model = "claude-opus-4-8";
    }
    if (opts.op !== undefined) {
      if (opts.op) payload.op = opts.op;
    } else {
      payload.op = "messages";
    }
    const res = await fetch(AUTHORIZE_REQUEST_URL(booted.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    audit.recordResponseBody(opts.label ?? `authorize-request:${res.status}`, body);
    return { status: res.status, body };
  }

  beforeAll(async () => {
    keys = generateAssertionKeyPair("ES256");
    serviceKey = generateServiceKey();
    booted = await bootPaperclip({
      serviceKeys: [serviceKey],
      assertion: { publicKeyPem: keys.publicKeyPem, kid: keys.kid, alg: keys.alg, issuer: ASSERTION_ISSUER },
      mountInternalRoutes: (app, db) => {
        app.use("/internal/provider-executions", providerExecutionRoutes(db));
        app.use("/internal/broker-sessions", brokerSessionRoutes(db));
      },
    });
    audit = installLeakAudit();
  }, 60_000);

  afterAll(async () => {
    await audit?.uninstall();
    await booted?.close();
  });

  // ─────────────────────────── happy path ───────────────────────────

  it("signed-assertion redeem → capability → authorize-request returns the exact custodied credential", async () => {
    const fixture = await seedResolvable();
    const redeem = await postRedeem(bindingOf(fixture), { label: "redeem:200:happy" });
    expect(redeem.status).toBe(200);
    const capability = redeem.body?.capability as string;
    expect(capability).toMatch(/^bsc_.+\..+/);
    expect(redeem.body?.provider).toBe("anthropic");
    expect(redeem.body?.runtime).toBe("claude");
    // The provider credential is NOT in the redeem body (only the capability is).
    expect(JSON.stringify(redeem.body)).not.toContain(fixture.credentialValue);

    const decision = await postAuthorizeRequest(capability, { label: "authorize-request:200:happy" });
    expect(decision.status).toBe(200);
    expect(decision.body?.token).toBe(fixture.credentialValue);
    expect(decision.body?.provider).toBe("anthropic");
    expect(decision.body?.executionId).toBe(fixture.executionId);
  });

  // ─────────────────────────── Layer-1 M2M ───────────────────────────

  it("rejects both endpoints without a service key, and with a wrong service key (401)", async () => {
    const fixture = await seedResolvable();

    const noKeyRedeem = await postRedeem(bindingOf(fixture), { omitServiceKey: true });
    expect(noKeyRedeem.status).toBe(401);
    expect(noKeyRedeem.body?.code).toBe("SERVICE_AUTH_INVALID");

    const wrongKeyRedeem = await postRedeem(bindingOf(fixture), { serviceKeyOverride: "worker-jwt-not-a-service-key" });
    expect(wrongKeyRedeem.status).toBe(401);
    expect(wrongKeyRedeem.body?.code).toBe("SERVICE_AUTH_INVALID");

    // authorize-request is equally gated (use a dummy capability — auth runs first).
    const noKeyAuth = await postAuthorizeRequest("bsc_x.y", { omitServiceKey: true });
    expect(noKeyAuth.status).toBe(401);
    expect(noKeyAuth.body?.code).toBe("SERVICE_AUTH_INVALID");
  });

  // ─────────────────── assertion / binding failure matrix ───────────────────

  it("redeem fails closed across the assertion + binding matrix", async () => {
    const fixture = await seedResolvable();
    const binding = bindingOf(fixture);

    // (a) tampered signature ⇒ ASSERTION_INVALID (401)
    const badSig = await postRedeem(binding, { signOptions: { tamperSignature: true } });
    expect(badSig.status).toBe(401);
    expect(badSig.body?.code).toBe("ASSERTION_INVALID");

    // (b) expired ⇒ ASSERTION_INVALID (401)
    const expired = await postRedeem(binding, { claimOverrides: { nowSeconds: nowSec() - 1000, ttlSeconds: 60 } });
    expect(expired.status).toBe(401);
    expect(expired.body?.code).toBe("ASSERTION_INVALID");

    // (c) wrong audience ⇒ ASSERTION_INVALID (401)
    const badAud = await postRedeem(binding, { claimOverrides: { aud: "paperclip://not-the-audience" } });
    expect(badAud.status).toBe(401);
    expect(badAud.body?.code).toBe("ASSERTION_INVALID");

    // (d) wrong issuer ⇒ ASSERTION_INVALID (401)
    const badIss = await postRedeem(bindingOf(fixture, { issuer: "some-other-issuer" }));
    expect(badIss.status).toBe(401);
    expect(badIss.body?.code).toBe("ASSERTION_INVALID");

    // (e) foreign execution (no authorization) ⇒ EXECUTION_NOT_LIVE (403)
    const foreignExec = await postRedeem(bindingOf(fixture, { executionId: `exec-${randomUUID()}` }));
    expect(foreignExec.status).toBe(403);
    expect(foreignExec.body?.code).toBe("EXECUTION_NOT_LIVE");

    // (f) foreign company ⇒ EXECUTION_BINDING_MISMATCH (403)
    const foreignCompany = await postRedeem(binding, { claimOverrides: { companyId: randomUUID() } });
    expect(foreignCompany.status).toBe(403);
    expect(foreignCompany.body?.code).toBe("EXECUTION_BINDING_MISMATCH");

    // (g) foreign credentialRefIntegrationId ⇒ EXECUTION_BINDING_MISMATCH (403)
    const foreignCred = await postRedeem(binding, { claimOverrides: { credentialRefIntegrationId: randomUUID() } });
    expect(foreignCred.status).toBe(403);
    expect(foreignCred.body?.code).toBe("EXECUTION_BINDING_MISMATCH");
  });

  it("replayed assertion (same jti) ⇒ ASSERTION_REPLAY on the second redeem", async () => {
    const fixture = await seedResolvable();
    const claims = buildAssertionClaims(bindingOf(fixture));
    const token = signAssertion(keys, claims).token;

    const first = await postRedeem(bindingOf(fixture), { presignedToken: token });
    expect(first.status).toBe(200);
    const second = await postRedeem(bindingOf(fixture), { presignedToken: token });
    expect(second.status).toBe(409);
    expect(second.body?.code).toBe("ASSERTION_REPLAY");
  });

  it("terminated authorization ⇒ EXECUTION_NOT_LIVE; disconnected connection ⇒ CONNECTION_NOT_CONNECTED", async () => {
    const terminated = await seedResolvable();
    expect(await postTerminate(terminated.executionId, terminated.attemptId)).toBe(200);
    const afterTerminate = await postRedeem(bindingOf(terminated));
    expect(afterTerminate.status).toBe(403);
    expect(afterTerminate.body?.code).toBe("EXECUTION_NOT_LIVE");

    const disconnected = await seedResolvable();
    await booted.db
      .update(companyModelProviders)
      .set({ status: "disconnected" })
      .where(eq(companyModelProviders.id, disconnected.credentialRefIntegrationId));
    const afterDisconnect = await postRedeem(bindingOf(disconnected));
    expect(afterDisconnect.status).toBe(409);
    expect(afterDisconnect.body?.code).toBe("CONNECTION_NOT_CONNECTED");
  });

  // ─────────────────── capability failures ───────────────────

  it("authorize-request rejects an invalid capability and a revoked-after-terminate capability", async () => {
    const fixture = await seedResolvable();
    const redeem = await postRedeem(bindingOf(fixture));
    const capability = redeem.body?.capability as string;

    // Invalid capability (tampered secret) ⇒ CAPABILITY_INVALID (401).
    const [tokenId] = capability.split(".");
    const tampered = await postAuthorizeRequest(`${tokenId}.not-the-secret`);
    expect(tampered.status).toBe(401);
    expect(tampered.body?.code).toBe("CAPABILITY_INVALID");

    // Works before terminate.
    expect((await postAuthorizeRequest(capability)).status).toBe(200);

    // Committed terminate revokes the capability ⇒ next authorize-request 403 revoked.
    expect(await postTerminate(fixture.executionId, fixture.attemptId)).toBe(200);
    const afterTerminate = await postAuthorizeRequest(capability, { label: "authorize-request:403:revoked" });
    expect(afterTerminate.status).toBe(403);
    expect(afterTerminate.body?.code).toBe("CAPABILITY_REVOKED");
  });

  // ─────────────────── secret non-disclosure ───────────────────

  it("neither the custodied credential nor the capability secret leaks into any instrumentation surface", async () => {
    const fixture = await seedResolvable();
    const redeem = await postRedeem(bindingOf(fixture), { label: "redeem:200:leakcheck" });
    const capability = redeem.body?.capability as string;
    const capabilitySecret = capability.split(".")[1];
    await postAuthorizeRequest(capability, { label: "authorize-request:200:leakcheck" });

    // The provider credential may appear ONLY in the sanctioned authorize-request
    // 200 bodies (the broker's credential channel). Nowhere else — no logs, no
    // stdout/stderr, no console, no error bodies.
    // The sanctioned channel is ANY authorize-request 200 body (the broker's
    // credential delivery). Error bodies (401/403) carry no credential, so they
    // are deliberately NOT allowed — a leak there would still fail.
    const credCheck = audit.assertNoCredentialLeak(fixture.credentialValue, [
      { source: LEAK_SOURCES.responseBody, label: "authorize-request:200", reason: "sanctioned broker credential channel" },
      { source: LEAK_SOURCES.responseBody, label: "authorize-request:200:happy", reason: "sanctioned broker credential channel" },
      { source: LEAK_SOURCES.responseBody, label: "authorize-request:200:leakcheck", reason: "sanctioned broker credential channel" },
    ]);
    // The instrumentation was actually exercised (not silently empty).
    expect(credCheck.sourcesTouched.length).toBeGreaterThan(0);

    // The capability secret may appear ONLY in the sanctioned redeem 200 bodies.
    audit.assertNoCredentialLeak(capabilitySecret, [
      { source: LEAK_SOURCES.responseBody, label: "redeem:200:leakcheck", reason: "sanctioned capability delivery channel" },
      { source: LEAK_SOURCES.responseBody, label: "redeem:200:happy", reason: "sanctioned capability delivery channel" },
    ]);
  });

  it("redeem rejects missing, empty, or whitespace-only permittedModels/permittedOps (400)", async () => {
    const fixture = await seedResolvable();
    const binding = bindingOf(fixture);

    const missing = await postRedeem(binding, { omitScopes: true, label: "redeem:400:missing-scopes" });
    expect(missing.status).toBe(400);

    const emptyModels = await postRedeem(binding, {
      permittedModels: [],
      permittedOps: ["messages"],
      label: "redeem:400:empty-models",
    });
    expect(emptyModels.status).toBe(400);

    const emptyOps = await postRedeem(binding, {
      permittedModels: ["claude-opus-4-8"],
      permittedOps: [],
      label: "redeem:400:empty-ops",
    });
    expect(emptyOps.status).toBe(400);

    const whitespace = await postRedeem(binding, {
      permittedModels: ["   "],
      permittedOps: ["messages"],
      label: "redeem:400:whitespace-model",
    });
    expect(whitespace.status).toBe(400);

    const whitespaceOp = await postRedeem(binding, {
      permittedModels: ["claude-opus-4-8"],
      permittedOps: ["  "],
      label: "redeem:400:whitespace-op",
    });
    expect(whitespaceOp.status).toBe(400);
  });

  it("Claude→messages and Codex→responses: authorize-request enforces exact ops", async () => {
    const fixture = await seedResolvable();
    const claude = await postRedeem(bindingOf(fixture), {
      runtime: "claude",
      permittedModels: ["claude-opus-4-8"],
      permittedOps: ["messages"],
      label: "redeem:200:claude-messages",
    });
    expect(claude.status).toBe(200);
    const cap = claude.body?.capability as string;
    const ok = await postAuthorizeRequest(cap, { model: "claude-opus-4-8", op: "messages" });
    expect(ok.status).toBe(200);
    const badOp = await postAuthorizeRequest(cap, { model: "claude-opus-4-8", op: "responses" });
    expect(badOp.status).toBe(403);
    expect(badOp.body?.code).toBe("OP_NOT_PERMITTED");

    // New authorize for Codex-shaped redeem (new attempt)
    const attempt2 = `codex-route-${randomUUID()}`;
    // reuse seedResolvable pattern via postAuthorize with new attempt — simpler: second fixture
    const fixture2 = await seedResolvable();
    const codex = await postRedeem(bindingOf(fixture2), {
      runtime: "codex",
      permittedModels: ["gpt-5"],
      permittedOps: ["responses"],
      label: "redeem:200:codex-responses",
    });
    expect(codex.status).toBe(200);
    const cap2 = codex.body?.capability as string;
    const ok2 = await postAuthorizeRequest(cap2, { model: "gpt-5", op: "responses" });
    expect(ok2.status).toBe(200);
    const bad2 = await postAuthorizeRequest(cap2, { model: "gpt-5", op: "messages" });
    expect(bad2.status).toBe(403);
    expect(bad2.body?.code).toBe("OP_NOT_PERMITTED");
  });

});
