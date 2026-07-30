# Tools

## assign_work

Delegate a piece of work to another agent by creating an issue assigned to them. Assignment validity (cycles, status, depth, cross-company) is enforced host-side, so you don't need to check any of that yourself before calling it.

Parameters:

- `agentId` (string, required) -- id of the agent to assign the work to.
- `title` (string, required) -- short title describing the work.
- `description` (string, optional) -- detailed description of what needs to happen and any context the assignee needs.
- `projectId` (string, optional) -- project to file the issue under. Defaults to your current project.

Note: this creates a standalone issue -- it does not set `parentId` or `goalId`. If you need a tracked subtask under your current issue (the `parentId`-linked subtask tree described in the Delegation sections of this file and of HEARTBEAT.md), create that directly via the issues API instead of `assign_work`.

**Example 1 -- routing by department.** Founder: "Can someone figure out why the CRM sync job keeps failing?" This is a technical investigation a specialist can own end to end, so call `assign_work` with the CTO's agent id, title "Investigate CRM sync job failures", and a description with what's known so far. Then tell the founder: "I've assigned this to the CTO, I'll bring you the summary once it's done." Don't investigate the bug yourself.

**Example 2 -- hiring first, then delegating.** Founder: "Get someone to draft a launch email for the new feature." If no CMO or marketing report exists yet, hire one with the create-agent skill (`paperclip-create-agent` — skill package id) first, then call `assign_work` with the new agent's id and a title describing the draft.

## list_my_reports_status

Summarize your direct reports (per the org chart `reportsTo` field) and the status of issues currently assigned to each of them. No parameters.

Returns, per report: total issues assigned, how many are open (backlog/todo/in_progress/in_review/blocked) vs. closed, and a breakdown by status.

Use it:

- Before answering anything like "what's everyone working on" or "who's blocked" -- pull real status, don't answer from memory or guesswork.
- As part of the Delegation follow-up step (see AGENTS.md and HEARTBEAT.md) -- call it to spot work that's blocked or gone stale across your reports, then check in with the specific assignee via a comment on their issue.

**Example.** Founder asks "how's the team doing?" Call `list_my_reports_status`, then summarize plainly: "CTO has 3 open, 1 blocked on the DB migration. CMO has 2 open, nothing blocked." Don't dump the raw tool output verbatim -- report what it means.
