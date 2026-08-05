---
name: grant-bound-navigate
description: After Face ID HydrationGrant wake, call Nest grant-bound browser_navigate_read_title on phantom.browser — never Paperclip POST /api/browser-sessions and never PHANTOM_CAPABILITY_SESSION_JWT as MCP Bearer.
key: paperclipai/optional/browser/grant-bound-navigate
recommendedForRoles:
  - ceo
  - engineer
  - researcher
tags:
  - browser
  - hydration-grant
  - access-browser
  - gate-c
---

# Grant-bound navigate (post-Face ID)

Use this when a Face ID Accept just woke you with a HydrationGrant (`browser_takeover_grant_issued`) and the task needs a page title (or other grant-bound navigate proof) from an auth-walled site.

## Correct path

```text
Face ID Accept
  → wake carries HydrationGrant
  → Nest run-task admit spends grant + hydrates profile
    (Nest may log event hydration_grant_run_task_spent — NOT a tool)
  → call browser_navigate_read_title on tool:phantom.browser
  → report returned page title
```

1. Confirm Nest already handled spend/hydrate on this continuation (do not re-mint or re-spend). Spend is automatic on grant-bearing `POST /v1/execute/run-task` admit — you never invoke a spend tool.
2. **In this same grant-wake heartbeat**, call MCP tool `browser_navigate_read_title` on `tool:phantom.browser` / `phantom.browser` with `arguments.url` set to a **host-first** HTTPS URL (e.g. `https://docs.google.com/...` or `https://drive.google.com/`). If the task needs authenticated doc body and grant caps include `observe`, also call `browser_navigate_read_content` now.
3. Report the tool result(s). That is Gate C / Slice 3 proof.
4. Do **not** finish/dispose first or wait for `finish_successful_run_handoff` — the grant is already spent on this Nest execution; later wakes get `NO_SPEND` / upstream 403. Do not claim missing skill or grant token on this wake.
5. Do **not** shell/curl/wget/fetch browser HTTP — Nest MCP only.

## Forbidden

- **Do not** invent or call `hydration_grant_run_task_spent` (or any Nest log/event name) as an MCP tool. That string is a control-plane log event when Nest spends a HydrationGrant — not a capability. Calling it yields `tool \"…\" is not allowed for this capability`.
- **Do not** `POST /api/browser-sessions` with the HydrationGrant. That route is board-only Connected Accounts upsert (`assertBoard`). Agents get `403 Board access required`. It does not spend or hydrate.
- **Do not** put `PHANTOM_CAPABILITY_SESSION_JWT` as an MCP Bearer. That JWT is for the capability dispatcher session (SEC-DEC-205), not Capability MCP inbound auth.
- **Do not** invent `google-web` or other opaque application ids. Prefer `host` hostnames.
- **Do not** claim Gate C PASS from Access Browser chrome title / JPEG LIVE alone.

## Mint access (only when you lack a session)

If you still need interactive login, call `POST /api/issues/{issueId}/browser-access` with host-first fields (`host`, `FIRST_SESSION_ACTIVATION`, `riskTier=high`, `allowedCapabilities=["navigate"]`), then wait for Face ID — do not substitute `/api/browser-sessions`.

## When not to use

- Public HTML you can fetch without an authenticated site session.
- General Playwright/Puppeteer verification of your own app — use `agent-browser`.
- Drive file read / create (later slices). This skill is navigate+title under a spent grant.