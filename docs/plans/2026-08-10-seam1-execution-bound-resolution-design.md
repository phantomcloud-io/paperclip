# Seam 1 (replacement) — Execution-bound provider-credential resolution: DESIGN

**Status: design for review. No implementation.** Replaces the Option-A / model-chat-channel approach (rejected: `serviceCredential` is Paperclip-instance-private + non-durable; model-chat's `PAPERCLIP_COMPANY_ID` is disallowed for tenant-owned connections). Do not implement, push the seam-1 commits, or begin seam 2 until this is reviewed.

Grounding facts (established, read-only): the non-secret channel half is durably frozen — `execution.metadata.businessCredentialChannel.{companyId,agentId,runId,baseUrl}` (serviceCredential stripped) and `modelProviderResolution.{tenantId (= the tenant's Paperclip companyId), credentialRefIntegrationId (= the companyModelProviders projection row id), provider}`. Paperclip Path-B (`company-integrations.ts issueCredentialToken`) already re-checks run-active + `status==="connected"` + JIT `resolveSecretValue`. The MCP-secret broker (`worker-mcp-secret.service.ts`) is the per-call, execution-bound, revocation-rechecking precedent to mirror. `provider_connections` is the authority; `companyModelProviders` the projection sharing the same `secretId` via `provider_connection_id`.

---

## 1. Trust model + sequence

**Two-LAYER authorization (NOT independent two-factor authentication).** The two layers are defense-in-depth *within one trust domain*: both the S2S service identity and the assertion-signing authority live in the Phantom control plane. **Residual risk (documented, accepted):** a *fully compromised Phantom control plane* holds both — it can mint a valid service credential AND sign valid assertions, so it can request resolution for any execution it can name. The layers do NOT protect against a total Phantom compromise; they protect against (a) leakage of *one* layer (see §7 — independently managed credentials), (b) a compromised *worker/AI runtime* (which holds neither the service credential nor the signing key and never sees the token), and (c) claim forgery (Paperclip binds every claim to its own authoritative records, §3–§4). Paperclip's authoritative binding + the connected-projection + live-execution gates bound even a compromised broker to executions that legitimately exist and are live — it cannot resolve for terminal/revoked/cross-company state. Paperclip trusts neither layer by signature alone.

- **Layer 1 — service credential (caller authN):** a dedicated Phantom-control-plane→Paperclip workload identity (`PHANTOM_PROVIDER_BROKER_SERVICE_KEY`, ideally mTLS client cert or an OAuth2 client-credentials token), **independently managed** from the assertion signing key (§7). Authenticates *the Phantom API broker as a trusted caller*. NOT `phantom_worker_exec`; no tenant scope by itself.
- **Layer 2 — execution-bound assertion (request authZ context):** a NEW Phantom-signed JWT, distinct type + audience, minted per forward:
  - `typ: "phantom.paperclip.provider-resolve.v1"`, `aud: "paperclip://provider-credential-resolve"`, `iss: "phantom-api"`.
  - Claims (NON-SECRET only): `executionId`, `attemptId`, `companyId` (Paperclip company), `agentId` (Paperclip agent), `runId`, `credentialRefIntegrationId`, `action: "provider-credential:resolve"`, `jti`, `iat`, `exp` (≤ 60s).
  - Signed with a dedicated key (`PHANTOM_PAPERCLIP_ASSERTION_KEY`, kid in header), separate from `PHANTOM_WORKER_EXECUTION_JWT_SECRET`.

**Sequence (every broker forward):**
1. `POST /v1/worker/executions/:executionId/llm/call` (worker-exec JWT) → gateway enforces identity/snapshot/tenant/model/budget + **live execution status** (unchanged order; budget before resolve).
2. Broker resolver: read frozen state (executionId, attemptId, companyId=`modelProviderResolution.tenantId`, agentId/runId=`businessCredentialChannel`, integrationId=`credentialRefIntegrationId`); re-check live execution status; **mint the assertion** (fresh jti, ≤60s).
3. Broker → Paperclip resolve endpoint with **both** factors (service credential in `Authorization`; assertion in `X-Phantom-Execution-Assertion`).
4. Paperclip verifies + binds (see §3) → JIT resolves secret → returns the provider token (direct, §5).
5. Broker holds the token only in `forward()` scope → pinned upstream auth header → sanitized relay. Never returned/logged/receipted; never reaches the worker.

## 2. Exact endpoint / request / response contracts

**New endpoint (isolate the new trust path from the existing agent-JWT Path-B):**
`POST /internal/provider-connections/resolve` (service-authenticated; NOT under `/api/companies/:id` agent auth).

Request headers:
- `Authorization: Bearer <phantom-service-credential>` (or mTLS client cert)
- `X-Phantom-Execution-Assertion: <assertion-jwt>`
- `Content-Type: application/json`

Request body (advisory only; the **assertion** is authoritative): `{ "executionId", "attemptId", "credentialRefIntegrationId" }`.

Response `200`: `{ "token", "tokenType": "provider_oauth_token", "expiresAt", "provider", "integrationId" }` — token is the provider credential (see §5 for the direct-vs-exchange decision).

**Status / error taxonomy (all secret-free; body `{code, message}`):**
| HTTP | code | when |
|---|---|---|
| 401 | `SERVICE_AUTH_INVALID` | service credential missing/invalid/revoked |
| 401 | `ASSERTION_INVALID` | bad signature/typ/aud/iss/scope/expired |
| 409 | `ASSERTION_REPLAY` | jti already seen (replay/cross-exec substitution) |
| 403 | `EXECUTION_BINDING_MISMATCH` | company/agent/run/provider-row disagree with Paperclip records |
| 403 | `EXECUTION_NOT_LIVE` | execution not in the authorized-resolution window (§6) |
| 409 | `CONNECTION_NOT_CONNECTED` | provider_connection or projection not `connected` |
| 409 | `PROJECTION_INTEGRITY` | projection not linked to the connection or secretId mismatch |
| 429 | `RATE_LIMITED` | per-execution or per-company cap |
| 503 | `RESOLVE_UNAVAILABLE` | secret store / dependency down → fail closed |
| 200 | — | resolved |

## 3. Verification ownership — Paperclip vs Phantom

**Phantom (broker) owns:** gateway enforcement (model/budget/tenant/status from the frozen snapshot + live execution status); minting the assertion strictly from frozen state (never caller input); per-forward JIT with **no cache**; holding plaintext only in `forward()`; never handing the token to the worker; fail-closed on any Paperclip error.

**Paperclip (issuer) owns the AUTHORITATIVE binding — signature is necessary, not sufficient:**
1. trusted Phantom **service caller** (allowlisted identity);
2. assertion **sig + typ + aud + iss + action + exp**;
3. **replay**: `jti` unseen (short-TTL jti store, TTL = assertion exp), bound to `executionId`;
4. **binding vs the stored authorization**: the assertion's `companyId`/`agentId`/`runId`/`credentialRefIntegrationId` must match **EXACTLY** the tuple frozen in the `(executionId, attemptId)` execution-authorization record at first `authorize` (§6) — not re-derived, not caller-trusted;
5. **execution liveness** (§6): the execution is in the authorized-resolution window;
6. **connection + projection connected**: `provider_connections.status` live AND `companyModelProviders.status==="connected"` with a non-null `secretId`;
7. **projection integrity**: `companyModelProviders.provider_connection_id === <connection>` AND `companyModelProviders.secretId === provider_connections.secretId` (shared custody, no divergent secret);
8. **rate limits** (§7); then **JIT `resolveSecretValue`** and a **secret-free receipt**.
Paperclip remains the single source of truth for revocation, lifecycle, and custody.

## 4. Lifecycle behavior (the whole point — no in-memory dependency)

Because the broker re-mints the assertion + re-resolves JIT on **every** forward, and Paperclip is the authority:
- **API restart:** irrelevant — nothing in RAM is required; the next forward re-mints + re-resolves.
- **Multi-replica:** irrelevant — any replica mints from frozen state + calls Paperclip; no shared session.
- **Retry:** a retried forward mints a NEW assertion (new jti) → fresh resolution; gated by the liveness window.
- **Delayed forward:** allowed only while the execution-liveness window is open (§6); after terminal → `EXECUTION_NOT_LIVE`. No 15-min recency heuristic.
- **Cancellation / disconnect:** the liveness record / connection status flips → next forward denied immediately.
- **Revocation:** connection/projection `status` off `connected` → `CONNECTION_NOT_CONNECTED` on the very next forward (re-checked every time; never cached).

## 5. Response design — **return the custodied credential directly**

The custodied artifact is the provider's own credential (an Anthropic OAuth token / an API key / `auth.json`). **Paperclip cannot shorten the lifetime of an already-issued provider credential** — it does not own the provider's issuance and must not pretend to (no "mint at minimum TTL"). So:
- **Chosen:** Paperclip returns the **custodied credential directly** over the authenticated S2S call; the broker confines it to `forward()` scope only (pinned to the upstream auth header, never persisted/logged/returned/handed to the worker). The *security* comes from JIT + per-forward revocation recheck + the execution-liveness gate + never caching — not from a shorter credential TTL Paperclip cannot impose.
- **Exchange (B) — only where the provider explicitly supports it:** for providers that offer a token-exchange / short-lived-token operation (e.g. an OAuth token-exchange endpoint that mints a downscoped, short-TTL token), Paperclip MAY perform that exchange server-side and return the short-lived result instead of the durable credential. This is a per-provider capability, not a general assumption; absent explicit provider support, return the custodied credential directly. Either way, plaintext exists only inside the broker's `forward()` scope and never reaches the worker.

## 6. Execution authorization — an ordered state machine (replaces the 15-min window; do NOT extend it)

Paperclip owns a durable **execution-authorization record**, keyed by **`(executionId, attemptId)`**, that is an ordered state machine — not a boolean:

- **States:** `AUTHORIZED → (heartbeat renews) → TERMINATED` (terminal). `TERMINATED` is **irreversible**: once terminal, no event (a delayed `started`, a late `heartbeat`, a re-`authorize`) can reopen it. A stale/duplicate/out-of-order event is a no-op.
- **Ordering + idempotency:** every lifecycle event carries a **monotonic `sequence`/`version`** and an **`idempotencyKey`**. Paperclip applies an event only if `event.sequence > stored.sequence` (or the exact idempotencyKey was already applied → no-op). A `started`/`heartbeat` with `sequence ≤ stored.sequence`, or arriving after `TERMINATED`, is rejected/ignored. This makes reordering, duplicates, and delayed events safe.
- **Binding is established at FIRST authorization (correction 4).** The `authorize` event stores the *authoritative* tuple: `{companyId, agentId, runId, providerConnectionId, credentialRefIntegrationId (projection row), secretId}`. **Later resolution assertions must match this stored authorization EXACTLY** — the resolve endpoint compares the assertion's `{companyId, agentId, runId, credentialRefIntegrationId}` against the stored record (not re-derived, not caller-trusted); any mismatch → `EXECUTION_BINDING_MISMATCH`. The projection/connection/secretId are re-verified against live custody state each resolve (revocation-sensitive), but the *identity binding* is frozen at first authorization.
- **Heartbeat TTL (chosen): `authorizedUntil = now + 90s`, renewed by heartbeat every ~30s.** Resolution is allowed iff `state === AUTHORIZED` AND `now ≤ authorizedUntil` AND connection/projection connected. If the heartbeat lapses (`now > authorizedUntil`), resolution **fails closed** (`EXECUTION_NOT_LIVE`) even without a terminal event — a *lost* terminal event expires within ≤90s rather than lingering. (90s tolerates ~2 missed 30s heartbeats before default-deny; short enough to bound a lost-terminal exposure, long enough for jitter.)
- **Cancellation semantics (correction 5):** **immediate** when Paperclip receives the terminal event (`TERMINATED` → next resolve denied at once); **fail-safe** after heartbeat expiry if the terminal event is lost (deny once `now > authorizedUntil`). Disconnect/revoke of the *connection* denies immediately via the connected-projection recheck regardless of liveness state.
- **Failure modes:** restart/multi-replica — the record is in Paperclip (durable), not Phantom RAM → unaffected; **retry** — a new `attemptId` is a *distinct* record with its own `authorize` (old-attempt assertions never match the new record and vice-versa); **delayed forward** after terminal or past TTL — denied; **old-attempt assertion** (assertion names a superseded attemptId) — no matching AUTHORIZED record → denied.

## 7. Cross-cutting design

- **Asymmetric signing + independent layers + rotation (correction 7):** the assertion is signed with an **asymmetric** dedicated key (Phantom holds the private key; Paperclip verifies via a **JWKS/`kid`** — Paperclip never holds signing power). The **S2S service identity is an independently managed credential** (separate secret/cert, rotation, and store) so leakage of *one* layer does not automatically expose the other — the service credential alone cannot sign assertions, and a leaked ≤60s assertion alone cannot authenticate as the caller. Rotation: assertion keys via `kid`/JWKS (old assertions invalid after `exp`); service identity rotates independently; service-identity revocation = allowlist removal → blocks all resolutions immediately. (Does NOT defend a *total* Phantom compromise — see §1 residual risk.)
- **Response DTO isolation + tracing suppression (correction 6):** the provider credential is returned in a **dedicated response type that is never the shape logged, traced, receipted, or error-serialized.** The resolve route disables response-body capture/tracing (no body-logging middleware, no APM body capture, a `sensitive`/no-log route flag); the token lives only on the raw HTTP response the broker's resolver reads, is copied into a local `forward()` variable, and is excluded from every DTO/receipt/log/error/span by construction (receipt + audit types have no token field). Error serialization on this route uses fixed, field-free messages (§2).
- **Replay prevention:** `jti` + ≤60s `exp`; Paperclip persists seen jtis with TTL=exp (a small table or Redis-with-TTL — jti bookkeeping only, NOT plaintext); jti bound to `executionId` blocks cross-execution substitution.
- **Rate limits:** per-execution (e.g. N/min) + per-company (M/min), server-side in Paperclip (mirror `worker-mcp-broker-rate-limit`), → 429.
- **Audit receipts (references only):** every resolution writes `{executionId, attemptId, companyId, agentId, runId, integrationId, jti, outcome, ts}` — never the token; mirror the existing metadata-only credential-issue audit.
- **Fail-closed:** Paperclip unavailable / secret store down / assertion-signing unavailable → the broker denies the forward (no upstream call, no token, fixed error). Never a permissive fallback.
- **Idempotent retry:** each forward is an independent JIT resolution (new jti); no caching → retries are safe + independent; the jti store prevents replay of the *same* assertion.
- **Migration off model-chat channel:** remove the broker's `buildChannel()` (PAPERCLIP_COMPANY_ID / PAPERCLIP_API_KEY) from the provider-lane path entirely; model-chat keeps its own platform-funded flow. The provider-lane uses the execution-bound path exclusively; the tenant companyId comes from frozen state, never env.

## 8. Threat model

| Threat | Mitigation |
|---|---|
| Assertion tampering | signature (dedicated key) verified |
| Assertion replay | jti + exp + jti store bound to executionId |
| Cross-execution substitution | claim binding vs records + jti↔executionId |
| Stolen service credential (alone) | two-factor: still needs a valid execution-bound assertion; rotatable + revocable |
| Stolen assertion (alone) | ≤60s exp + jti single-use + must accompany the service credential |
| Compromised Phantom broker | can only resolve for executions it legitimately serves, within frozen company/agent/run/provider + live-execution + connected-projection — cannot widen scope, resolve for terminal/revoked, or cross-company |
| Worker / AI-runtime compromise | worker never sees the token (loopback base-URL only); assertion key + service credential live in the Phantom API, not the worker |
| Late/stale resolution | execution-liveness window (heartbeat-bounded default-deny), not run-recency |

## 9. Test plan (composed acceptance + adversarial)

Full-stack harness (real Paperclip endpoint + real Phantom broker + real assertion mint/verify + real secretService custody + mock provider upstream), exercising **real HTTP boundaries**:
- **Primary:** ceremony → projection (shared secretId) → frozen reference → broker forward → assertion mint → Paperclip verify+bind+JIT resolve → mock inference → secret-free receipt → budget exhaustion (denied before resolve) → revoke/cancel → next forward denied.
- **Adversarial:** tampered assertion; replayed jti; cross-execution/foreign-company assertion; forged/absent service credential; claim↔record mismatch (company/agent/run/provider row); projection-integrity mismatch (unlinked projection or divergent secretId); connection revoked; execution terminated/cancelled/disconnected; delayed forward after terminal; per-execution + per-company rate-limit; fail-closed when Paperclip/secret-store down; assertion-key rotation mid-flight; **secret-leak audit** (token absent from responses/receipts/logs/errors/DTOs/worker env, across every path).
- **Lifecycle:** restart, multi-replica, retry, delayed, cancellation, revocation (per §4).

## 10. Minimal changes per repo

**Paperclip:**
1. New `POST /internal/provider-connections/resolve` — service-caller auth + assertion verify + full claim-binding (§3) + jti replay store + rate limits + secret-free receipt + JIT `resolveSecretValue`.
2. Execution-liveness record + a Phantom lifecycle-event ingest (§6) — or reuse run status with a heartbeat-bounded authorized window.
3. Reuse the existing companyModelProviders LLM resolve branch (projection by id + status gate) — already present.

**Phantom API:**
1. Assertion minter (new JWT type/key/kid).
2. Real broker `CredentialResolver` using frozen state + assertion + service credential (REPLACES `buildChannel`); per-forward JIT, **no `CredentialResolverService` cache read**.
3. Lifecycle-event push to Paperclip (started/heartbeat/terminal/cancel/disconnect).

**Phantom agent:** none (loopback already forwards; credential never reaches it).

## 11. Disposition of local Phantom commit `b50c00d`

- **Reusable:** the resolver *structure* (a `CredentialResolver` reading the FROZEN `credentialRefIntegrationId` from `execution.metadata`, never caller input); the gateway wiring with **budget-before-resolve**; the fail-closed try/catch → `credential_denied` + fixed `ForbiddenException` (underlying error never escapes); the **real-`http.createServer` test-harness shape**; the **leak-audit** assertions; the "deny on absent reference / non-BYOK" gates.
- **Must be REPLACED:** `buildChannel()` (model-chat `PAPERCLIP_COMPANY_ID`/`PAPERCLIP_API_KEY`) → execution-bound assertion + dedicated service credential + tenant companyId from frozen state; the direct reuse of `CredentialResolverService.resolve` (caches channel + plaintext) → a no-cache JIT call to the new `/internal/provider-connections/resolve`; the resolve URL/contract → the new endpoint; the run-scoped-channel assumption → the assertion + liveness model.
- **Net:** the commit is a correct *scaffold*; the *credential-acquisition mechanism* (channel) is what's discarded. Keep the branch as reference; the replacement is a focused rewrite of the resolver + module wiring, not a throwaway.
