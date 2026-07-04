# Hosted Paperclip — Company Integrations v1 (GitHub App)

Status: **Approved for CTO implementation**  
Date: 2026-07-03  
Scope: Paperclip **core only** (no Phantom credential broker)

---

## 0. CTO handoff

### Assignment

Implement **Company Integrations v1** on Hosted Paperclip: company-scoped connect UX, agent allowlists, and `credentialRef` representation for future Phantom run-task metadata.

**Must ship:** GitHub App install + agent allowlist.  
**Stretch:** Google Drive read-only (only if GitHub is done).

### Non-negotiable constraints

1. **Paperclip owns** connect UX, company/member model, agent allowlists, and metadata shape.
2. **Phantom owns later** credential broker, `modelCredentialPolicy`, resolver, usage receipts, broker callbacks — **do not build** those in this issue.
3. **No raw tokens** in run-task metadata or agent config payloads sent to Phantom.
4. **Profiles ≠ credentials** — model profiles (reasoning, cheap summarization) must not hardcode whose API key is used.
5. Phantom credential precedence docs remain source of truth (tenant default → application override → fail closed; runtime credentials Phantom-owned in v1).
6. Reuse existing **company secrets** storage under the hood; do **not** invent a second vault product.

### UI placement (required)

Integrations live under **Company Settings**, as a **sibling of Secrets** — not a tab on Secrets / Provider Vaults.

```text
Company Settings
├── General
├── Members
├── Invites
├── Secrets              ← keep as-is (Secrets | Provider Vaults tabs)
└── Integrations         ← NEW
      ├── GitHub
      └── Google Drive (stretch)
```

| Surface | Purpose |
|---------|---------|
| **Secrets** | Named values (`CURSOR_API_KEY`, manual PATs) bound to agent env |
| **Provider Vaults** | Where secrets are stored (local, AWS SM, GCP, Vault) |
| **Integrations** | Connected SaaS apps (GitHub App, Drive OAuth), agent allowlist, `credentialRef` |

Route: `/company/settings/integrations`  
Nav: `CompanySettingsSidebar` — add **Integrations** next to **Secrets**.

**Do not** add Integrations as a third tab on the Secrets page. Provider Vaults are storage backends; Integrations are product connections (“Connect GitHub”).

### Data model (required direction)

```text
company_integrations
  id, company_id
  provider              -- "github" | "google_drive" | …
  status                -- connected | disconnected | error
  external_ref          -- e.g. GitHub App installation id
  secret_id?            -- optional FK to company secrets (encrypted material)
  config jsonb          -- repos, scopes, display metadata
  created_at, updated_at

agent_integration_grants
  agent_id
  company_integration_id
  allowed
  created_at
```

- Integrations are **first-class company objects**.
- Secrets may hold install/token material; UX is Connect/Disconnect, not “create secret named GITHUB_TOKEN.”
- Agent access is via **grants**, not only pasting env secret_refs (manual secrets may remain for power users / legacy external objects).

### Frozen defaults

| Question | Decision |
|----------|----------|
| Where in UI? | Company Settings → **Integrations** (sibling of Secrets) |
| Provider Vaults tab? | **No** — leave vaults for secret backends only |
| Scope of install | **Company-owned** GitHub App install (not per-user identity) in v1 |
| Drive in same sprint? | **Stretch only** |
| Tokens to Phantom? | **Never** — only `credentialRefs[]` |

---

## 1. Context

Phantom credential precedence is frozen:

- **Model credentials:** tenant default first; application override if tenant policy allows; fail closed if neither is valid.
- **Runtime credentials:** Phantom-owned only in v1.
- Profiles remain **intent**, not credential ownership.

Paperclip should own company integration UX first so agents can be granted tools before Phantom’s broker exists.

### Existing Paperclip building blocks (reuse)

| Exists | Use for |
|--------|---------|
| `company_memberships` | Owner/Admin may connect integrations |
| Company switcher | Active company context |
| Company secrets + `secret_ref` | Store install material securely |
| GitHub external objects (`GITHUB_TOKEN` / `GH_TOKEN`) | Prefer App install when present; don’t break PAT path overnight |
| Agent adapter env bindings | Pattern for “agent may use X” — evolve to grants |

### Does **not** exist yet

- Company Integrations page
- GitHub App install flow
- Agent integration allowlist as first-class grants
- `credentialRefs` on run-task metadata

---

## 2. Goal

Company admin clicks **Connect GitHub** → installs GitHub App on user/org → selects repositories → Paperclip stores installation reference securely → agents can be allowed to use that integration → future run-task can pass `credentialRefs[]` to Phantom (observe-mode).

**Why GitHub first**

- Safer than Gmail/Drive
- High agent value (issues, PRs, code)
- Clearer permissions model
- Natural Paperclip workflow; extends external-object resolver

---

## 3. Requirements

### Paperclip owns

1. Company/member model (already exists — use it).
2. Active company selection (already exists).
3. **Company Integrations** page under Company Settings (new).
4. Agent-level allowed integrations (grants).
5. Run-task metadata carrying `tenantId`, `identity`, and `credentialRefs[]` (shape now; Phantom observe-mode only).

### Phantom owns later (out of scope)

- `credentialRefs` resolution on ExecutionContext
- `modelCredentialPolicy`
- Credential resolver / broker / usage receipts
- Broker callback for app-owned secrets

### Functional

1. Owner/Admin: Connect GitHub via **smooth auto-create** (primary) or **manual** (fallback) — see §2.1.
2. Installation reference stored securely (secrets system under the hood).
3. Agent can be granted / revoked access to that company GitHub integration (Integrations page + agent settings).
4. Integration representable as `credentialRef` (no raw token in metadata or agent config sent outbound).
5. When agent runs, Paperclip may attach `credentialRefs[]` (+ tenant/identity) for Phantom observe-mode.
6. Prefer company-scoped install (not per-user GitHub identity) in v1.
7. Reuse/extend GitHub external objects when a company install/token is available.

### 2.1 GitHub connect UX (required)

Mirror Phantom’s Integrations GitHub workflow (`DialogTabConnection`): **auto-create is the default path**; manual entry is available but secondary.

#### Primary: Auto-create GitHub App (manifest flow)

GitHub’s [App Manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) flow — user never pastes App ID / PEM by hand.

```text
Company Settings → Integrations → GitHub
  → [Create GitHub App]  (primary button)
  → POST manifest to GitHub (org settings/apps/new)
  → User confirms on GitHub (name, permissions pre-filled)
  → Redirect back to Paperclip with one-time `code`
  → Paperclip exchanges code → app id, client_id, PEM, webhook_secret
  → Store securely (secrets under the hood)
  → Redirect to install app on org/repos
  → User selects repositories
  → company_integrations row = connected
```

Manifest should pre-declare Paperclip-appropriate permissions (contents/metadata/PRs/issues as needed for agents — **narrower than Phantom’s Actions/runner scopes**). Callbacks/setup URLs must point at Hosted Paperclip public URL.

**UX copy:** “Create GitHub App” / “Connect with GitHub” — not “paste your credentials.”

#### Secondary: Manual configure

Toggle: **Manually configure** (same pattern as Phantom’s “Manually Configure” / “Auto-create Github App” switch).

Fields for operators who already have an app (or GHES constraints):

- GitHub App ID
- Installation ID
- Private key (PEM upload)
- Optional: API base URL (github.com vs GHES)

Validate and store the same `company_integrations` shape as auto-create.

#### Why both

| Path | Who |
|------|-----|
| Auto-create | Default — most companies, lowest friction |
| Manual | Existing apps, GHES, security teams that provision apps centrally |

Do **not** ship manual-only. Auto-create is the product experience; manual is the escape hatch.

### Stretch (only if GitHub is done)

- Google Drive **read-only** connect + agent allowlist.
- No Gmail send, no Drive write.

---

## 4. Do not build

- Full credential broker
- Per-user Gmail send
- Google Drive write access
- Billing / chargeback
- Complex RBAC beyond Owner/Admin connect + agent allowlist
- Phantom-side enforcement beyond observe-mode contract
- Integrations tab inside Secrets / Provider Vaults
- Conference Room changes

---

## 5. Acceptance criteria

- [ ] Company Settings sidebar includes **Integrations** next to **Secrets**
- [ ] Route `/company/settings/integrations` lists providers (GitHub connected / not)
- [ ] **Primary:** Owner/Admin can **Create GitHub App** via manifest flow (no manual PEM paste)
- [ ] After manifest callback, user is guided to **install on org/repos** and select repositories
- [ ] **Secondary:** Manual configure path (App ID, Installation ID, PEM) works for existing apps / GHES
- [ ] Installation reference stored securely (no plaintext in agent adapter config)
- [ ] Agent can be allowlisted / revoked for company GitHub integration
- [x] `credentialRef` shape documented and emitted on run metadata (no secrets in payload)
- [x] No raw tokens sent to Phantom
- [ ] Phantom credential precedence docs remain source of truth
- [x] Existing CEO / task / agent pipeline unchanged
- [x] Manual `GITHUB_TOKEN` secrets still work for legacy external objects (no hard break)

---

## 6. Suggested implementation order

1. Schema: `company_integrations`, `agent_integration_grants` (+ migration)
2. Service + routes (company-scoped, membership authz)
3. Company Settings nav + Integrations page
4. **GitHub App manifest auto-create** (POST manifest → callback `code` → convert → store)
5. Install-on-repos redirect + repo selection persistence
6. Manual configure fallback (App ID / Installation ID / PEM)
7. Agent allowlist UI (integrations page + agent detail)
8. Document + emit `credentialRefs[]` on run metadata (observe-mode)
9. Wire external objects to prefer App install when present
10. Tests: manifest callback, manual path, authz, no token leakage
11. Stretch: Drive read-only

---

## 7. `credentialRef` (observe-mode contract)

Paperclip emits references only, for example:

```json
{
  "tenantId": "<company-or-tenant-id>",
  "identity": { "…": "caller identity claims as already used for Phantom" },
  "credentialRefs": [
    {
      "provider": "github",
      "integrationId": "<company_integrations.id>",
      "kind": "github_app_installation",
      "externalRef": "<installation id>",
      "purpose": "git"
    }
  ]
}
```

- `purpose` is **required** (GitHub install defaults to `git`; `api` is also supported).
- `requestedAccess` is **optional**; omitted means least privilege (`read`). Write is only honored when the company integration has `config.contentsPermission === "write"` **and** the resolve request explicitly asks for write.
- Never includes token, PEM, client_secret, refresh_token, or webhook_secret.

Phantom may log/observe in v1; must not require broker implementation in this sprint.

---

## 7.1 Path B — token-issue API (frozen)

**Frozen rule:** CredentialRefs are non-secret execution capabilities. Credential Resolver turns them into short-lived runtime secrets through providers. ExecutionContext stays replayable. Environment Adapter injects secrets into the sandbox. Receipts prove what was resolved without leaking the secret.

Path A (stuffing `ghs_` into adapter env as the primary design) is rejected.

```http
POST /api/companies/{companyId}/integrations/{integrationId}/credentials/token
Authorization: Bearer <run-scoped Paperclip service credential>
X-Paperclip-Run-Id: <run id>

{ "purpose": "git" | "api", "requestedAccess": "read" | "write", "agentId": "<uuid>" }
```

| Condition | Status |
|-----------|--------|
| Integration missing / wrong company | 404 |
| Disconnected / not ready | 422 |
| `requestedAccess=write` but `contentsPermission != write` | 403 |
| Auth / run / agent invalid | 401 / 403 |
| Unsupported `purpose` for provider | 422 |

**200 response:** `{ token, tokenType, expiresAt, scopes, provider, integrationId, externalRef }` — never PEM/client_secret.

Audit logs record resolve events **without** token material (`integrationId`, `agentId`, `runId`, `purpose`, `requestedAccess`, `outcome`, `scopes`).

Implementation reuses `resolveGitHubInstallationToken` / `createGitHubInstallationAccessToken`. Caller is Phantom’s `PaperclipCredentialProvider` only (run-scoped agent JWT).

---

## 8. Permissions

| Action | Owner/Admin | Operator / Advisor |
|--------|-------------|--------------------|
| View Integrations page | ✓ | read-only optional |
| Connect / disconnect GitHub | ✓ | — |
| Grant agent access | ✓ | — |
| Agent uses integration at runtime | if granted | if granted |

---

## 9. References

- Philosophy: Paperclip owns tools/authz; Phantom executes under policy
- Existing: `ui/src/components/CompanySettingsSidebar.tsx` (Secrets nav)
- Existing: `ui/src/pages/Secrets.tsx` (Secrets | Provider Vaults — leave alone)
- Existing: company secrets, agent `secret_ref`, GitHub external objects
- **UX reference (auto-create):** Phantom `webapp/src/views/ui/cards/integration/tabs/DialogTabConnection.tsx` — “Create GitHub App” manifest POST + `code` conversion + install redirect; toggle to manual fields
- GitHub docs: [Registering a GitHub App from a manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
- Related plan: `doc/plans/2026-07-03-conference-room-multiplayer.md` (governance; separate track)
