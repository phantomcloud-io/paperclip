/**
 * SEAM-1 COMPOSED ACCEPTANCE HARNESS — the FROZEN-CONTRACT SURFACE (single
 * source of truth for endpoint paths, headers, request/response shapes and the
 * error taxonomy the harness drives).
 *
 * ── WHAT THIS FILE IS ────────────────────────────────────────────────────────
 * Seam 1 is "execution-bound provider-credential resolution": the REAL Phantom
 * provider-lane broker (Build 3) asks the REAL Paperclip control plane for a
 * tenant's provider credential over a service-to-service HTTP call, bound to a
 * live execution, and Paperclip returns the credential custodied by its REAL
 * secretService — while the credential string must never leak into any log,
 * span, error, receipt, DTO or the worker.
 *
 * The authoritative design is
 *   docs/plans/2026-08-10-seam1-execution-bound-resolution-design.md
 * (currently living on the `feat/provider-connections-backend` worktree). The
 * constants below are transcribed from that design AND from the already-written
 * implementation on that branch (routes/provider-executions.ts,
 * routes/provider-connections-resolve.ts, middleware/internal-service-auth.ts,
 * services/provider-assertion-verifier.ts) as of 2026-08-10.
 *
 * ── FROZEN? NOT YET ──────────────────────────────────────────────────────────
 * These shapes are captured, not frozen. Build 2's contract "comes later"
 * (founder-directed). Treat this file as the *proposed* contract the harness
 * compiles against; when Build 2 is frozen, reconcile this file against the
 * merged source in ONE place and every `it.todo` in the matrix inherits the
 * corrected shape. `CONTRACT_STATUS` records that state.
 *
 * ── WHY A STANDALONE FILE (no imports) ───────────────────────────────────────
 * This harness worktree is branched from `main`, where NONE of the Build-1/2
 * routes, the `provider_connections` / `provider_execution_authorizations` /
 * `provider_resolution_jtis` tables, nor the `internal-service-auth` middleware
 * exist yet. So the contract cannot be *imported* from server source without a
 * compile break — it is transcribed here with exact provenance instead, and the
 * against-the-real-endpoint calls are left as clearly-marked TODOs in
 * boot/phantom-broker.ts and the matrix spec. Everything that DOES exist on
 * `main` (the app factory, the real pino instrumentation, the real secretService
 * custody, the embedded-pg boot, the `company_model_providers` projection) is
 * wired for real — see boot/ and fixtures/.
 */

export const CONTRACT_STATUS = {
  frozen: false,
  capturedOn: "2026-08-10",
  sourceDesign:
    "docs/plans/2026-08-10-seam1-execution-bound-resolution-design.md (feat/provider-connections-backend)",
  sourceImplBranch: "feat/provider-connections-backend",
  note: "Build 2's frozen contract comes later; reconcile this file against merged source at freeze time.",
} as const;

// ---------------------------------------------------------------------------
// Layer 1 — internal service-caller authentication (Build 1 + Build 2 share it)
// Source: server/src/middleware/internal-service-auth.ts (feat/provider-connections-backend)
// ---------------------------------------------------------------------------

/** CSV allowlist env var, re-read every request (rotation without restart). */
export const SERVICE_KEYS_ENV = "PROXY_INTERNAL_SERVICE_KEYS";
/** Preferred header carrying the service credential. */
export const INTERNAL_SERVICE_KEY_HEADER = "x-internal-service-key";
/** Alternative: `Authorization: Bearer <key>` is also accepted. */
export const INTERNAL_SERVICE_AUTHORIZATION_SCHEME = "Bearer";

// ---------------------------------------------------------------------------
// Build 1 — execution-authorization state machine ingest
// Base path mounted OUTSIDE /api. Source: routes/provider-executions.ts
// ---------------------------------------------------------------------------

export const PROVIDER_EXECUTIONS_BASE = "/internal/provider-executions";
export const PROVIDER_EXECUTIONS_ROUTES = {
  authorize: `${PROVIDER_EXECUTIONS_BASE}/authorize`,
  heartbeat: `${PROVIDER_EXECUTIONS_BASE}/heartbeat`,
  terminate: `${PROVIDER_EXECUTIONS_BASE}/terminate`,
} as const;

/** Default authorized-window TTL (service HEARTBEAT_TTL_MS). */
export const AUTHORIZATION_TTL_MS = 90_000;

/** POST /internal/provider-executions/authorize body (strict zod on the server). */
export interface AuthorizeExecutionRequest {
  executionId: string;
  attemptId: string;
  sequence: number;
  idempotencyKey: string;
  companyId: string;
  /** The FROZEN identity binding is set here on first authorize. */
  agentId?: string | null;
  runId?: string | null;
  providerConnectionId?: string | null;
  /** = the company_model_providers projection row id. */
  credentialRefIntegrationId?: string | null;
  secretId?: string | null;
  ttlMs?: number;
}

/** POST /internal/provider-executions/heartbeat body. */
export interface HeartbeatExecutionRequest {
  executionId: string;
  attemptId: string;
  sequence: number;
  idempotencyKey: string;
  ttlMs?: number;
}

/** POST /internal/provider-executions/terminate body (sequence/idempotencyKey optional). */
export interface TerminateExecutionRequest {
  executionId: string;
  attemptId: string;
  sequence?: number;
  idempotencyKey?: string;
}

export type ExecutionAuthorizationState = "authorized" | "terminated";

/** The `record` returned by every Build-1 route (the provider_execution_authorizations row). */
export interface ExecutionAuthorizationRecord {
  id: string;
  executionId: string;
  attemptId: string;
  state: ExecutionAuthorizationState;
  sequence: number;
  companyId: string;
  agentId: string | null;
  runId: string | null;
  providerConnectionId: string | null;
  credentialRefIntegrationId: string | null;
  secretId: string | null;
  authorizedUntil: string | null;
  lastIdempotencyKey: string | null;
  terminatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Build 2 — execution-bound provider-credential resolve
// Source: routes/provider-connections-resolve.ts + provider-assertion-verifier.ts
// ---------------------------------------------------------------------------

export const PROVIDER_CONNECTIONS_RESOLVE_PATH = "/internal/provider-connections/resolve";

/** Header carrying the per-forward, execution-bound assertion JWT (Layer 2). */
export const ASSERTION_HEADER = "x-phantom-execution-assertion";

/** The assertion JWT header.typ (a dedicated type, NOT the worker-exec JWT). */
export const ASSERTION_TYP = "phantom.paperclip.provider-resolve.v1";
export const ASSERTION_AUD = "paperclip://provider-credential-resolve";
export const ASSERTION_ACTION = "provider-credential:resolve";
/** exp must be <= now + this many seconds (short-TTL, single-use). */
export const ASSERTION_MAX_EXP_FUTURE_SECONDS = 120;
/** The design targets <=60s; the verifier caps at 120s. */
export const ASSERTION_RECOMMENDED_TTL_SECONDS = 60;

/** Paperclip verifies the assertion signature with these env-provided materials. */
export const ASSERTION_VERIFIER_ENV = {
  publicKeyPem: "PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY",
  kid: "PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY_KID",
  alg: "PHANTOM_PROVIDER_ASSERTION_PUBLIC_KEY_ALG",
  issuer: "PHANTOM_PROVIDER_ASSERTION_ISSUER",
} as const;

export type AssertionAlg = "RS256" | "ES256";

/** The signed assertion header. */
export interface ProviderResolveAssertionHeader {
  alg: AssertionAlg;
  typ: typeof ASSERTION_TYP;
  kid?: string;
}

/** The signed assertion payload (NON-SECRET claims only; bound to records by Paperclip). */
export interface ProviderResolveAssertionClaims {
  aud: string;
  iss: string;
  action: string;
  executionId: string;
  attemptId: string;
  companyId: string;
  agentId: string;
  runId: string;
  credentialRefIntegrationId: string;
  jti: string;
  iat: number;
  exp: number;
}

/**
 * Advisory request body (the assertion is authoritative; the implemented route
 * reads only headers, but the design documents this advisory body).
 */
export interface ResolveRequestBodyAdvisory {
  executionId: string;
  attemptId: string;
  credentialRefIntegrationId: string;
}

/**
 * 200 response — THE ONLY sanctioned place the credential appears. The broker
 * reads `token` into `forward()` scope and pins it to the upstream auth header;
 * it is never returned to the worker, logged, traced, receipted or error-
 * serialized. Response also sets `Cache-Control: no-store`.
 */
export interface ResolveResponse {
  /** The custodied provider credential, returned directly (design §5). */
  token: string;
  /** "provider_oauth_token" when oauth, else "llm_api_key". */
  tokenType: string;
  /** connection.expiresAt ISO string, or null (never fabricated). */
  expiresAt: string | null;
  /** projection.provider, e.g. "anthropic". */
  provider: string;
  /** projection.id (= credentialRefIntegrationId). */
  integrationId: string;
}

/** Fixed, field-free error taxonomy (secret-free bodies `{ code, message }`). */
export const RESOLVE_ERRORS = {
  SERVICE_AUTH_INVALID: { http: 401, message: "Invalid or missing service credential." },
  ASSERTION_INVALID: { http: 401, message: "Invalid execution assertion." },
  ASSERTION_REPLAY: { http: 409, message: "Assertion has already been used." },
  EXECUTION_NOT_LIVE: { http: 403, message: "Execution is not in the authorized-resolution window." },
  EXECUTION_BINDING_MISMATCH: { http: 403, message: "Assertion does not match the authorized execution binding." },
  CONNECTION_NOT_CONNECTED: { http: 409, message: "Provider connection is not connected." },
  PROJECTION_INTEGRITY: { http: 409, message: "Provider connection custody integrity check failed." },
  RATE_LIMITED: { http: 429, message: "Rate limit exceeded." },
  RESOLVE_UNAVAILABLE: { http: 503, message: "Credential resolution is temporarily unavailable." },
} as const;

export type ResolveErrorCode = keyof typeof RESOLVE_ERRORS;

// ---------------------------------------------------------------------------
// Build 3 — the Phantom provider-lane broker (TODO; driven over REAL HTTP).
// It owns: mint the assertion strictly from frozen state, per-forward JIT with
// NO cache, hold the token only in forward() scope, never hand it to the worker,
// fail closed on any Paperclip error. See boot/phantom-broker.ts.
// ---------------------------------------------------------------------------

/** Marker used by the matrix spec to tag cases that need the not-yet-wired routes. */
export const PENDING_BUILD2 = "PENDING: awaits frozen Build 2 resolve endpoint" as const;
export const PENDING_BUILD3 = "PENDING: awaits the real Phantom provider-lane broker (Build 3)" as const;
export const PENDING_BUILD1_ROUTE =
  "PENDING: awaits the Build 1 provider-executions routes landing on this base" as const;
