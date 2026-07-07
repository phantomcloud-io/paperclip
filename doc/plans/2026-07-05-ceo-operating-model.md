# CEO Operating Model — Intelligence Is Not Authority

Status: **Approved direction** (post–hosted migration)  
Date: 2026-07-05  
Scope: Paperclip core — Conference Room, facilitator lane, workflow engine, authorization  
Depends on: Conference Room R1/R2a (`doc/plans/2026-07-04-conference-room-r2-facilitators.md`)  
Blocks: R2b advisor picker (must ship inside this governance model)

---

## Governing principle

> **AI agents never possess organizational authority. They produce recommendations and execute work assigned through the organization's governance and workflow policies.**

Corollary:

> **Intelligence is not authority.** AI participants possess expertise, not authority.

Everything in this plan falls out of that sentence.

---

## Problem

Conference Room R2a shipped a **fast CEO facilitator stream** (Model Provider text chat). It feels present but is blind and powerless in the wrong ways:

- No live company state — CEO asks humans to run curl
- No execution path — "I'll route to Repository Engineer" is performative text
- Legacy authz allows active agents to `tasks:assign` via API (simple mode) — contradicts governance intent
- R2b (Finance, Sales, CTO in room) is unscoped — risk of AI→AI command chains if shipped naively

Product need: **operating interface for an AI-native company** — rich multi-participant discussion, human-owned decisions, single governed execution path.

This is **not** a Conference Room-only project. Conference Room is the primary UX surface; the workflow engine and authorization layer are platform capabilities.

---

## Architecture — four layers

```text
Layer 1  Discussion        Anyone participates — agree, disagree, critique, recommend
Layer 2  Recommendations   Structured proposals — no commands, no assignments
Layer 3  Human Authority   Accept / Dismiss / Modify — humans (or human-created policy)
Layer 4  Workflow Engine   Issue → assignment → heartbeat → execution → completion
```

### Layer 1 — Discussion (open)

Participants in the room:

```text
Humans:  Owner, Admin, Operator, Member, Consultant, Guest (later)
AI:      CEO, CTO, Finance, Sales, Marketing, Repository Engineer, QA, External Consultant, …
```

Everyone may:

- Ask and answer questions
- Agree, disagree, build on ideas, critique assumptions
- **Recommend** work (opinion only)

Example:

```text
Ben:     Should we build Google Drive before Gmail?
CEO:     I recommend Google Drive first — lower risk, unlocks document workflows.
Finance: I agree — Gmail increases compliance surface significantly.
Sales:   I partially disagree — customers ask about Gmail, but Drive delivers more value first.
CTO:     Drive is ~half the engineering effort; OAuth patterns already exist.
```

This should feel like a real executive meeting. **No AI voting.** Surface **positions**, not tallies.

### Layer 2 — Recommendations (structured, non-binding)

AI emits recommendations — never commands:

```text
CEO Recommendation
  Verify GitHub integration status
  Suggested owner: Repository Engineer
  Estimated: ~30 seconds
  Reason: Hosted migration validation step B5

Finance Position: Agree — low-cost validation
Sales Position:   Disagree — finish hosted onboarding first
```

Nothing has happened yet. "Repository Engineer should implement this" is an **opinion**, not an assignment.

### Layer 3 — Human authority (closed)

Only humans decide (unless a **human-created automation policy** applies):

```text
Recommendation
      ↓
[ Accept ]  [ Modify ]  [ Dismiss ]
```

- **Accept** — workflow engine executes as proposed
- **Modify** — human edits scope/assignee, then Accept (most common path; prefer over "Reject")
- **Dismiss** — no execution

The human is not "approving the CEO." The human is **accepting a recommendation**.

Human authority map (unchanged from R1 — **no AI in this table**):

| Role | Powers |
|------|--------|
| Owner | approve, reject, assign, invite, settings, override |
| Admin | assign, approve within policy, invite |
| Operator | assign (within policy) |
| Member | comment, request |
| Consultant | advise, comment — **no assign, no settings** |

Consultant humans already have zero grants (`grantsForHumanRole("consultant") → []`). External consultant AI gets the same treatment at the API layer.

### Layer 4 — Workflow engine (sole execution dispatcher)

After Accept (or matching automation policy):

```text
Recommendation accepted
      ↓
Workflow Engine
      ↓
Create / update issue
      ↓
Assign agent (per policy + human edit)
      ↓
Heartbeat invoke
      ↓
Agent executes assigned work
      ↓
Progress streams to room + issue
      ↓
Completion
```

**The CEO never assigns anyone. Finance never assigns anyone. The workflow engine assigns.**

Humans do not manually assign in the common case either — they Accept; the engine dispatches.

---

## Separate concepts (do not conflate)

| Concept | Meaning | Owner |
|---------|---------|-------|
| **Participants** | Who is in the room | Presence layer |
| **Capabilities** | What an agent is good at (role, skills, prompt) | Agent config |
| **Authority** | Who may change the organization | **Humans + automation policies only** |
| **Execution** | Who performs assigned work | **Workflow engine → worker agents** |

### AI behavior classification (not permissions)

| AI behavior | Purpose | Organizational authority |
|-------------|---------|--------------------------|
| Executive Advisor | Strategic recommendations (CEO) | **None** |
| Domain Advisor | Finance, Legal, Sales, Security analysis | **None** |
| Worker | Executes assigned issues | **None** (except scoped execution of assigned work) |
| Observer | Watches, summarizes, alerts | **None** |

Every AI role: **zero organizational authority.** Authority comes from human membership roles and human-defined automation policies.

---

## Discussion vs workflow (hard rules)

### Allowed in discussion

```text
CEO ↔ Finance ↔ Sales ↔ CTO ↔ Consultant
Free conversation, agree/disagree, recommendations
```

### Forbidden everywhere

```text
CEO → Finance: investigate costs
Finance → Repository Engineer: build it
Repository Engineer → QA: verify it
QA: Done
```

No participant — **not even CEO** — directly tells another agent what to do in a way that triggers execution.

No AI voting or consensus governance.

No recursive AI management loops.

### Automation is not AI authority

```text
Policy (created by Ben):
  On GitHub webhook → auto-assign Repository Engineer
```

Deterministic automation enabled by a human. Not an AI decision. The workflow engine evaluates policy; agents do not.

Future: **Company Settings → Automation Policies** with human-owned toggles and audit trail.

---

## Company State service (awareness, not authority)

The CEO and advisors must not rely on chat memory for business facts.

Add `companyStateService.snapshot(companyId, opts)` — queried **every facilitator turn**:

```text
Company Snapshot (token-budgeted)
├── Active initiatives / validation status (e.g. PHA-1004 done, PHA-1006 running)
├── Recent issues (open, in_progress, recently done)
├── Agent availability (idle / running + current issue)
├── Integrations (connected / disconnected)
├── Run health (today success/fail rate)
├── Blockers
└── Pending human approvals
```

Inject compact markdown into facilitator system prompt. Same service feeds COO/advisors later — single source of truth, not prompt memory.

**Acceptance:** "What's GitHub integration status?" → CEO answers from live snapshot without asking Ben to curl.

---

## Recommendation cards (UI)

Replace facilitator `%%ACTIONS%%` strip-only stub with durable recommendation objects.

Server parses structured blocks; UI renders inline cards:

```text
┌─────────────────────────────────────────────────┐
│ Recommendation: Verify GitHub integration       │
│ Suggested: Repository Engineer · ~30s · low risk│
│ [ Accept ]  [ Modify ]  [ Dismiss ]             │
└─────────────────────────────────────────────────┘
```

On **Accept** → workflow engine path (issue create, assign, wake).  
On **Modify** → inline edit assignee/scope/description, then Accept.  
On **Dismiss** → archive recommendation, no side effects.

Stream execution progress back to room transcript and linked issue.

---

## Authorization hardening (close API loopholes)

Today (gap): simple mode allows any active company agent to `tasks:assign` via API.

Target:

| Actor | `tasks:assign` | Peer wake | Governance |
|-------|----------------|-----------|------------|
| Owner / Admin / Operator (human) | per membership | n/a | yes |
| Consultant (human) | **deny** | n/a | no |
| Any AI agent | **deny** | **deny** | **deny** |
| Workflow engine (system) | **allow** (policy-scoped) | **allow** (dispatch) | n/a |

Remove implicit CEO `canAssignTasks` as org authority — CEO recommends; engine assigns after Accept.

CEO agent may still **execute** work when assigned an issue (worker behavior).

Task bridge keys and scoped delegation remain for explicit human-configured boundaries.

---

## Relationship to existing Conference Room flows

| Existing (R1) | This plan |
|---------------|-----------|
| Proposal → Approve → Decision → Assign to CEO | Stays for formal governance; parallel to recommendation cards for operational asks |
| Consultant human invite | Model for external consultant AI — zero authority |
| R2a CEO facilitator stream | Gains state injection + recommendation cards; still no direct execution |
| R2b advisor picker | Ship **after** authz hardening; advisors are discussion-only |
| `wakeCeoForHumanMessage` (unused) | Do not revive as chat→execution bypass; use workflow engine after Accept |

Formal proposals (sidebar) = heavyweight governance.  
Recommendation cards (inline) = lightweight operational delegation.  
Both require human authority; neither grants AI org power.

---

## Dispatch requirements

Paperclip must distinguish **planning artifacts** from **executable work**.

Today `todo` has two meanings:

```text
todo + no assignee  →  planning / backlog (not executable)
todo + assignee     →  executable work (agent should run)
```

That distinction must be explicit in product behavior and in the CEO operating model.

### Why PHA-1008 did not auto-start (reference incident)

PHA-1008 was created via direct API (`local-board` / Cursor), **not** by the Conference Room CEO. Even if the CEO had "created" it in chat:

1. The facilitator stream is text-only — it cannot call `POST /issues` or set `assigneeAgentId`.
2. Under this governance model, **AI must not assign** — only the workflow engine dispatches after human Accept.
3. PHA-1008 was intentionally an unassigned epic tracker; child issues (PHA-1010+) carry assignees.

The bug is not "Paperclip didn't start the task." The gap is: **no workflow path yet** from CEO recommendation → human Accept → assigned + woken issue.

### Planning artifacts

Planning issues, epics, proposals, and roadmap placeholders may be created without an assignee:

```text
status: todo
assigneeAgentId: null
```

These are not executable. They must not wake agents.

Example: `PHA-1008 — CEO Operating Model epic`

### Executable work

Any issue intended to be worked by an agent **must** have an assignee:

```text
status: todo | in_progress
assigneeAgentId: <agent id>
```

When executable work is created, the workflow engine must:

1. Assign the agent
2. Call `queueIssueAssignmentWakeup` (existing: `issue-assignment-wakeup.ts`)
3. Optionally invoke heartbeat immediately
4. Stream progress back to the linked room / issue

Existing server hook on issue create already wakes assignees — but only when `assigneeAgentId` is set. Unassigned creates are intentionally no-ops.

### Recommendation acceptance (Phase C)

When a human **Accepts** a recommendation card:

```text
Recommendation
  → Accept
  → Workflow Engine
  → Create issue
  → Assign agent
  → Queue wakeup
  → Heartbeat invoke
  → Stream progress
```

A recommendation must **never** create an unassigned operational issue. The CEO recommends; the human Accepts; the **workflow engine** assigns — not the CEO agent.

### Safety rule

Do not auto-wake every new issue. Epics, plans, and drafts remain idle unless explicitly dispatched.

### UI guardrail

If a high-priority or operational issue is created without an assignee, show:

> This issue has no assignee. No agent will run until it is assigned.

### API guardrail

For operational issue creation, support an explicit dispatch mode:

```json
{
  "dispatch": true,
  "assigneeAgentId": "..."
}
```

If `dispatch: true` is set without an assignee, reject with a clear error.

---

## Implementation phases

**Do not start until hosted migration validation clears** (see `doc/plans/2026-07-05-hosted-migration-validation-task.md`).

### Phase A — Spec + authz (foundation)

1. This document approved
2. Deny AI `tasks:assign` / peer wake / governance mutations in `authorization.ts`
3. Tests for Finance-agent-key cannot assign; human Operator can

### Phase B — Company State injection (highest ROI)

1. `companyStateService.snapshot()`
2. Facilitator stream injects snapshot each turn
3. Acceptance: CEO answers status questions without human curl

### Phase C — Recommendation cards + workflow engine

1. Recommendation schema + persistence (room-linked)
2. Parse facilitator output → recommendation objects
3. UI: Accept / Modify / Dismiss
4. Accept → workflow engine: issue + assign + wake + progress stream

### Phase D — R2b multi-agent discussion + advisor streams

1. Advisor picker UI (`room_participants`, role `advisor`)
2. On-demand advisor SSE streams — **never** on every human message; **never** agent→agent wake chains
3. Shared governance prompt + per-agent instruction excerpt (see below)
4. Concurrency limits (per-room + global) — see below

---

## Advisor stream instructions (Phase D)

R2b advisor streams reuse existing **agent identity** without granting **execution authority**. This is the bridge between the governance model and multi-advisor UX.

### Same agent — two modes (and optionally two models)

**Modes** (behavioral contract — primary axis):

```text
Room Advisor Mode
  → fast SSE response
  → no tools
  → no assignment authority
  → discussion / recommendation only

Worker Mode
  → assigned issue
  → Phantom execution
  → tools and credentials
  → receipts and completion status
```

**Models** (optional second axis — cost/latency tuning):

The same Finance agent may use **different models per mode**, configured on the agent or company Model Provider settings:

```text
Room Advisor Mode  → faster/cheaper model (e.g. haiku, gpt-4o-mini)
Worker Mode        → capable model (e.g. sonnet, gpt-4o)
Deep analysis      → same as Worker Mode (Phantom path)
```

Modes define **what the agent may do**. Models define **how much thinking per token**. Instructions differ by mode; model selection is independent but should default per mode for cost control.

Do not conflate “two modes” with “two agents.” One Finance agent record; two execution surfaces.

### Prompt composition

Advisor stream system prompt = four layers:

```text
1. Shared governance layer        (identical for all advisors)
2. Agent-specific instruction excerpt (Finance vs Sales mentality)
3. Live company state snapshot    (same service as CEO)
4. Room transcript / thread context
```

#### Shared governance layer

Every advisor stream receives:

```text
You are an advisor in the Conference Room. You possess expertise, not authority.

You may:
- discuss, analyze, agree or disagree, critique assumptions, recommend actions

You may not:
- assign work, wake agents, command other AI, approve, vote, mutate company state
- ask the human to run queries when live company state already has the answer

If work is needed, emit a recommendation. Human Accept or a human-created automation
policy is required before the workflow engine dispatches work.
```

#### Agent-specific mentality

Token-budgeted excerpt from the invited agent’s existing bundle:

```text
agent title + role/capabilities
AGENTS.md / HEARTBEAT.md excerpt (truncated)
optional conferenceRoomAdvisorPrompt override (future agent field)
```

Examples: Finance → cost/runway/ROI; Sales → demand/revenue; CTO → feasibility/sequencing; Legal → compliance/exposure.

Pull via existing `agent-instructions` service — do not fork a second personality source.

#### Company state + thread context

- Same `companyStateService.snapshot()` as CEO facilitator.
- Transcript with speaker labels; final turn marks the responding advisor.

### Trigger rules (opt-in only)

**Allowed:** `@Finance`, “ask Finance and Sales”, Invite AI → Finance, Accept card “Get Finance perspective”.

**Forbidden:** every human message wakes all advisors; agent messages wake other agents; advisor reply auto-wakes another advisor.

### Fast stream vs deep work

| Request | Path |
|---------|------|
| `@Finance` quick take | Advisor SSE stream — no tools, no execution |
| “Run Finance deep analysis” | Recommendation or explicit action → workflow engine → issue + assign Finance → Phantom → post back to room |

Advisor streams **recommend**. Worker mode **executes** only on assigned issues.

### Concurrency and scale limits

Today CEO facilitator uses a **global** cap (`MAX_CONCURRENT_FACILITATOR_STREAMS = 3` on the server process). That does not scale to many companies/rooms. Phase D must add **layered limits**:

#### Per room (product defaults)

```text
CEO stream:           1 active at a time (always-on lane; serial per room)
Advisor streams:      max 2 concurrent per room
Invited advisors:     max 4 seated in room (presence); streaming is still max 2
Human-triggered batch: “ask Finance and Sales” → queue sequentially or cap at 2 parallel
```

Rationale: a third advisor request while 2 streams are live → queue with “Finance responding…” or ask human to wait. Prevents a single room from opening 5 model calls.

#### Per company (optional throttle)

```text
max concurrent room streams (CEO + advisors): 4
```

Prevents one company from saturating provider quota across many rooms.

#### Global server (ops)

```text
max concurrent facilitator + advisor streams (all companies): configurable (e.g. 50–100)
429 + retry when saturated
```

At 1,000 active rooms, most are idle; limit protects **simultaneous** streams, not room count. Monitor: streams active, queue depth, 429 rate, Model Provider latency.

#### UI guardrails

- Show **Active streams: CEO, Finance** (max 2 advisors + CEO)
- Disable “Ask all advisors” unless within cap; offer sequential queue
- Invite AI list shows seated vs streaming state

### Phase D acceptance

- [ ] Inviting Finance produces a fast response with Finance’s mentality (instruction excerpt)
- [ ] Finance can agree/disagree with CEO; cannot assign Repository Engineer
- [ ] Advisor messages do not trigger other advisor streams automatically
- [ ] Deep work requires recommendation Accept or explicit “Run deep analysis” — Phantom worker path
- [ ] Third concurrent advisor request in same room is queued or rejected with clear message
- [ ] Global cap returns 429 under load without crashing the server

### Phase E — Automation policies

1. `company.automationPolicies` schema
2. Settings UI (human-owned enable/disable)
3. Workflow engine evaluates before/instead of manual Accept for matching rules

---

## Daily driver milestone (product priority)

**Goal:** Ben stops bouncing between ChatGPT (strategy/debate) and Cursor (issue creation/dispatch). Paperclip Conference Room becomes the daily operating surface.

Requires three pieces shipped as one milestone (not isolated features):

| # | Piece | Replaces | PHA track |
|---|-------|----------|-----------|
| 1 | **Company State** (verify live) | CEO asking for curl | Phase B — PHA-1011 |
| 2 | **Minimal recommendation cards** | Cursor issue + assign + wake | Phase C — PHA-1012 |
| 3 | **Thin advisor streams** (invite + @mention, max 2) | ChatGPT multi-perspective chat | Phase D slice — PHA-1013 |

### Daily driver acceptance

- [ ] Ask CEO "GitHub status?" → answer from live snapshot (no curl)
- [ ] CEO emits recommendation → **Accept** → issue created, assignee woken, no manual API
- [ ] Invite Finance (or CTO) → `@Finance` → fast opinion in room; no execution side effects
- [ ] Ben can run a full "debate → Accept → agent executes" loop without ChatGPT or Cursor tabs

### Sequencing

```text
Week 1: Verify State + ship minimal Accept cards (start here)
Week 2: Thin advisor streams (2 advisors, governance prompt, concurrency cap)
Parallel: Hosted migration C–D via agents (do not block daily driver on every checkbox)
```

Hosted migration and Google Drive continue in parallel; daily driver is the **personal unblock** for dogfooding.

---

## Acceptance (platform)

- [ ] CEO knows live company state without human-provided curl output
- [ ] "Verify GitHub" → recommendation card → Ben Accepts → issue created and engineer wakes without Ben typing curl
- [ ] Finance AI in room can agree/disagree; cannot assign via API or chat side effect
- [ ] No AI→AI command chain triggers execution
- [ ] Automation policy (human-enabled) can auto-dispatch low-risk verification
- [ ] Formal proposal flow (R1) unchanged and still human-gated

---

## Non-goals

- AI voting or consensus decision-making
- AI managers with organizational `tasks:assign` grants
- Conference Room as agent RPC / execution bus
- Silent auto-delegate without human-defined policy
- Replacing issue/heartbeat execution model

---

## References

- R1 governance: `doc/plans/2026-07-03-conference-room-multiplayer.md`
- R2a facilitators: `doc/plans/2026-07-04-conference-room-r2-facilitators.md`
- Hosted migration (prerequisite): `doc/plans/2026-07-05-hosted-migration-validation-task.md`
- Facilitator stream: `server/src/services/conference-room-facilitator-stream.ts`
- Authorization: `server/src/services/authorization.ts`
- Consultant grants: `server/src/services/company-member-roles.ts`
