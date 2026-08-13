# Provider Sign-in / Provider-Lane — 5b/6 Resumption Manifest

**Status: 5b/6 substantially complete; composed acceptance PENDING.**
Paused 2026-08-09 on the account weekly usage limit (resets 9am America/New_York) — an operational constraint, not a code failure. Do NOT label E2E complete until the composed Compose-harness run (resume step 4/5) passes.

**Authority doc:** `proxy-mobile/docs/PROVIDER_CONNECTIONS_BACKEND_CONTRACT.md`.
**Security checkpoint:** Step 5a = 14/14 PASS; broker A (credential confidentiality) + B (capability confinement) = PASS (demonstrated against fake credentials + mock upstream).
**Excluded (separate debt, do NOT pull in):** #24 — migration of the legacy API-key/BYOK runtime path onto the hardened lane.

---

## 1. Completed slices — repo / worktree / branch / HEAD / clean

| Slice | Repo | Worktree path | Branch | HEAD SHA | Clean |
|---|---|---|---|---|---|
| Control plane (Steps 1–4, #12, actorCompany, orphan cleanup) | paperclip | `/home/ben/repos/paperclip/.worktrees/provider-connections` | `feat/provider-connections-backend` | `78432fc6ab44944127710e72512b226c4d3178a8` | YES |
| Broker enforcement + real seams | phantom/api | `/home/ben/repos/phantom/api-provider-lane` | `feat/provider-lane-broker` | `e2e19e76bfa6b10b61f1bf57fd0a63114ab8c041` | YES |
| Loopback + ceremony adapters | phantom/agent | `/home/ben/repos/phantom/agent/.worktrees/provider-lane` | `feat/provider-lane-loopback` | `f9aa4e6762ace2c23eca9fee9db4c155592d4265` | YES |

All three worktrees clean. **Nothing pushed.** Base of each branch = its repo's `main`.
Isolation note: the shared `phantom/api` checkout carries a concurrent session's uncommitted `agent-catalog/*` work (detached HEAD) and `phantom/agent` is on a peer's `fix/access-browser-host-h1-h3` — hence the isolated worktrees above; do not disturb the shared checkouts.

## 2. Ordered feature commits

**paperclip `feat/provider-connections-backend`** (`main..HEAD`, oldest→newest):
1. `d7276c0e3` feat(interactions): add wake_assignee_on_respond continuation policy
2. `fa9152616` feat(db): ProviderConnection + authentication-session persistence
3. `76dfbdf8f` feat(provider-connections): control-plane session/connection service
4. `01d3be2b6` feat(provider-connections): wire the 5 provider sign-in plugin routes
5. `8cbf5105e` feat(interactions): sensitive ceremony response sink for one-time auth codes
6. `52885bb9f` fix(plugins): actorCompany resolution fails closed on exactly-one-company
7. `ae0c5f441` feat(provider-connections): durable credential custody (attachCredential)
8. `8580eee40` fix(provider-connections): make attach credential custody orphan-safe
9. `78432fc6a` test(plugins): prove actorCompany company resolution fails closed

**phantom/api `feat/provider-lane-broker`**:
1. `f1b48b0` feat(provider-lane): broker-enforced LLM inference lane (confidentiality + confinement)
2. `e2e19e7` feat(provider-lane): back budget + revocation seams with real Prisma providers

**phantom/agent `feat/provider-lane-loopback`**:
1. `a620f05` feat(runtimeshim): provider-lane loopback + no-credential-in-env proof
2. `f9aa4e6` feat(runtimeshim): provider sign-in ceremony adapters (loopback provider lane)

## 3. Exact passing test commands + results (all re-run/verified)

**paperclip** (from `/home/ben/repos/paperclip/.worktrees/provider-connections`):
- `cd server && pnpm exec vitest run src/__tests__/provider-connections-custody.test.ts src/__tests__/provider-connections-service.test.ts` → **17 passed** (custody incl. orphan cleanup + service lifecycle/race/entitlement-adjacent).
- `cd server && pnpm exec vitest run src/__tests__/sensitive-interaction-input.test.ts src/__tests__/issue-thread-interactions-service.test.ts` → **52 passed** (#12 sink single-use + redaction; wake_assignee_on_respond; leak assertions).
- `cd server && pnpm exec vitest run src/__tests__/plugin-scoped-api-routes.test.ts` → **12 passed** (incl. actorCompany 1-company allow, 0/>1 deny).
- `cd packages/db && pnpm exec vitest run src/provider-connections-schema.test.ts` → **4 passed** (migration 0156/0157 apply; active-scope unique index; revoke-frees-scope; cross-company isolation).
- `cd packages/plugins/phantomagent-plugin-paperclip && pnpm exec vitest run tests/provider-connections.spec.ts` → **16 passed** (route entitlement 403 / kill-switch-beats-exempt / 409 / start-resume / cancel).
- Typecheck: `pnpm --filter @paperclipai/{shared,db,plugin-sdk,server} typecheck` + plugin typecheck → all PASS.

**phantom/api** (from `/home/ben/repos/phantom/api-provider-lane`; `node_modules` symlinked from sibling `/home/ben/repos/phantom/api`):
- `npx jest src/provider-lane src/worker-runtime/worker-runtime.controller.llm-call.spec.ts` → **36 passed** (17 adversarial + 17 real-seam + 2 controller).
- Pre-existing UNRELATED failures confirmed by stashing (out of scope, not touched): `@types/multer` `File` in model-transcription; `governance-resolution-builder.spec`; `network-governance-evaluator.spec`; a stale `ou-trial-spend.spec.ts` where-clause expectation; `worker-mcp-gateway-platform-capability.integration.spec.ts`.

**phantom/agent** (from `/home/ben/repos/phantom/agent/.worktrees/provider-lane`):
- `go build ./... && go vet ./... && go test ./internal/runtimeshim/... -race` → PASS (loopback 9 tests: no-cred-env, JWT-forward, no-cred-in-response, unknown-provider; ceremony deterministic tests: env isolation/no-os.Setenv, challenge parse, sensitive-artifact isolation, codex poll, stdin feed, temp cleanup; codex real-CLI spike observed the real device challenge; setup-token spike SKIPs headless).

## 4. Confirmed seam-1 call path (real broker credential resolver)

The broker must get the credential server-to-server without the AI runtime seeing plaintext. Reuse Phantom's existing boundary:
- `phantom/api/src/business-credentials/paperclip-credential.provider.ts` `resolve(ref, channel)`:
  `POST {channel.baseUrl}/api/companies/{companyId}/integrations/{ref.integrationId}/credentials/token`
  headers `Authorization: Bearer {channel.serviceCredential}`, `X-Paperclip-Run-Id: {channel.runId}`; body `{ purpose, requestedAccess, agentId }`; returns `{ token }` (held server-side only).
- Reached at run time via `phantom/api/src/ai-provider-policy/runtime-provider-resolution.service.ts` (OU-inherited credentialRef) → `ResolvedBusinessCredential`.
- Paperclip side authorizes at `paperclip/server/src/routes/company-integrations.ts` — `resolveCredentialTokenActor` (~L81, requires agent + run + company match; rejects non-agent callers) → `issueCredentialToken` (~L1160), which for `agent_runtime`/`llm` returns `secrets.resolveSecretValue(companyId, secretId, "latest")`.
- **Wiring approach:** inject a real `CredentialResolver` into `ProviderLaneGatewayService` (replacing the fake in `src/provider-lane/`) that derives the execution's credentialRef from FROZEN execution state (same source as `execution.metadata.modelProviderResolution.provider`) and resolves it via the above run-scoped path. NO caller-selected `secretId`. Credential lives only in `forward()`'s local scope, added to the upstream auth header, never returned/logged/receipted.

## 5. RESOLVED (2026-08-09, read-only confirmation) — oauth_connection resolution

`issueCredentialToken` (`server/src/services/company-integrations.ts:1154`) resolves a credentialRef only by looking up **`companyModelProviders`** by row id (`:1202` → `secrets.resolveSecretValue(companyId, modelProviderRow.secretId, "latest")` `:1224`) or a **runtime-provider** row for `agent_runtime` (`:1246`). It has **NO** reference to `provider_connections`. So the existing endpoint does **not** resolve the ProviderConnection's `oauth_connection` credentialRef directly, and `attachCredential` (Step 4) currently stores the artifact only on the `provider_connections` row (its own `secretId`) — not as a `companyModelProviders` row.

**Seam-1 decision — recommended option (A):**
- **(A) Surface the oauth connection as a `companyModelProviders` row on ceremony success** (status `connected`, `secretId` = the custodied secret). The EXISTING run-scoped resolve endpoint (`:1202`) then covers it by that row's id — **no new endpoint or auth surface needed** — and it also makes the oauth connection appear in the model-providers list, matching the contract's "Model-providers surface" and the mobile `providerRowId` (= the list row). This is the deferred model-providers-surface step; it is the enabler for seam 1. Seam 1 becomes: (i) ceremony success also writes the `companyModelProviders` row; (ii) the broker's real resolver resolves that row's credentialRef via the existing `/credentials/token` path, server-side, credential held only in `forward()` scope.
- **(B) Alternative:** add a small authorized branch beside `issueCredentialToken` resolving `provider_connections.credentialRef → provider_connections.secretId → resolveSecretValue` under the same agent+run+company binding. More code, no list-surface benefit.
- **Recommendation: (A)** — reuses the proven run-scoped resolve boundary and aligns with the model-providers-surface contract. (Resume step 1 is now answered; proceed to seam 1 with option A.)

## 6. Intended seam-2 lifecycle insertion points (INTENDED — detailed map incomplete; verify on resume)

The cross-repo lifecycle map was not completed before the limit; the following are the intended insertion points to confirm:
- **Ceremony dispatch:** paperclip provider-connections `start-provider-auth-session` route → mint session → invoke the auth agent (`ctx.agents.invoke` → `heartbeat.wakeup`) → agent run dispatched to the Phantom worker via `phantom/api/src/execute/run-task.service.ts` `distributeExecution`.
- **Ceremony run kind:** the run needs a "ceremony" marker on the dispatch payload so the Go worker invokes `runClaudeSetupToken`/`runCodexLogin` (in `phantom/agent/internal/runtimeshim/capability_ceremony*.go`) instead of a normal task run. Insertion near the adapter dispatch in `run.go`/`exec.go`. (Confirm run-kind/payload shape.)
- **Sensitive artifact return (OPEN):** need a **worker → Paperclip** channel to carry the produced sensitive artifact into `attachCredential` custody. The MCP broker pattern is server→worker; a worker→Paperclip artifact-ingest boundary was NOT located — identify or add one (authorized, secret-safe).
- **#12 code → adapter stdin:** the human's pasted code lives in the paperclip `sensitive_interaction_inputs` sink (`consumeOnce`, single-use). Trace/establish the path from that sink to the waiting worker adapter's stdin (Anthropic code_entry only).

## 7. Compose files + proposed combined-harness location

Existing (per-repo, no combined harness):
- `paperclip/docker/docker-compose.yml` (+ `.quickstart.yml`, `.hosted.yml`, `.untrusted-review.yml`)
- `phantom/api/docker-compose.test.yml`
- `phantom/agent/docker-compose.browser-runtime.yml`
**Proposed:** a new `docker-compose.acceptance.yml` (top-level, likely under a new `e2e/` or in `phantom/api`) composing Paperclip control plane + Phantom API + a worker, plus a runner script, exercising **real HTTP boundaries** (services find each other via base-URL envs, e.g. `PHANTOM_API_BASE_URL`, the Paperclip base URL, `X-Paperclip-Run-Id`). Fake CLI executable, fake ceremony, fake credential stored through the REAL custody, mock provider upstream all plug in at the edges. One reproducible command for local + CI.

## 8. Remaining mocks + HANDOFF boundary

- **Mocked in the acceptance harness:** fake CLI executable; fake provider ceremony; fake credential (stored through the REAL secretService custody); controlled mock provider upstream. The broker's own credential resolver + upstream are still fakes until seam 1 is wired.
- **HANDOFF (needs Ben's real account, via the protected mobile/browser ceremony ONLY — never a credential in chat/task input):** completing a real subscription login + one minimal real-account dogfood inference replay. This is the final smoke test after the composed harness passes.

## 9. Resume order (after capacity resets)

1. **Confirm** whether Paperclip's existing credential-resolution endpoint authorizes + resolves `oauth_connection` (§5).
2. **Wire seam 1** and prove it independently through the real HTTP/custody boundary.
3. **Wire seam 2** and prove the real lifecycle path independently (§6).
4. **Build** the permanent Compose-style full-stack acceptance harness (§7).
5. **Run** the composed fake-credential/mock-provider acceptance suite (primary flow + acceptance cases: entitlement kill-switch, ceremony cancel/complete race, cross-company + foreign-execution resolution, revoked credentialRef, terminated execution, adapter failure/retry, broker/Paperclip resolution failure, mock-provider error/redirect, secret-absence across durable interactions/process-env/responses/logs/receipts).
6. **Stop for review** before the protected real-account dogfood replay.

**Do NOT label E2E complete until step 5's single composed run passes.** Do NOT pull in #24.
