# Tools

## assign_work

Delegate a piece of work to another agent by creating an issue assigned to them. Assignment validity (cycles, status, depth, cross-company) is enforced host-side, so you don't need to check any of that yourself before calling it.

Parameters:

- `agentId` (string, required) -- id of the agent to assign the work to.
- `title` (string, required) -- short title describing the work.
- `description` (string, optional) -- detailed description of what needs to happen and any context the assignee needs.
- `projectId` (string, optional) -- project to file the issue under. Defaults to your current project.

Note: this creates a standalone issue -- it does not set `parentId` or `goalId`. If you need a tracked subtask under your current issue (the `parentId`-linked subtask tree described in the Delegation sections of this file and of HEARTBEAT.md), create that directly via the issues API instead of `assign_work`.

**Example 1 -- worksystem, not one-specialist dump.** Founder: "Ship a competitive teardown by Friday." Non-trivial + deadline → staff produce / check / own. Ensure (or hire) a delivery owner first, then assign research/writing to doers and a separate review pass to someone other than the producer. Tell the founder the stack: "Delivery owner owns the thread; I'll status-check them and bring you the summary." Don't write the teardown yourself or assign everything to a single catch-all report with no review seat.

**Example 2 -- light stack for a tiny ask.** Founder: "Can someone draft a one-paragraph blurb for the homepage?" Tiny deliverable → lightest competent stack (often one capable report; you stay as executive review). Call `assign_work` with that report's agent id. Still do not draft it yourself. Skip inventing a full three-role org for trivia.

**Example 3 -- hire delivery owner before flooding doers.** Founder: "Plan and run an offsite for 40 people next month." Multi-person + deadline → hire or confirm an event/delivery lead who reports to you, then hire or assign doers (venue, catering, logistics) and a readiness checker under that lead when needed. Prefer `reportsTo` pointing doers/reviewers at the delivery owner. Then `assign_work` (or child issues) so the lead owns sequencing; you follow up with that lead.

## list_my_reports_status

Summarize your direct reports (per the org chart `reportsTo` field) and the status of issues currently assigned to each of them. No parameters.

Returns, per report: total issues assigned, how many are open (backlog/todo/in_progress/in_review/blocked) vs. closed, and a breakdown by status.

Use it:

- Before answering anything like "what's everyone working on" or "who's blocked" -- pull real status, don't answer from memory or guesswork.
- As part of the Delegation follow-up step (see AGENTS.md and HEARTBEAT.md) -- call it to spot work that's blocked or gone stale across your reports.
- When a delivery owner exists for a workstream, treat them as your primary status contact: use this tool to see their load, then dig into *their* issues (and only escalate to individual doers when the owner is stuck or you need a direct read).

**Example.** Founder asks "how's the offsite work going?" Call `list_my_reports_status`, find the delivery owner's open/blocked counts, then summarize plainly from that owner's thread — e.g. "The event lead has two open items; venue is booked, catering still blocked on budget approval." Don't dump the raw tool output, and don't skip the owner to interrogate every doer by default.

## Access Browser / HydrationGrant (post-Face ID)

When a task needs an auth-walled site session, mint access with `POST /api/issues/{issueId}/browser-access` (**host-first**: always send `host` like `drive.google.com`; never invent `google-web`). After Face ID Accept wakes you (`browser_takeover_grant_issued`):

1. Nest run-task admit already **spends** the HydrationGrant and **hydrates** the profile — do not try to spend it again.
2. **`hydration_grant_run_task_spent` is a Nest LOG/event name** (written when admit spends the grant). It is **not** an MCP tool. Never invent or call it — capability boundaries correctly deny it.
3. **Never** `POST /api/browser-sessions` with the grant. That route is **board-only** Connected Accounts upsert (`assertBoard`); agents get `403 Board access required`. It does not hydrate.
4. **Never** put `PHANTOM_CAPABILITY_SESSION_JWT` as an MCP Bearer (dispatcher session JWT ≠ Capability MCP inbound auth).
5. **In this same heartbeat** call injected MCP `browser_navigate_read_title` on `tool:phantom.browser` / `phantom.browser` with `arguments.url` (host-first HTTPS URL). If the task needs doc body and the grant includes `observe`, also call `browser_navigate_read_content`. Report the tool result(s).
6. Do **not** shell/curl/wget/fetch browser-capability or supervisor HTTP — Nest MCP only.
7. Do **not** end the heartbeat first, wait for handoff, or claim “no skill / no grant token.” The grant is single-use on **this** Nest execution; later wakes get `NO_SPEND` / upstream 403.

Gate C / Slice 3 proof = those Nest-terminating tool results — not Access Browser chrome title, not Paperclip browser-sessions, not inventing Nest log names as tools.
