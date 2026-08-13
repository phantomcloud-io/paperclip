# Seam-1 composed acceptance harness (PERMANENT, LIVE)

**Status:** LIVE. This is the reusable, permanent composed acceptance harness for
seam 1. It boots a **real** Paperclip control plane (embedded Postgres + the
production instrumentation sandwich + the **real** Build-1 `/authorize` and
Build-2 `/resolve` routers), custodies a credential through Paperclip's **real**
`secretService`, drives the Phantom broker's exact resolve request over a **real
HTTP** hop, and forwards to a **mock** upstream provider — proving execution-bound
provider-credential resolution end to end while the credential never leaks.

## Running

One reproducible command (embedded-Postgres required; the suite `describe.skip`s
where it is unavailable):

```sh
cd server
pnpm exec vitest run src/__tests__/acceptance/seam1/seam1-composed-acceptance.test.ts
```

The leak-audit guardrail also has a standalone self-test (no DB, always runs):

```sh
cd server
pnpm exec vitest run src/__tests__/acceptance/seam1/leak-audit/leak-audit.test.ts
```

**CI:** run the same command. It boots one embedded-pg per file, seeds a fresh
company/connection per case, and completes in ~10s on a warm host. Nothing outside
this directory is modified and no network egress leaves `127.0.0.1`.

## What seam 1 is

The Phantom provider-lane broker (Build 3) asks Paperclip for a tenant's provider
credential over a **service-to-service HTTP call**, bound to a **live execution**,
and Paperclip returns the credential custodied by its **real `secretService`** —
while the credential string must never leak into any log, span, error, receipt,
DTO, the test reporter, or the worker.

Authoritative design:
`docs/plans/2026-08-10-seam1-execution-bound-resolution-design.md`. The exact
contract is transcribed into [`contract.ts`](./contract.ts) — the single source of
truth for paths, headers, request/response shapes, and the error taxonomy.

## Boot orchestration

Three participants; the Phantom↔Paperclip hop is a **real HTTP call**, never an
in-process function call.

```
 ┌─────────────────────────────┐        REAL HTTP (localhost)      ┌───────────────────────────────┐
 │ Build 3 broker (faithful     │  POST /internal/provider-        │ Paperclip control plane        │
 │ driver — see below)          │  connections/resolve             │ (real Express app + real       │
 │ boot/phantom-broker.ts       │ ───────────────────────────────▶│  instrumentation, real listener)│
 │  • mints REAL ES256/RS256    │  X-Internal-Service-Key +        │ boot/paperclip-server.ts       │
 │    assertion (fixtures/keys) │  x-phantom-execution-assertion   │  • real embedded Postgres      │
 │  • holds token only in       │ ◀───────────────────────────────│  • real secretService custody  │
 │    forward() scope           │  200 { token, ... }  (or fixed   │  • REAL Build-1 /authorize +   │
 └──────────────┬──────────────┘  secret-free error)               │    Build-2 /resolve routers    │
                │ pinned upstream Authorization header              └───────────────────────────────┘
                ▼ REAL HTTP
 ┌─────────────────────────────┐
 │ MOCK upstream provider       │  real http.createServer that records every request
 │ boot/mock-provider-upstream  │  (proves the token rode ONLY the pinned auth header)
 └─────────────────────────────┘
```

## Which real seams / boundaries are exercised

| Concern | Wiring | Real? |
|---|---|---|
| Phantom↔Paperclip hop | `fetch()` → real `127.0.0.1` listener | **REAL** |
| Paperclip HTTP app + instrumentation | real `express.json`+captureRawBody / `httpLogger` / `errorHandler` | **REAL** |
| Postgres | real embedded-pg + real drizzle migrations | **REAL** |
| Build-1 authorize state machine | real `providerExecutionRoutes(db)` over HTTP | **REAL** |
| Build-2 resolve endpoint | real `providerConnectionsResolveRoutes(db)` over HTTP | **REAL** |
| Credential custody | real one-tx `providerConnectionsService` attach (`createConnection → startAuthenticationSession → attachCredential`); AES-256-GCM at rest; reveal via `resolveSecretValue` | **REAL** |
| `provider_connections` authority row + connected `company_model_providers` projection (shared `secretId`) | real rows written by the attach path | **REAL** |
| Layer-1 service key + Layer-2 assertion public key | read from **env** per request (boot sets them) so rotation/revocation take effect mid-run | **REAL** |
| Assertion signature | real ES256/RS256 via `node:crypto` (only the *signer identity* is substituted) | **REAL** |
| Upstream inference | mock `http.createServer` | **MOCK** (by design) |
| Build-3 broker HTTP request | faithful driver (see below) | driver, not the NestJS gateway |

## Driver: real broker vs. faithful driver (explicit)

The real Build-3 broker is a **NestJS `/llm/call` gateway** in
`phantom/api-provider-lane` (`feat/provider-lane-broker`, HEAD `037b9fa`). Booting
it as a cross-repo subprocess is **infeasible/flaky** here: its resolver reads
FROZEN execution state from a **Phantom Prisma DB** that would have to be seeded
with rows referencing *this* harness's Paperclip projection ids, and the gateway
pulls in the whole Phantom worker-auth / budget / revocation graph.

Per the documented fallback, `boot/phantom-broker.ts` is a **faithful driver**: it
reproduces the real resolver's HTTP request **exactly** — same method/path,
same two auth factors (`x-internal-service-key` + `x-phantom-execution-assertion`),
same advisory body (`{executionId, attemptId, credentialRefIntegrationId}`), the
same fresh-`jti`-per-call asymmetric mint (no cache), and the same
FAIL-CLOSED-on-any-non-200/transport-error semantics. This was verified line-by-line
against `phantom/api-provider-lane/src/provider-lane/provider-lane-credential-resolver.ts`
and `-assertion-minter.ts`.

**The gap:** the composed run does not execute the real Build-3 NestJS classes; it
issues their exact HTTP requests. The real classes are proven against a **mock**
Paperclip by their own **57-test** suite (`provider-lane-seam1.spec.ts`:
mint→verify RS256+ES256, tamper/expiry, publisher payloads + monotonic sequence,
JIT resolve fresh-jti/no-cache, fail-closed on the fixed Paperclip error codes,
budget-before-resolve, leak audit). This composed harness proves the other half:
the **HTTP hop + Paperclip custody + endpoints are REAL**.

## Remaining mocks

- **Mock upstream provider** (`boot/mock-provider-upstream.ts`) — the only network
  mock; a real `http.createServer` that records the pinned `Authorization` header.
- **Faithful driver** for the Build-3 HTTP requests (above), instead of the real
  NestJS gateway.

Everything else — the HTTP boundary, the custody, the two authorization layers,
the state machine, the replay store, the rate limiter, the audit receipt — is real.

## Passing scenarios (44 = 1 smoke + 43 matrix)

- **Composed smoke + primary flow (2):** authorize → resolve **200** with the exact
  custodied token (real AES-256-GCM decrypt round-trip) → mock inference via the
  pinned upstream header → secret-free receipt → **revoke ⇒ next forward
  `CONNECTION_NOT_CONNECTED`** (re-checked, never cached).
- **Assertion & service auth (10):** tampered sig / alg-confusion / expired / exp
  beyond the 120s cap / wrong aud|action|typ → `ASSERTION_INVALID`; replayed jti and
  cross-execution jti substitution → `ASSERTION_REPLAY`; absent, forged, and
  assertion-absent service auth → `SERVICE_AUTH_INVALID` / `ASSERTION_INVALID`.
- **Binding & custody integrity (8):** company/agent/run/integrationId mismatch →
  `EXECUTION_BINDING_MISMATCH`; projection→foreign-connection and divergent
  `secretId` → `PROJECTION_INTEGRITY`; revoked connection and disconnected
  projection → `CONNECTION_NOT_CONNECTED`.
- **Execution liveness (5):** terminated / cancelled / disconnected / delayed-forward-
  after-terminal / heartbeat-lapsed → `EXECUTION_NOT_LIVE` (or `CONNECTION_NOT_CONNECTED`).
- **Rate limits & fail-closed (5):** per-execution + per-company `RATE_LIMITED`;
  Paperclip unreachable → transport fail-closed (no upstream, no token); degraded
  custody store → `503 RESOLVE_UNAVAILABLE`; assertion verify material unavailable →
  denied.
- **Assertion-key rotation (3):** rotate kid (old rejected, new accepted); kid
  A-minted vs kid B-advertised → `ASSERTION_INVALID`; service-key revocation blocks
  all resolutions immediately. (All via real env-per-request re-reads.)
- **Lifecycle state machine — Build 1 (7):** reordered/duplicate no-op; terminal
  irreversibility; heartbeat-loss default-deny; superseded-attempt denial; retry =
  distinct record; durable authorization re-mint/re-resolve.
- **Leak-audit, composed over a real 200 (4):** the custodied token appears in
  **EXACTLY** the sanctioned channels (resolve-200 S2S body + pinned upstream
  `Authorization` header) and in **NONE** of pino (incl. the 4xx/5xx request-body
  path) / stdout / stderr / console / OTLP spans / the error serializer / the audit
  receipt / the worker-facing relay; the receipt carries only non-secret binding
  metadata; error paths never serialize the token; worker isolation holds.

### Leak-audit evidence over a real 200

The composed leak-audit test installs the capture over the **real** instrumentation
surfaces (the pino singleton + its `child()`ren, stdout/stderr, console, an OTLP
collector, and fed response bodies), performs a real `200` resolve, forwards the
token to the mock upstream, then asserts the token appears **only** in the two
sanctioned channels. It also asserts `sourcesTouched` includes `LOG_PINO` and
`RESPONSE_BODY` — proving the scan ran over **live** captured content (the request
logger was active during the round trip), not a silently-empty capture. On failure
the guardrail masks the token so it can never itself leak.

## Residual risks / notes

- **Driver, not the NestJS gateway** (above): the real Build-3 classes are covered
  by their own suite; here their exact HTTP requests are reproduced.
- **Budget-before-resolve** is a Phantom-side gateway gate (the gateway checks
  budget before the resolver runs) — proven by Build-3's own suite; it is not part
  of the Paperclip composed seam and is intentionally out of scope here.
- **Rate limiter is per-replica** (in-memory sliding window; documented caveat in
  `provider-resolve-rate-limiter.ts`). The composed test uses low, explicit caps to
  exercise both the per-execution and per-company windows.
- **OTLP spans:** OTel is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, so the
  span surface truthfully records zero spans here; the collector is wired so a
  full-`createApp`-with-OTel boot scans span attributes too.
- **`RESOLVE_UNAVAILABLE`** is exercised by degrading the real custody store
  (dropping the version rows so the JIT reveal fails *after* every authorization
  gate passes) — a real fail-closed path, not a mocked boundary.

## File structure

```
server/src/__tests__/acceptance/seam1/
├── README.md                         ← this file
├── contract.ts                       ← contract surface (paths, headers, shapes, errors)
├── boot/
│   ├── paperclip-server.ts           ← real embedded-pg + real instrumentation + real listener + mountInternalRoutes
│   ├── phantom-broker.ts             ← Build-3 faithful driver (real assertion mint + real resolve HTTP + forward() + fail-closed)
│   └── mock-provider-upstream.ts     ← real http.createServer recording requests
├── fixtures/
│   ├── fixture-credential.ts         ← the one deliberately-custodied FAKE credential
│   ├── keys.ts                       ← real ES256/RS256 assertion keys + service key; real signer
│   └── seed.ts                       ← real company + real one-tx custody attach (+ real /authorize helper)
├── leak-audit/
│   ├── leak-audit.ts                 ← the reusable capture over real instrumentation surfaces
│   └── leak-audit.test.ts            ← SELF-TEST (no DB; proves the guardrail)
└── seam1-composed-acceptance.test.ts ← the live composed matrix (1 smoke + 43 scenarios)
```
