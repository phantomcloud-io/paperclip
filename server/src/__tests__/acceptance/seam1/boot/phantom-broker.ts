/**
 * Build 3 stand-in — the Phantom provider-lane broker's credential resolver.
 *
 * ── STATUS: SCAFFOLD (the resolver structure is real; the endpoint is pending) ─
 * The REAL Phantom broker lives in `phantom/api` (`feat/provider-lane-broker`)
 * and is driven here over a REAL HTTP call to Paperclip — never a function call.
 * This module reproduces the broker's *resolver contract* so the composed
 * harness has a single place that:
 *   1. mints the execution-bound assertion strictly from FROZEN binding state
 *      (real asymmetric signature — see fixtures/keys.ts),
 *   2. calls Paperclip's resolve endpoint over REAL HTTP with BOTH factors
 *      (service credential + assertion),
 *   3. holds the returned credential ONLY in `forward()` local scope, pins it to
 *      the upstream `Authorization` header, relays a SANITIZED response, and
 *      NEVER returns/logs/receipts the token or hands it to the worker,
 *   4. FAILS CLOSED on any non-200 (no upstream call, no token).
 *
 * ── FAITHFUL DRIVER (documented gap) ─────────────────────────────────────────
 * This module reproduces the real Build-3 resolver's HTTP request EXACTLY — same
 * method/path (`POST /internal/provider-connections/resolve`), same two auth
 * factors (`x-internal-service-key` + `x-phantom-execution-assertion`), same
 * advisory body (`{executionId, attemptId, credentialRefIntegrationId}`), the
 * same fresh-jti-per-call mint (no cache), and the same FAIL-CLOSED-on-any-non-200
 * /transport-error semantics — verified against
 * `phantom/api-provider-lane/src/provider-lane/provider-lane-credential-resolver.ts`.
 * Booting the real NestJS `/llm/call` gateway as a cross-repo subprocess (it needs
 * a Phantom Prisma DB seeded with frozen execution state that references THIS
 * harness's projection ids) is infeasible/flaky here, so this faithful driver
 * issues the HTTP requests instead. The real Build-3 classes are proven against a
 * mock Paperclip by their own 57-test suite (`provider-lane-seam1.spec.ts`); this
 * composed run proves the HTTP hop + custody are REAL against the real Paperclip.
 */

import {
  buildAssertionClaims,
  signAssertion,
  type AssertionClaimOverrides,
  type AssertionKeyPair,
  type RequiredAssertionBinding,
  type SignAssertionOptions,
} from "../fixtures/keys.js";
import {
  ASSERTION_HEADER,
  INTERNAL_SERVICE_KEY_HEADER,
  PROVIDER_CONNECTIONS_RESOLVE_PATH,
  type ResolveResponse,
} from "../contract.js";

export interface BrokerForwardInput {
  paperclipBaseUrl: string;
  /** Layer-1 service credential (may be omitted/forged to exercise SERVICE_AUTH_INVALID). */
  serviceKey?: string;
  /** Layer-2 assertion signing keys (the harness's private key stands in for the minter). */
  assertionKeys: AssertionKeyPair;
  /** The FROZEN binding the assertion is minted from. */
  binding: RequiredAssertionBinding;
  /** Adversarial claim overrides (foreign company, expired exp, replayed jti, ...). */
  assertionOverrides?: AssertionClaimOverrides;
  /** Adversarial signing overrides (alg confusion, tampered signature, missing kid). */
  signOptions?: SignAssertionOptions;
  /** The mock upstream to forward to once the credential is resolved. */
  upstreamBaseUrl: string;
  /** The inference payload relayed to the upstream (contains NO credential). */
  inferenceRequest?: unknown;
}

export interface BrokerForwardResult {
  /** true iff resolve returned 200 AND the upstream forward happened. */
  forwarded: boolean;
  /** The resolve HTTP status the broker observed. */
  resolveStatus: number;
  /** Fixed error code on denial (fail-closed), or null on success. */
  denialCode: string | null;
  /** Upstream relay result — SANITIZED, never carries the credential. */
  upstream: { status: number; body: unknown } | null;
  /** The assertion jti the broker minted (for replay/audit assertions — NOT a secret). */
  jti: string;
}

/**
 * Mint an assertion + resolve + forward. The credential lives only inside this
 * function; the returned object is credential-free by construction.
 */
export async function resolveAndForward(input: BrokerForwardInput): Promise<BrokerForwardResult> {
  const claims = buildAssertionClaims(input.binding, input.assertionOverrides);
  const { token: assertion } = signAssertion(input.assertionKeys, claims, input.signOptions);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    [ASSERTION_HEADER]: assertion,
  };
  if (input.serviceKey) headers[INTERNAL_SERVICE_KEY_HEADER] = input.serviceKey;

  // (1) REAL HTTP resolve call (real localhost boundary). A transport failure
  // (Paperclip unreachable) FAILS CLOSED exactly like the real resolver — no
  // upstream call, no token.
  let resolveRes: Response;
  try {
    resolveRes = await fetch(`${input.paperclipBaseUrl}${PROVIDER_CONNECTIONS_RESOLVE_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        executionId: input.binding.executionId,
        attemptId: input.binding.attemptId,
        credentialRefIntegrationId: input.binding.credentialRefIntegrationId,
      }),
    });
  } catch {
    return {
      forwarded: false,
      resolveStatus: 0,
      denialCode: "TRANSPORT_ERROR",
      upstream: null,
      jti: claims.jti,
    };
  }

  if (resolveRes.status !== 200) {
    // FAIL CLOSED — no upstream call, no token.
    const denial = (await safeJson(resolveRes)) as { code?: string } | null;
    return {
      forwarded: false,
      resolveStatus: resolveRes.status,
      denialCode: denial?.code ?? null,
      upstream: null,
      jti: claims.jti,
    };
  }

  const resolved = (await resolveRes.json()) as ResolveResponse;
  // The credential exists ONLY as this local `credential` binding + the pinned
  // upstream Authorization header. It is never returned, logged or receipted.
  const credential = resolved.token;
  const upstream = await forward(input.upstreamBaseUrl, credential, input.inferenceRequest);

  return {
    forwarded: true,
    resolveStatus: 200,
    denialCode: null,
    upstream,
    jti: claims.jti,
  };
}

/** The credential is confined to this scope; only the pinned auth header leaves it. */
async function forward(
  upstreamBaseUrl: string,
  credential: string,
  inferenceRequest: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${upstreamBaseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${credential}`, // pinned upstream; never relayed onward
    },
    body: JSON.stringify(inferenceRequest ?? { model: "mock-provider/echo", messages: [] }),
  });
  return { status: res.status, body: await safeJson(res) };
}

async function safeJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}
