# Seam-1 composed acceptance harness (PERMANENT scaffold)

**Status:** STRUCTURE + fixtures + adversarial matrix + leak-audit instrumentation.
This is the reusable skeleton. The full endpoint wiring is intentionally **not**
here — the against-frozen-contract calls are clearly-marked TODOs awaiting the
frozen **Build 2** resolve contract and the real **Build 3** Phantom broker.

## What seam 1 is

The real Phantom provider-lane broker asks the real Paperclip control plane for a
tenant's provider credential over a **service-to-service HTTP call**, bound to a
**live execution**, and Paperclip returns the credential custodied by its **real
`secretService`** — while the credential string must never leak into any log,
span, error, receipt, DTO, the test reporter, or the worker.

Authoritative design:
`docs/plans/2026-08-10-seam1-execution-bound-resolution-design.md`
(on `feat/provider-connections-backend`). The exact contract is transcribed into
[`contract.ts`](./contract.ts) — the single source of truth for paths, headers,
request/response shapes, and the error taxonomy.

## Boot orchestration

Three participants; the Phantom↔Paperclip hop is a **real HTTP call**, never an
in-process function call.

```
 ┌─────────────────────────────┐        REAL HTTP (localhost)      ┌───────────────────────────────┐
 │ Build 3: Phantom broker     │  POST /internal/provider-         │ Paperclip control plane        │
 │ stand-in                    │  connections/resolve              │ (real Express app + real       │
 │ boot/phantom-broker.ts      │ ───────────────────────────────▶ │  instrumentation, real listener)│
 │  • mints REAL ES256/RS256   │  X-Internal-Service-Key +         │ boot/paperclip-server.ts       │
 │    assertion (fixtures/keys)│  x-phantom-execution-assertion    │  • real embedded Postgres      │
 │  • holds token only in      │ ◀─────────────────────────────── │  • real secretService custody  │
 │    forward() scope          │  200 { token, ... }  (or fixed    │  • Build 1/2 routers = TODO    │
 └──────────────┬──────────────┘  secret-free error)               │    (mountInternalRoutes hook)  │
                │ pinned upstream Authorization header              └───────────────────────────────┘
                ▼ REAL HTTP
 ┌─────────────────────────────┐
 │ MOCK upstream provider      │  real http.createServer that records every request
 │ boot/mock-provider-upstream │  (proves the token rode ONLY the pinned auth header)
 └─────────────────────────────┘
```

- **Paperclip** (`boot/paperclip-server.ts`) — boots a **real** embedded
  Postgres (patched `embedded-postgres`, real drizzle migrations), constructs a
  **real** Express app carrying the **exact production instrumentation sandwich**
  around the resolve route (`express.json` + `captureRawBody` → `httpLogger` →
  routers → `errorHandler`), and opens a **real** `127.0.0.1` TCP listener. The
  Build-1/Build-2 routers mount through the documented `mountInternalRoutes(app,
  db)` hook; absent it (today, on `main`) a deterministic `501` placeholder
  answers the internal paths so the real HTTP boundary is exercised now.
- **Phantom broker** (`boot/phantom-broker.ts`) — the Build-3 stand-in. Mints the
  execution-bound assertion from frozen binding state, calls resolve over real
  HTTP with both auth factors, confines the token to `forward()` scope, pins it to
  the upstream `Authorization` header, relays a sanitized response, and **fails
  closed** on any non-200. The resolve POST is real code; it returns `501` until
  Build 2's route is mounted.
- **Mock upstream** (`boot/mock-provider-upstream.ts`) — a real `http.createServer`
  recording every request; the only network mock in the topology.

## How the REAL boundary + REAL custody are wired (not stubbed)

| Concern | Wiring | Real today? |
|---|---|---|
| Phantom↔Paperclip hop | `fetch()` → real `127.0.0.1` listener | **Yes** |
| Paperclip HTTP app + instrumentation | real `express.json`/`httpLogger`/`errorHandler` modules | **Yes** |
| Postgres | real embedded-pg + real migrations | **Yes** |
| Credential custody | `secretService(db).create(...)` (AES-256-GCM), reveal via `resolveSecretValue` — the exact primitive `attachCredential` calls | **Yes** |
| `company_model_providers` projection (connected, shared `secretId`) | real row | **Yes** |
| Assertion signature | real ES256/RS256 via `node:crypto` (only the *signer identity* is substituted) | **Yes** |
| Upstream inference | mock `http.createServer` | mock (by design) |
| `provider_connections` authority row | **TODO** — table not on `main`; swap to real `attachCredential` one-tx path | pending |
| Build 1 `/authorize` record | **TODO** — via the real endpoint over HTTP | pending |
| Build 2 `/resolve` route | **TODO** — `mountInternalRoutes` + frozen contract | pending |
| Build 3 real broker | **TODO** — replace the stand-in resolver | pending |

Only the fixture credential is a deliberately-custodied secret (an obviously-fake
`sk-ant-FAKE-...` value, unique per run — [`fixtures/fixture-credential.ts`](./fixtures/fixture-credential.ts)).
Everything else the harness seeds is non-secret.

## Leak-audit instrumentation (the critical piece)

DTO isolation is **not** proof. [`leak-audit/leak-audit.ts`](./leak-audit/leak-audit.ts)
installs a reusable capture over the **real** credential-exposure surfaces and
fails if the custodied token appears in any of them outside an explicit
sanctioned-channel allowlist (the resolve 200 body the broker reads; the pinned
upstream `Authorization` header). Its own failure message masks the token, so the
guardrail can never become a leak. Hooked paths (mapped to the Paperclip source
inventory):

| Surface | Real target hooked | How |
|---|---|---|
| `LOG_PINO` | the process-wide pino `logger` singleton (`server/src/middleware/logger.ts`) — the only pino instance; `httpLogger` + all service logs go through it | wrap every level method **and `child()` recursively** (pino-http logs via a child), capturing the record — incl. the `customProps` 4xx/5xx request-body path and the `errorHandler`→`res.__errorContext`→`customProps` bridge — before the transport |
| `STDOUT` / `STDERR` | `process.stdout.write` / `process.stderr.write` | wrap; catches the pino-pretty transport output **and the vitest default-reporter output** (there is no custom reporter) |
| `CONSOLE` | `console.{log,info,warn,error,debug}` | wrap (nothing in the server patches console) |
| `RESPONSE_BODY` | raw HTTP response bodies fed via `recordResponseBody(label, body)` — receipts, error responses, worker-facing responses, the broker relay | scanned against the allowlist |
| `SPAN_OTLP` | OTel export bodies via `attachOtlpSpanCollector()` | real collector, ready for a full-`createApp`-with-OTel boot (`server/src/instrumentation.ts` is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set) |

The redaction gaps this guardrail exists to cover (from the source inventory):
the only HTTP-path redactor (`redactSensitive`) is **key-name based**, and the
value-aware redactor (`server/src/redaction.ts`) is wired to telemetry/command
logging, **not** the HTTP path — so a token as a plain value under a benign key
would slip past every existing scrubber. The leak-audit is value-based and
surface-exhaustive by construction.

`leak-audit/leak-audit.test.ts` is a **self-test** proving the capture catches a
planted secret in every hooked surface and passes clean otherwise — it runs today
with no DB or endpoints.

## File structure

```
server/src/__tests__/acceptance/seam1/
├── README.md                         ← this file
├── contract.ts                       ← FROZEN-contract surface (paths, headers, shapes, errors)
├── boot/
│   ├── paperclip-server.ts           ← real embedded-pg + real instrumentation + real listener
│   ├── phantom-broker.ts             ← Build 3 stand-in (real assertion mint + real resolve HTTP + forward())
│   └── mock-provider-upstream.ts     ← real http.createServer recording requests
├── fixtures/
│   ├── fixture-credential.ts         ← the one deliberately-custodied FAKE credential
│   ├── keys.ts                       ← real ES256/RS256 assertion keys + service key; real signer
│   └── seed.ts                       ← real company/agent/run + real custody + real projection (+ TODO connection/authorize)
├── leak-audit/
│   ├── leak-audit.ts                 ← the reusable capture over real instrumentation surfaces
│   └── leak-audit.test.ts            ← SELF-TEST (runs today; proves the guardrail)
└── seam1-composed-acceptance.test.ts ← runnable SCAFFOLD SMOKE + the full it.todo matrix
```

## Running

```sh
cd server
# self-test of the guardrail (no DB, always runs):
pnpm exec vitest run src/__tests__/acceptance/seam1/leak-audit/leak-audit.test.ts
# the composed scaffold (embedded-pg smoke + pending matrix):
pnpm exec vitest run src/__tests__/acceptance/seam1/seam1-composed-acceptance.test.ts
```

The composed spec `describe.skip`s on hosts without embedded-Postgres support.

## Completing the harness when Build 1/2/3 land

1. Rebase this branch onto a base that has `provider_connections`,
   `provider_execution_authorizations`, `provider_resolution_jtis`, the Build-1
   `provider-executions` routes and the Build-2 `provider-connections-resolve`
   route (i.e. after `feat/provider-connections-backend` merges).
2. Reconcile [`contract.ts`](./contract.ts) against the **frozen** merged source
   in one place (`CONTRACT_STATUS.frozen → true`).
3. In `fixtures/seed.ts`, swap the direct custody+projection for the real
   `attachCredential` one-tx path (`attachCredentialFixtureTODO`) and create the
   authorization record via the real `/authorize` endpoint (`buildAuthorizeRequest`).
4. Pass `mountInternalRoutes` to `bootPaperclip` to mount the real routers.
5. Replace the broker stand-in resolver with the real Build-3 broker driver
   (structure unchanged) and turn each `it.todo` into a live assertion.

Do **not** implement Build 2 or Build 3 logic in this harness.
