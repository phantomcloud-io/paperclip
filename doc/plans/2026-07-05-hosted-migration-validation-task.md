# Hosted Migration Validation — CEO Task Brief

Status: **Ready to assign**  
Date: 2026-07-05  
Assignee: **Conference Room CEO** (facilitator lane)  
Goal: Prove Paperclip + Phantom Agent + GitHub App work end-to-end so the team can move daily work off the workstation and onto hosted Paperclip.

---

## Context

We are validating the path from **local workstation dev** (ngrok → localhost) toward **hosted Paperclip** (`https://paperclip.phantomagent.io`).

- **Local dev** runs with hostname guard **ON** (`local_trusted` + `private`). That is expected and correct.
- **Hosted production** runs `authenticated` + `public` — guard is **OFF** there. Phantom runtimes are unaffected on hosted as long as they use `https://paperclip.phantomagent.io`.

This task validates both lanes where relevant, with local ngrok as the immediate testbed.

---

## Current environment snapshot (2026-07-05)

| Item | Value |
|------|--------|
| Local ngrok | `https://5fcd-136-57-239-147.ngrok-free.app` |
| Local Paperclip | `http://127.0.0.1:3100` |
| Hosted Paperclip | `https://paperclip.phantomagent.io` |
| Phantom company ID | `8c34fa0f-8b39-4a16-baaa-cc746f7a9226` |
| GitHub org | `PhantomOrganization` |
| GitHub App ID (target) | `4213403` |
| Local GitHub integration | `5064da9d-80e8-48cb-a978-a2df3c5adc78` — status **disconnected**, phase **awaiting_manifest_callback** (needs reconnect after URL update) |

**Phantom runtime rule:** `PAPERCLIP_API_URL` must be the **public https** URL (ngrok or hosted), **never** `127.0.0.1`.

**Note:** Ignore old stopped-task notifications from previous restart cycles. Current dev is healthy (pid 319913); ngrok URL above is active as of last board confirmation.

---

## What this validates (five gates)

```text
1. Paperclip reachability
2. GitHub App integration
3. Phantom runtime can call back into Paperclip
4. Phantom can use GitHub credentialRefs (+ Path B token issue)
5. Conference Room still works
```

---

## Preflight before CEO starts (config drift)

Confirm all three match **exactly** before running B–D. ngrok restarts invalidate GitHub App URLs.

```text
☐ ngrok URL currently active (GET /api/health via ngrok → 200)
☐ GitHub App 4213403 URLs match current ngrok host
☐ Paperclip allowedHostnames includes current ngrok host
```

Board status: **GitHub App URLs updated** (2026-07-05) — CEO may proceed with B4–B6.

---

## Board action (completed)

GitHub App **4213403** updated with ngrok URLs (board confirmed 2026-07-05):

| Field | URL |
|-------|-----|
| Homepage URL | `https://5fcd-136-57-239-147.ngrok-free.app` |
| Webhook URL | `https://5fcd-136-57-239-147.ngrok-free.app/api/integrations/github/webhook` |
| Callback URL | `https://5fcd-136-57-239-147.ngrok-free.app/api/companies/8c34fa0f-8b39-4a16-baaa-cc746f7a9226/integrations/github/manifest/callback` |
| Setup URL | `https://5fcd-136-57-239-147.ngrok-free.app/api/companies/8c34fa0f-8b39-4a16-baaa-cc746f7a9226/integrations/github/setup` |

After ngrok restarts, these URLs change — update GitHub again or use hosted URLs for production validation.

---

## CEO validation checklist

Post a Conference Room summary comment when done. Mark each PASS/FAIL with evidence (run id, HTTP status, screenshot, or API snippet).

### A. Control plane reachability

1. **Local via ngrok** — `GET /api/health` through ngrok returns `status: ok` and `deploymentMode: local_trusted`.
2. **Hosted** — `GET https://paperclip.phantomagent.io/api/health` returns `status: ok` and `deploymentExposure: public`.
3. **Hostname guard** — Confirm ngrok hostname works (403 before allowlist = fail; 200 after = pass). Document that guard is local-only.

### B. GitHub App integration (local ngrok lane)

4. **Reconnect integration** — In Board → Company Settings → Integrations → GitHub, complete connect for PhantomOrganization (manifest callback or manual configure with App ID `4213403` + installation id + PEM if needed).
5. **Integration status** — `GET /api/companies/8c34fa0f-8b39-4a16-baaa-cc746f7a9226/integrations` shows GitHub `status: connected` with `appId: "4213403"` in config.
6. **Webhook delivery** — Trigger a test event (e.g. open/update a test issue in a connected repo). Confirm Paperclip receives webhook (activity log or server log line).

### C. Phantom runtime ↔ Paperclip

7. **Runtime env** — On a Phantom agent run, verify injected env: `printenv PAPERCLIP_API_URL` is `https://5fcd-136-57-239-147.ngrok-free.app` (local test) or `https://paperclip.phantomagent.io` (hosted test). Must **not** be `127.0.0.1`.
8. **API mutation** — Assign a trivial smoke issue to a Phantom-backed agent. Agent posts a comment via API and updates issue status. Capture run id + comment id.
9. **credentialRefs** — Inspect latest run metadata: GitHub integration emits `credentialRef` with `provider: github`, `integrationId`, `purpose: git`. No raw tokens in metadata.

10. **Path B token issue** — During an active agent run, Paperclip `POST /api/companies/{companyId}/integrations/{integrationId}/credentials/token` returns **200** for the GitHub integration. Evidence required:
    - activity log entry `company_integration.credential_token_issued`
    - response includes `tokenType` + `expiresAt` (token value must **not** be pasted into comments/logs)
    - proves resolver path, not accidental PAT use

### D. GitHub access through Phantom

11. **Repo read via App installation token** — Agent run performs read-only git/GitHub API against a repo granted to the GitHub App installation. PASS requires **explicit** evidence that access used the App path, not merely “no error”:
    - `credentialRef` present on run metadata (`kind: github_app_installation`)
    - token issue endpoint called (see C10)
    - Phantom resolver log: `github_app_installation` resolved (if visible)
    - git/API operation succeeded
    - **Not sufficient alone:** “no PAT in env” — another token could still be present

12. **Issue/PR linkage** — Create or reference a GitHub issue/PR from Paperclip task context; confirm external object resolution works.

### E. Conference Room / CEO facilitator

12. **CEO chat** — Send a message in Conference Room; CEO facilitator streams a reply via Model Provider (not Phantom wake on every message).
13. **Display names** — User messages show human display names, not raw user ids.

### F. Hosted migration gate (stretch — run after local PASS)

14. Repeat B–D on **hosted** Paperclip with `PAPERCLIP_API_URL=https://paperclip.phantomagent.io` and production GitHub App URLs pointing at hosted callbacks/webhook.
15. Document any deltas vs local (auth, CORS, webhook latency, agent cold start).

---

## Pass criteria (two different GO decisions)

**Local GO** (A1–A3, B4–B6, C7–C10, D11–D12, E12–E13 on ngrok lane):

> Migration path is viable — continue building/integrating with public callback via ngrok.

**Hosted GO** (F14–F15 after local GO):

> Primary workflow may move off the workstation onto `paperclip.phantomagent.io`.

These are **different decisions**. Local GO does not authorize workstation deprecation.

---

## Failure triage hints

| Symptom | Likely cause |
|---------|----------------|
| 403 on ngrok `/api/health` | Hostname not in allowlist — run `pnpm paperclipai allowed-hostname <ngrok-host>` and restart |
| Phantom run can't comment | `PAPERCLIP_API_URL` still loopback or stale ngrok URL |
| Webhook never arrives | GitHub App webhook URL stale; ngrok down; integration disconnected |
| GitHub ops fail in run | Agent missing integration grant; installation missing repo; credentialRef not emitted; token issue endpoint 403 |
| Token issue 403/empty | Agent not granted integration; no active run; integration disconnected |
| CEO chat 404 on stream | Dev server stale — restart `pnpm dev` |

---

## Deliverable

One Conference Room thread comment titled **"Hosted Migration Validation — Results"** containing:

- Checklist table PASS/FAIL
- ngrok URL used + timestamp
- GitHub App webhook URL confirmed
- Phantom run id(s) with API + GitHub evidence
- Recommendation: **Local GO / Hosted GO / NO-GO** (separate verdicts)
