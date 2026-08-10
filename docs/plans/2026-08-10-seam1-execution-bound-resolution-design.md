# Seam 1 (replacement) — Execution-bound provider-credential resolution: DESIGN

**Status: design for review. No implementation.** Replaces the Option-A / model-chat-channel approach (rejected: `serviceCredential` is Paperclip-instance-private + non-durable; model-chat's `PAPERCLIP_COMPANY_ID` is disallowed for tenant-owned connections). Do not implement, push the seam-1 commits, or begin seam 2 until this is reviewed.

Grounding facts (established, read-only): the non-secret channel half is durably frozen — `execution.metadata.businessCredentialChannel.{companyId,agentId,runId,baseUrl}` (serviceCredential stripped) and `modelProviderResolution.{tenantId (= the tenant's Paperclip companyId), credentialRefIntegrationId (= the companyModelProviders projection row id), provider}`. Paperclip Path-B (`company-integrations.ts issueCredentialToken`) already re-checks run-active + `status==="connected"` + JIT `resolveSecretValue`. The MCP-secret broker (`worker-mcp-secret.service.ts`) is the per-call, execution-bound, revocation-rechecking precedent to mirror. `provider_connections` is the authority; `companyModelProviders` the projection sharing the same `secretId` via `provider_connection_id`.

---

## 1. Trust model + sequence

**Two-factor, workload-identity request Phantom API → Paperclip. Paperclip trusts NEITHER factor by signature alone; it binds every claim to its own records.**

- **Factor 1 — service credential (caller authN):** a dedicated Phantom-control-plane→Paperclip workload identity (`PHANTOM_PROVIDER_BROKER_SERVICE_KEY`, ideally mTLS client cert or an OAuth2 client-credentials token). Authenticates *the Phantom API broker as a trusted caller*. It is NOT `phantom_worker_exec` and grants no tenant scope by itself.
- **Factor 2 — execution-bound assertion (request authZ context):** a NEW Phantom-signed JWT, distinct type + audience, minted per forward:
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
4. **binding vs records**: the claim `companyId`/`agentId`/`runId`/`credentialRefIntegrationId` all **agree with Paperclip's own execution/run/agent/projection rows** (not taken on faith);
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

## 5. Response design comparison — **direct token (chosen)**

- **(A) Direct provider token** over the authenticated S2S call. One round-trip; plaintext only in `forward()`.
- **(B) Short-lived single-purpose resolution token** the broker exchanges. Adds a round-trip.
**Decision: (A).** (B) adds no concrete benefit here — the assertion already provides single-use (jti) + execution binding, the resolve is already JIT + per-forward revocation-rechecked, and the provider token is already short-lived. (B) would only help to defer the plaintext fetch to the exact upstream instant, but the broker already fetches JIT at `forward()` and holds it only in that scope. Keep (A); mint the provider token with the **minimum viable TTL** (seconds–minutes, not 1h) since it's consumed immediately.

## 6. Execution-liveness signal (replacing the 15-min window — do NOT extend it)

Define an **authoritative, revocable execution-liveness record Paperclip owns/verifies**, decoupled from run-recency:
- Paperclip keeps a per-execution liveness state (`authorized | terminated`), keyed by `executionId`+`attemptId`. Phantom pushes **lifecycle events** (started → `authorized`; terminal/cancelled/disconnected → `terminated`) over the same trusted service-caller channel; Paperclip may also cross-check its own run status.
- Resolution allowed iff the record is `authorized` AND the connection/projection are connected. Terminal/cancel/disconnect flips it → immediate deny (no window).
- **Failure modes:** restart/multi-replica — the record is in Paperclip, not Phantom RAM, so unaffected; retry — the `attemptId` scopes a fresh window; delayed forward after terminal — denied; a missed "terminal" event fails **safe** (default the window to a short bounded TTL that Phantom must renew via heartbeat, so a lost terminal event expires rather than lingers). This replaces "extend the window" with "authoritative signal + heartbeat-bounded default-deny."

## 7. Cross-cutting design

- **Key rotation + service-identity revocation:** assertion key + service credential rotate via `kid`/JWKS; Paperclip verifies against the current key set and an allowlist of trusted Phantom service identities. Revoking the service identity (allowlist removal) immediately blocks all resolutions; rotating the assertion key invalidates in-flight assertions after exp.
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
