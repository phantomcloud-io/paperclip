# Google Drive Integration v1

Status: **Approved for implementation**  
Date: 2026-07-05  
Scope: Paperclip **core only** (Path B token-issue; Phantom resolver observe-mode)  
Depends on: [Company Integrations v1 — GitHub](./2026-07-03-company-integrations-v1.md)

---

## 0. CTO handoff

### Assignment

Build **Google Drive** as the next company integration after GitHub. Company admins connect once; agents use approved Drive access through `credentialRefs[]` and the existing Path B token-issue API. **No Gmail in v1.**

### Frozen decisions

| Question | Decision |
|----------|----------|
| Provider string | `google` (not `google_drive`; rename existing stub) |
| Who can connect | Owner/Admin only |
| Accounts per company | One Google account for v1 |
| Read/write | Both supported; stored as `config.driveAccess` |
| v1 OAuth scope | `https://www.googleapis.com/auth/drive.file` only |
| Optional folder | `config.rootFolderId` for team planning folder |
| Gmail | Out of scope |
| Full Drive browse | Out of scope (`drive.readonly`, `drive`) |
| SSO OAuth client | **Same** Paperclip Google OAuth app (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) |

### Non-negotiable constraints

Same as Company Integrations v1:

1. Paperclip owns connect UX, grants, and `credentialRef` shape.
2. **No raw tokens** in run metadata, agent config, or activity logs.
3. Refresh token in encrypted **company secrets** via `secretId`.
4. Reuse `company_integrations`, `agent_integration_grants`, Path B token-issue route.
5. Phantom broker / Gmail / full Drive access remain out of scope.

---

## 1. Goal

```text
Company Settings → Integrations → Google Drive → Connect
```

One-click OAuth for the admin (like GitHub connect UX), with **stricter permission policy** than GitHub because Drive write can expose or mutate company documents.

Agents receive non-secret `credentialRefs`; Phantom resolves short-lived access tokens through Paperclip at runtime.

---

## 2. Provider model

### Integration row

```text
company_integrations
  provider: "google"
  kind (credentialRef): oauth_connection
  external_ref: <google-subject-id>
  secret_id: → encrypted refresh token + OAuth client binding
  config: GoogleDriveIntegrationConfig (see §4)
```

### CredentialRef (observe-mode)

Read:

```json
{
  "provider": "google",
  "integrationId": "<uuid>",
  "kind": "oauth_connection",
  "externalRef": "<google-subject>",
  "purpose": "drive_read",
  "requestedAccess": "read"
}
```

Write (only when integration allows):

```json
{
  "provider": "google",
  "integrationId": "<uuid>",
  "kind": "oauth_connection",
  "externalRef": "<google-subject>",
  "purpose": "drive_write",
  "requestedAccess": "write"
}
```

### Purpose constants

Extend `CREDENTIAL_REF_PURPOSES`:

```text
git | api | llm | drive_read | drive_write
```

(`gmail_*` purposes reserved for a future `google_gmail` or separate provider — not v1.)

### Codebase migration

Replace stub `google_drive` with `google` in:

- `INTEGRATION_PROVIDERS`
- `defaultCredentialRefKind` / `defaultCredentialRefPurpose`
- validators, tests, UI copy

Receipt labels (Phantom-side, documented here): `google/drive_read`, `google/drive_write`.

---

## 3. OAuth — one Paperclip Google application

The platform owns **one Google OAuth application** (Paperclip's identity with Google). Companies own **their Drive integrations** (refresh tokens, scopes, connected account).

| Layer | Env / storage | Scopes | Purpose |
|-------|---------------|--------|---------|
| **Platform** | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | App identity only | OAuth consent + token refresh |
| **Google SSO** (Better Auth) | Same platform OAuth app | `openid email profile` | User login session |
| **Google Drive integration** | Same platform OAuth app + per-company refresh token in `company_secrets` | `drive.file` + offline refresh | Company tool access |

Do **not** introduce separate `GOOGLE_DRIVE_OAUTH_*` env vars. They duplicate the platform OAuth app and confuse ownership.

### OAuth flow

1. Owner/Admin clicks **Connect Google Drive** (optionally selects Read only vs Read & write, optional `rootFolderId`).
2. `POST /api/companies/:companyId/integrations/google/oauth/start` → redirect URL + CSRF `state`.
3. User consents on Google (`access_type=offline`, `prompt=consent` on first connect for refresh token).
4. `GET /api/companies/:companyId/integrations/google/oauth/callback?code=&state=` → exchange code, store refresh token, upsert `company_integrations` row (`status: connected`).
5. UI shows connected email + disconnect.

Redirect URI (hosted example):

```text
https://paperclip.phantomagent.io/api/companies/{companyId}/integrations/google/oauth/callback
```

---

## 4. Company config (`GoogleDriveIntegrationConfig`)

Non-secret fields in `company_integrations.config`:

```json
{
  "phase": "connected",
  "connectedEmail": "ops@company.com",
  "googleSubject": "1234567890",
  "grantedScopes": ["https://www.googleapis.com/auth/drive.file"],
  "driveAccess": "read",
  "rootFolderId": "optional-folder-id"
}
```

| Field | Notes |
|-------|-------|
| `driveAccess` | `"read"` \| `"write"` — chosen at connect time |
| `rootFolderId` | Optional; agents should prefer creating/editing under this folder when set |
| `grantedScopes` | Persist what Google returned; v1 expects `drive.file` only |

Encrypted secret payload (via `company_secrets`):

```json
{
  "refreshToken": "...",
  "clientId": "...",
  "clientSecret": "..."
}
```

Or reference platform OAuth client from env and store only `refreshToken` in secret.

---

## 5. Scope policy

### v1 (ship)

```text
https://www.googleapis.com/auth/drive.file
```

Allows create/edit for files the app creates or the user explicitly opens/shares with the app. Avoids “agent can read my entire Drive.”

### Later (explicit elevation — not v1)

| Scope | Use |
|-------|-----|
| `drive.readonly` | Browse existing company folders |
| `drive` | Full Drive — avoid for agents |

### Never in this issue

- Any `gmail.*` scope
- Bundling Drive + Gmail in one consent

---

## 6. Runtime flow (Path B)

```text
Company admin connects Google Drive
  → Paperclip stores encrypted refresh token
  → company_integrations.status = connected

Agent run
  → Paperclip attaches credentialRefs[] (granted integrations only)
  → Phantom PaperclipCredentialProvider POST .../credentials/token
  → Paperclip validates run + agent + grants + driveAccess
  → Paperclip refreshes Google access token
  → Returns short-lived token (never refresh token)
  → Receipt: google/drive_read | google/drive_write
  → Phantom injects into sandbox; agent calls Drive API
```

Extend existing endpoint:

```http
POST /api/companies/{companyId}/integrations/{integrationId}/credentials/token
```

Request body (existing shape; extend allowed `purpose` values):

```json
{
  "purpose": "drive_read",
  "requestedAccess": "read",
  "agentId": "<uuid>"
}
```

Write:

```json
{
  "purpose": "drive_write",
  "requestedAccess": "write",
  "agentId": "<uuid>"
}
```

### Access rules

| Rule | Behavior |
|------|----------|
| Connect / disconnect | Owner/Admin only |
| `driveAccess=read` | Emit only `drive_read` credentialRefs; deny `drive_write` token issue |
| `driveAccess=write` | Emit `drive_read` and `drive_write` refs; write token requires `requestedAccess: write` |
| Agent grant | Reuse `agent_integration_grants`; explicit deny honored |
| Run scope | Same as GitHub: agent JWT + `X-Paperclip-Run-Id`, active/recent run |
| Audit | Log purpose, outcome, scopes — **never token material** |

---

## 7. UI

Add **Google Drive** card on `/company/settings/integrations` (sibling of GitHub):

- **Connect Google Drive** (primary)
- Access level: Read only / Read & write
- Optional root folder ID (advanced / collapsible)
- Connected account email
- **Disconnect**
- Agent allowlist — reuse grants UI from GitHub

Copy must distinguish:

- “Sign in with Google” (SSO) ≠ “Connect Google Drive for agents” (company integration)

No Gmail card. No full-Drive browse toggle.

---

## 8. Out of scope

- Gmail (`gmail.readonly`, `gmail.send`, `gmail.modify`)
- Full Drive scopes (`drive.readonly`, `drive`)
- Per-user Google accounts per agent
- Phantom-side Google provider beyond existing credentialRef + token-issue contract
- File picker UI (v1: `rootFolderId` config + files app creates)
- Google Calendar, Sheets-only scopes, etc.

---

## 9. Suggested implementation order

1. Plan + constants: `google` provider, `drive_read` / `drive_write` purposes, `GoogleDriveIntegrationConfig` types
2. Ensure `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are set for hosted; add Drive callback URI in GCP
3. Service: OAuth start/callback, refresh token storage, disconnect
4. Routes: OAuth start/callback (company-scoped, Owner/Admin authz)
5. Extend `issueCredentialToken` for `provider === "google"`
6. Extend `listCredentialRefsForAgent` to emit correct purpose(s) from `driveAccess`
7. UI: Google Drive card on Integrations page
8. Tests: OAuth callback, authz, write denied when read-only, no token leakage in logs/metadata
9. OpenAPI + activity log actions

---

## 10. Acceptance criteria

- [ ] `INTEGRATION_PROVIDERS` includes `google` (stub `google_drive` removed)
- [ ] Reuses platform `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (no `GOOGLE_DRIVE_OAUTH_*`)
- [ ] Owner/Admin can connect / disconnect Google Drive
- [ ] Refresh token stored encrypted; never in run metadata or agent config
- [ ] `driveAccess` read vs write enforced at connect and token-issue
- [ ] Optional `rootFolderId` persisted in config
- [ ] Agent grants reuse GitHub pattern
- [ ] `credentialRefs` emit `drive_read` / `drive_write` per rules in §6
- [ ] Path B token-issue returns short-lived access token for granted agent runs
- [ ] Activity audit without token material
- [ ] No Gmail scopes requested or stored

---

## 11. References

- [Company Integrations v1 — GitHub](./2026-07-03-company-integrations-v1.md) — schema, Path B, grants
- `server/src/services/company-integrations.ts` — GitHub token-issue pattern
- `server/src/auth/google-oauth.ts` — SSO only; do not extend for Drive
- `ui/src/pages/CompanyIntegrations.tsx` — GitHub card UX reference
- Google: [drive.file scope](https://developers.google.com/drive/api/guides/api-specific-auth#drive.file)
