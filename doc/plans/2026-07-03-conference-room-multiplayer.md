# Conference Room — Organizational Operating System

Status: **Approved for Release 1 implementation** (CTO handoff)  
Date: 2026-07-03  
Scope: Paperclip **core only** for R1 (no Phantom plugin work in R1)  
Plan path: `doc/plans/2026-07-03-conference-room-multiplayer.md`

---

## 0. CTO handoff — execute Release 1 only

### Assignment

Implement **Release 1** of Conference Room multiplayer governance. Do **not** implement R2 (invite agents) or R3 (Phantom receipts, templates) in this issue.

### Non-negotiable constraints

1. **Do not rewrite** CEO, org chart, issues, heartbeats, assignees, budgets, or activity log.
2. **Assign to CEO** = create a **normal Paperclip issue** (title, description, `assigneeAgentId` = CEO, link to decision id / excerpt). Then existing pipeline runs.
3. Conference Room **does not execute work** and **does not call Phantom**.
4. Authz via existing **`company_memberships`** + grants — never `user.company_id`.
5. Product verb is **invite** (not summon). R1 invites **humans** only.
6. Keep solo concierge (`POST /api/board/chat/stream`) working when multiplayer flag is **off**.

### Frozen defaults (open questions resolved for R1)

| Question | R1 decision |
|----------|-------------|
| Approval type | **Single approver only** (Owner/Admin). No vote UI in R1. |
| Assign without Decision? | **No** — Decision-first, then Assign to CEO. |
| Default approval workflow | **Per company** default: single approver = Owner (or first admin). Overridable later. |
| Solo concierge | **Keep** behind `enableConferenceRoomChat` when multiplayer flag is off. |
| Advisor role | **Do not add new membership role in R1.** Use `operator` or `viewer` + existing grants. Document advisor as a grant preset in R2 if needed. |
| Invite non-member | **R1:** room invite only for **existing company members**. New people use existing company invite APIs first. |
| Guests | **Out of R1.** |

### R1 acceptance criteria

- [ ] Flag `enableConferenceRoomMultiplayer` (or equivalent) gates new behavior; requires `authenticated` (or document if R1 also works in `local_trusted` for two browser sessions on one instance — prefer authenticated).
- [ ] Default **room** per company; tables prefer `rooms` / `room_members` / `room_messages` (product label: Conference Room).
- [ ] Two company members can post messages and see each other live (WS or SSE fan-out).
- [ ] Invite / remove **room** members (must already be company members).
- [ ] Create **Proposal** (`company_id` required, `room_id` optional/nullable).
- [ ] Single-approver **Approval** → immutable **Decision** + basic **timeline** events.
- [ ] Owner/Admin **Assign to CEO** creates normal issue with decision link + context; Advisor/operator without grant cannot assign.
- [ ] Activity log on mutations; company isolation enforced.
- [ ] Contracts synced: `packages/db`, `packages/shared`, `server`, `ui`, OpenAPI.
- [ ] Tests for membership authz, immutable decision, assign creates issue.
- [ ] Docs: flag + how to enable; note R2/R3 out of scope.

### Explicitly out of scope for this CTO issue

- Invite agents / seats / `@mention` agents  
- Department rooms product UI (schema may allow many rooms)  
- Proposal templates, Phantom receipts, guest links, voting UI  
- Changing agent adapters or Phantom plugin  

### Suggested implementation order

1. Schema + migrations (`rooms`, `room_members`, `room_messages`, `proposals`, `proposal_approvals`, `decisions`, `decision_timeline_events`, `decision_assignments`)  
2. Services + routes + authz (membership checks)  
3. Live fan-out  
4. UI: evolve `BoardChat.tsx` behind multiplayer flag  
5. Proposal / approval / decision / assign flows  
6. Tests + flag docs  

### Plan body below

Full architecture, R2/R3 roadmap, and rationale follow. **Implement only §13 Release 1 and §19 vertical slice** unless board expands scope.

---

## 1. Why this matters

This is the first Paperclip feature that can **define the product**.

Not because it is technically impressive, but because it gives Paperclip a **reason to exist**.

Up until now, Paperclip has been an AI company simulator. Conference Room makes it an **organizational operating system**.

### Philosophy

> **Organizations think together before they act.**  
> **Every important decision should be understandable months later—not buried in chat history.**

| Product | Owns |
|---------|------|
| **Paperclip** | Thinking — companies, memberships, rooms, proposals, approval, decisions, tasks, org |
| **Phantom** | Acting — placement, runtime, budget, security, residency, receipts |

**Litmus test for every new feature:**

> Does this help the organization **think** better, or **execute** better?

- Think → Paperclip  
- Execute → Phantom  

**Product boundary (freeze this):**

> **Paperclip decides what work should exist. Phantom decides how that work executes.**

> **Conference Room does not execute work. It produces decisions that enter Paperclip’s existing execution pipeline.**

That protects the architecture: we **add** a governance layer **before** execution. We do **not** replace the CEO, departments, task planner, agents, or how work runs today.

### Mental model

```text
You invite humans and agents into the room.
```

AI is not “the application.” AI is another **participant** in the organization — present only when **invited**.

### Unchanged: company execution pipeline

Conference Room is **another source of work**, not a new company model.

**Today (unchanged back half):**

```text
Create task / initiative
  → CEO (or assignee)
  → departments / agents
  → heartbeats, issues, comments, work products
  → (if Phantom-backed) Phantom run-task → receipts
```

**With Conference Room (front half only):**

```text
Conference Room
  → Proposal → Approval → Decision
  → Assign to CEO
  → CEO receives a normal Paperclip initiative/issue
       (description, linked decision, context, discussion excerpt)
  → existing task planning, departments, agents
  → Phantom (when that agent’s adapter uses it)
```

The CEO still:

- breaks initiatives into tasks  
- assigns work  
- coordinates agents  
- tracks progress  
- reports back  

From the CEO’s point of view, work from Conference Room looks like **any other initiative** — same as manual create, API, or a future Slack/email source. Conference Room **never talks to Phantom directly**; it hands work to the CEO (or chosen agent), and the existing pipeline continues.

Org chart, single-assignee tasks, approvals, budgets, activity log — **unchanged**.

### Core tenet: identity ≠ company

> **People have one identity, but can participate in many organizations.**

A **User** does **not** belong to a single company. A **User** has **many company memberships**, each with its own role and permissions — like GitHub users and organizations.

```text
Ben
├── Owner   @ Phantom Agent
├── Owner   @ Paperclip Labs
├── Advisor @ Acme AI
└── Investor @ Startup X

Ryan
├── Owner @ Ryan Consulting
├── CTO   @ Phantom Agent
└── Advisor @ Another Startup
```

Hierarchy (GitHub-shaped):

```text
User (identity)
  ↓
Companies (via CompanyMembership)
  ↓
Departments / rooms (company-scoped)
  ↓
Conference Rooms
```

**CompanyMembership is first-class** (not `user.company_id`):

```text
CompanyMembership
  principalType     -- "user" | "agent"
  principalId
  companyId
  role              -- owner | admin | operator | viewer | advisor | …
  permissions       -- grants derived from role + overrides
  status            -- pending | active | suspended | archived
  joinedAt
```

Permissions, Conference Room access, CEO assignment, and agent invites are all scoped through **membership**, never through the user alone.

**AI works the same way:** agents are employees of **one company**. Finance AI at Phantom Agent does not exist at Startup X unless that company has its own agent (or an explicit future cross-company pattern — out of scope).

```text
Company
  └── Employees
        ├── Humans (memberships)
        └── Agents (memberships / agent records)
```

**Advisors:** invite someone with a limited membership (e.g. Conference Room, proposals, comments, approvals — not settings, billing, or CEO assignment). One identity, many advisory boards — consulting firms (e.g. Sembroni Group) advise many customer companies without multiple accounts.

**Company switcher:** current company dropdown (already in Paperclip UI) is how you operate inside a different org.

**Already in Paperclip today:** `company_memberships` (`principalType` + `principalId` + `companyId` + `membershipRole` + `status`), `PrincipalPermissionGrant`, company invites, and `selectedCompanyId` switching. Conference Room **builds on this**; it does not invent a second membership system.

Gaps to close for this plan (product, not greenfield schema):

- Richer roles (e.g. **advisor**) and grant presets for advisory boards
- Clear UX: invite to **company** vs invite to **room** (room requires company membership)
- Ensure all Conference Room authz checks **membership + grants**, never “user owns company”

### Company Execution Policy (not Conference Room)

Conference Room does **not** decide where or how work runs. Each **company** owns an **Execution Policy** (conceptually; may already partially live in Phantom ApplicationClient / agent adapter config):

```text
Company Execution Policy (examples)
  Preferred runtime / placement
  Budget / cost limits
  Approved models
  Network policies
  Data residency
  Secrets / credentials scope
  Identity provider
```

When Owner clicks **Assign to CEO**:

```text
Paperclip records Decision + creates issue (existing model)
  → agent runs via existing adapter path
  → if Phantom-backed: Phantom applies Company Execution Policy
       (placement, runtime, budget, security, residency, receipts)
```

Paperclip never invents EC2, Kubernetes, Firecracker, or model routing inside Conference Room. Its job ends at:

> **“The company has decided to do this.”**

## 2. Summary

Keep the product name **Conference Room**. Evolve it from a solo local concierge into a company-scoped **decision space**:

1. **Multiplayer** — invite people into the room (via **company membership**).
2. **Proposals** — structured proposals, not freeform-only chat.
3. **Approval workflows** — founder-only, multi-approver, vote, or chain — not votes-only.
4. **Decisions** — permanent, immutable artifacts with a timeline.
5. **Assignment** — Owner/Admin assigns to CEO (or other agents); AI never silently creates work.
6. **Invite agents** (Release 2) — same **invite** verb as humans; agents from **this company’s** roster only; never auto-join.
7. **Phantom** optionally extends execution (receipts) — does **not** own the room.
8. **Identity vs membership** — one user, many companies; all room access is membership-scoped.

Product line:

> Conference Room is where the organization thinks. Phantom is how it acts.

## 3. Current baseline

| Piece | Today |
|-------|--------|
| UI | `ui/src/pages/BoardChat.tsx` — `/board-chat`, label “Conference Room” |
| Flag | `enableConferenceRoomChat` (experimental; settings toggle currently hidden) |
| Chat API | `POST /api/board/chat/stream` |
| Backend | Spawns local `claude` + `skills/paperclip-board/SKILL.md` |
| Deploy | **`local_trusted` only** |
| Persistence | Comments on standing **Board Operations** issue |
| Realtime | SSE to **sender only** |
| Humans | Single operator |
| Agents in room | None (activity feed only) |

## 4. Core flow (canonical)

```text
Discussion
    ↓
Proposal
    ↓
Approval workflow
    ↓
Decision          ← permanent, immutable
    ↓
Assignment        ← Owner/Admin → CEO (or agent)
    ↓
Execution         ← tasks / heartbeats / Phantom
```

| Artifact | Mutable? | Role |
|----------|----------|------|
| **Discussion** | Yes | Chat transcript in a room |
| **Proposal** | Yes until decided | What we might do; can be rejected |
| **Decision** | **No** (immutable) | What we committed to; institutional memory |
| **Assignment** | Links out | Issue(s) for CEO / team |

## 5. Naming

| Layer | Name |
|-------|------|
| Nav / UI | **Conference Room** |
| Route | `/board-chat` (keep for MVP; department rooms may add routes later) |
| Structured ask | **Proposal** (never “Motion”) |
| Commitment | **Decision** |
| Path to yes | **Approval workflow** (vote is one implementation) |
| Code / tables | `conference_rooms`, `conference_room_*`, `proposals`, `decisions` |

## 6. Concepts

### 6.1 Participants & invite (unified)

One verb for everyone in the room: **invite**.

```text
Invite people…   → humans (Release 1)
Invite agent…    → this company’s agents (Release 2)
```

```text
Conference Room
├── Humans (company members invited into the room)
└── AI agents (company agents invited into the room — opt-in only; Release 2)
```

Do **not** use “summon” in product copy or APIs. Agents are participants you invite, not a special spell.

#### Invite layers (membership-first)

```text
1. Company membership   — User joins company with a role (Owner, Advisor, …)
2. Room membership      — Company member is invited into a Conference Room
3. Agent seat (R2)      — Company agent is invited into a Conference Room
```

You cannot be in a room without belonging to that company (except future guest tokens). Inviting an external advisor typically:

1. Creates/activates **CompanyMembership** (role `advisor` + grants), then  
2. Adds **conference_room_members** for the rooms they may enter.

Inviting an agent never creates a cross-company agent — only agents on **this company’s** roster appear in the picker.

### 6.2 Human roles (company membership → room powers)

Roles live on **CompanyMembership**, not on the user. Room actions are allowed only if membership grants them.

| Membership role | Typical room powers |
|-----------------|---------------------|
| Owner / Admin | Invite/remove, configure approval, **assign to CEO**, finalize decision, company settings |
| Operator | Discuss, proposals, approvals (per workflow), invite agents (configurable) |
| Advisor | Discuss, proposals, comments, approvals (per workflow) — **not** settings, billing, CEO assignment |
| Viewer | Read-only room (if invited) |
| Guest (later) | Room-scoped token; optional approval participation |

Example advisor grants:

```text
✓ Conference Room
✓ Proposals
✓ Comments
✓ Approvals
✗ Company settings
✗ Billing
✗ CEO assignment
```

One person can be Owner at Phantom Agent and Advisor at Startup X — switch company in the UI, different powers.

### 6.3 Proposals

A **Proposal** is a structured ask, not a vote by default.

```text
Proposal
  title, body (markdown)
  company_id             -- required; company-scoped artifact
  room_id?               -- optional origin (Conference Room is the primary UX, not the only future source)
  source?                -- conference_room | manual | api | slack | … (future)
  template_key?          -- hiring | product | incident | custom (Release 3)
  status                 -- draft | open | in_approval | approved | rejected | withdrawn
  dependencies[]         -- required review roles/domains (e.g. finance, legal, security)
  approval_workflow_id   -- which workflow applies
  created_by_user_id
```

Familiar path:

```text
Proposal → Discussion → Approval → Decision → Assignment
```

**Long-term (do not build in R1):** proposals may originate from email, Slack, GitHub, customer portal, incidents, etc. Conference Room is the **best place to discuss** a proposal, not the only place one can exist. Schema: `company_id` required, `room_id` **nullable** so we never forever-couple Proposal to Conference Room.

### 6.4 Approval workflows (not votes-only)

Many companies do not vote. Model **approval as a pluggable workflow**:

| Workflow | Example |
|----------|---------|
| **Single approver** | Founder only |
| **Multi-approver (all)** | Founder + CTO |
| **Vote** | Quorum / majority among members |
| **Chain** | Manager → Director → VP |

Voting is **one workflow implementation**, not the product model.

Agent “signals” (⚠ risk, ✅ ready) are **advisory** when agents are invited — they never silently approve or create work.

### 6.5 Decisions (permanent artifact)

```text
Decision
  id, company_id, room_id, proposal_id
  summary, outcome
  approved_by[]          -- principals who completed approval
  created_issue_ids[]
  timeline[]             -- append-only events (see §6.7)
  metadata jsonb?        -- phantom receipt ids later
  created_at
```

- Proposal can be **rejected** or **withdrawn**.
- Decision is **immutable** once created.
- Assignment links the decision to execution (issues).

### 6.6 Proposal dependencies (human control)

Proposals may declare **required reviews**:

```text
Proposal
  Dependencies / Requires:
    Finance
    Legal
    Security
```

**Do not auto-invite agents.**

Paperclip surfaces:

> This proposal requires Security review.

Owner (or authorized member) decides whether to **invite** the Security reviewer — human or agent. Automation recommends; humans control presence.

### 6.7 Decision timeline

Append-only history for institutional memory:

```text
Proposal created
  → Finance reviewed
  → Security reviewed
  → Founder approved
  → Decision recorded
  → Assigned to CEO
  → Execution started
  → Completed
  → Outcome reviewed
```

Months later, the company can **replay why** a decision was made.

### 6.8 Invite agents (Release 2)

Agents **never auto-join**. Invite an agent from **this company’s** employee roster only (same company scope as human members):

```text
Room → Invite Finance → Ask Finance → Finance leaves (dismiss seat)
```

Not:

```text
Finance, Legal, CEO, Research, Marketing, CTO all talking constantly
```

Finance AI at Company A is **not** available in Company B’s rooms.

Seat fields:

```text
Seat
  agentId          → company agent (identity, adapter, model, skills)
  mode             → silent | on_request | scheduled | gatekeeper | executor
  invitedByUserId
  invitedAt
  active
```

Default mode: **`on_request`** (speaks only when asked / `@mentioned`).

Identity and models live on the **agent record**, not a special `ConferenceRoomAgent` type.

### 6.9 Human authority

```text
Owner → Decision → Assign to CEO → Execution
```

AI should **never silently create work**. Assignment is Owner/Admin (or explicit approval workflow outcome that grants assignment).

### 6.10 Department rooms (Release 2)

Multiple rooms per company — institutional memory by domain:

```text
Executive Conference Room
Engineering Conference Room
Marketing Conference Room
Sales Conference Room
R&D Conference Room
```

Release 1 may ship **one default room** per company; schema should allow many rooms from day one (`conference_rooms` is already multi-row).

### 6.11 Decision templates (Release 3)

Templates make Conference Room an OS, not a generic chat:

**Hiring**

```text
Need | Budget | Manager | Start date | Compensation | Risks
```

**Product**

```text
Problem | Solution | Timeline | Owner | Dependencies | Success metrics
```

**Incident**

```text
Severity | Impact | Mitigation | Owner | Postmortem
```

## 7. Architecture

```text
Paperclip core (thinking)
├── Conference Room UI
├── Rooms, members, messages
├── Proposals, approval workflows, decisions, timeline
├── Invite humans
├── Invite agents (R2)
├── Assign to CEO → issues
└── Extension hooks for plugins

Optional: @phantomagent/plugin-paperclip (acting)
├── Facade install / credentials (existing)
├── Governed run-task when seated agent is Phantom-backed
└── Receipts on assignment / agent invoke (R3)
```

**Deploy target for multiplayer:** `authenticated` (private). Solo concierge may remain on `local_trusted` until migrated.

## 8. Feature flags

| Flag | Purpose |
|------|---------|
| `enableConferenceRoomChat` | Existing: show Conference Room surface |
| `enableConferenceRoomMultiplayer` | Shared room, invites, proposals, approval, assignment |

Prefer an explicit multiplayer flag so solo concierge can remain during rollout.

## 9. Data model (draft)

```text
-- Prefer generic room_* names so future room kinds (interview, war room,
-- customer, vendor) share primitives. Product label remains "Conference Room".

rooms
  id, company_id, title, kind?        -- conference | executive | engineering | … (R2)
  standing_issue_id?
  status                              -- active | archived
  created_by_user_id
  created_at, updated_at

room_members
  room_id, user_id
  role                                -- host | member | guest
  joined_at, left_at?

room_messages
  id, room_id
  author_type                         -- user | agent | system
  author_user_id?, author_agent_id?
  body                                -- markdown
  metadata jsonb?
  created_at

room_seats                            -- R2 (invited agents)
  room_id, agent_id
  mode, mode_config jsonb?
  invited_by_user_id, invited_at
  active

approval_workflows                    -- company- or room-scoped
  id, company_id, room_id?
  name, type                          -- single | multi_all | vote | chain
  config jsonb                        -- approver user ids, quorum, chain steps

proposals
  id, company_id                      -- required
  room_id?                            -- nullable origin (Conference Room UX)
  source?                             -- conference_room | manual | api | …
  title, body
  template_key?
  status
  approval_workflow_id?
  dependencies jsonb?                 -- [{ role: "security", label: "Security" }]
  created_by_user_id
  created_at, updated_at

proposal_approvals                    -- workflow progress (not only votes)
  id, proposal_id
  principal_type, principal_id
  step_key?                           -- for chain workflows
  value                               -- approved | rejected | abstain | risk
  note?
  created_at

decisions
  id, company_id, proposal_id
  room_id?                            -- optional origin context
  summary, outcome
  created_at                          -- immutable thereafter

decision_timeline_events
  id, decision_id? , proposal_id
  event_type                          -- proposal_created | review_completed | approved |
                                      -- decision_recorded | assigned | execution_started |
                                      -- completed | outcome_reviewed
  actor_type, actor_id?
  payload jsonb?
  created_at

decision_assignments
  decision_id, issue_id
  assignee_agent_id?
  assigned_by_user_id
  created_at
```

**Canonical message store:** `room_messages`. Optional mirror to Board Operations issue comments for audit.

## 10. API (company-scoped)

All routes: `assertCompanyAccess`, activity log on mutations.

### Room & humans

All routes require an **active CompanyMembership** for `companyId` (or room’s company). Room member APIs accept only users who are already company members (or create membership first via existing company invite APIs).

| Method | Path | Purpose |
|--------|------|---------|
| GET/POST | `/api/companies/:companyId/conference-rooms` | List / create rooms |
| GET | `/api/conference-rooms/:roomId` | Room, members, seats |
| POST/DELETE | `/api/conference-rooms/:roomId/members` | Invite / remove human **room** member (must be company member) |
| GET/POST | `/api/conference-rooms/:roomId/messages` | History / post |
| WS/SSE | `/api/conference-rooms/:roomId/live` | Fan-out |

Company-level invite (existing Paperclip access APIs) remains the path for **new** people joining the company as Owner / Advisor / etc.

### Proposals, approval, decisions, assignment (Release 1)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/conference-rooms/:roomId/proposals` | Create proposal |
| PATCH | `/api/proposals/:id` | Update draft / open |
| POST | `/api/proposals/:id/approvals` | Submit approval step (or vote) |
| POST | `/api/proposals/:id/reject` | Reject proposal |
| POST | `/api/proposals/:id/decide` | Record **immutable Decision** (authorized) |
| GET | `/api/decisions/:id` | Decision + timeline |
| POST | `/api/decisions/:id/assign` | **Assign to CEO** (Owner/Admin) |

Assignment creates a **normal Paperclip issue/initiative** (same objects the CEO already consumes): title, description, linked `decision_id`, discussion excerpt / supporting context. Optional heartbeat. Timeline events appended throughout.

From that point, **existing** issue services, assignee rules, heartbeats, and adapters run unchanged. No Conference Room–specific execution path.

### Agents (Release 2)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/conference-rooms/:roomId/seats` | **Invite** agent |
| PATCH/DELETE | `/api/conference-rooms/:roomId/seats/:agentId` | Mode / dismiss |
| POST | `/api/conference-rooms/:roomId/seats/:agentId/invoke` | Ask agent |

On proposals with unmet dependencies, API/UI returns **required reviews** — never auto-creates seats.

### Realtime events

```typescript
type RoomEvent =
  | { type: "message.created"; message: ConferenceRoomMessage }
  | { type: "member.joined" | "member.left"; … }
  | { type: "proposal.updated"; proposal: Proposal }
  | { type: "decision.recorded"; decision: Decision }
  | { type: "timeline.appended"; event: TimelineEvent }
  | { type: "seat.added" | "seat.removed"; … }       // R2
  | { type: "agent.chunk" | "agent.done"; … }        // R2
  | { type: "presence.updated"; … };
```

## 11. UX

### Room header

- Participant avatars (humans; R2: agents too)
- **Invite…** — people (R1) and agents (R2); same entry point, different picker tabs if useful
- **New proposal**
- **Assign to CEO** (Owner/Admin; enabled when a Decision exists or from selection — product choice)
- R2: active agent seats as chips (dismissible)

### Proposal panel

- Template fields (R3) or freeform markdown (R1)
- Dependencies list with status: *Required: Security — not yet reviewed*
- CTA: “Invite Security” — pick human or agent (human chooses)
- Approval UI driven by workflow type (single button, multi-check, vote, chain steps)
- Timeline sidebar on proposal/decision detail

### Transcript

- Human / agent / system bubbles
- Copy as markdown
- Activity feed remains on the right

## 12. Permissions

Derived from **CompanyMembership** (+ grants), then room membership. Never from user alone.

| Action | Owner/Admin | Operator | Advisor | Guest |
|--------|-------------|----------|---------|-------|
| View room (if room member) | ✓ | ✓ | ✓ | ✓ |
| Post message | ✓ | ✓ | ✓ | ✓ |
| Invite human to room | ✓ | configurable | — | — |
| Invite human to company | ✓ | if `users:invite` | — | — |
| Create proposal | ✓ | ✓ | ✓ | — |
| Participate in approval | per workflow | per workflow | per workflow | optional |
| Record decision | ✓ | if workflow grants | — | — |
| Assign to CEO | ✓ | — | — | — |
| Company settings / billing | ✓ | — | — | — |
| Invite agent (R2) | ✓ | configurable | — | — |

Enforce at API; never UI-only.

## 13. Three releases (roadmap)

MVP was trying to do too much. Collapse to three releases.

### Release 1 — Think together, commit, assign

**Humans only. No agent seats.** Builds on existing multi-company membership.

- Conference Room (multiplayer flag)
- Shared live transcript
- Invite people into the room (**company members** only; use existing company invite for new advisors)
- Authz via **CompanyMembership** + grants (Owner assigns CEO; Advisor cannot)
- **Proposals**
- **Approval workflows** (R1: **single approver only** — Owner/Admin; vote UI is R2+)
- **Decision** (immutable) + basic **timeline** events
- **Assign to CEO** (Owner/Admin membership only)
- One default room per company (schema allows many)
- Company switcher remains how you change org context

**Exit:** Two humans (each with membership in the company) discuss → proposal → founder approves → decision recorded → CEO task created. Same user can be Advisor in another company and see different powers after switching.

**Out of R1:** invite agents, department rooms, templates, Phantom receipts.

### Release 2 — Agents as participants + institutional memory

- **Invite / dismiss** existing company agents (default mode `on_request`)
- Ask agent / `@mention` invoke
- AI **recommendations** (advisory only; dependency prompts)
- **Department rooms** (Engineering, Marketing, …)
- **Decision history** (browse/search decisions + full timeline replay)

**Exit:** Owner invites Finance for a proposal dependency, asks for review, dismisses seat; decision timeline shows Finance reviewed.

### Release 3 — Proof, templates, intelligence

- **Phantom receipts** on agent invoke and assignment
- **Proposal / decision templates** (hiring, product, incident)
- Cross-room knowledge / institutional intelligence
- Learning from outcomes (outcome reviewed on timeline)
- Guest links, advanced approval chains, gatekeeper modes

## 14. Migration from solo concierge

1. Multiplayer flag off → keep `board/chat/stream` + local `claude` for `local_trusted`.
2. Multiplayer flag on → room APIs; board concierge is **not** auto-present (R2: optional invited agent).
3. Link or import Board Operations comments into default room.
4. Deprecate stream endpoint only after room path covers solo use.

## 15. Contract sync checklist

Per release:

- [ ] `packages/db` schema + migrations
- [ ] `packages/shared` types, validators, API paths
- [ ] `server` routes, services, activity log, authz
- [ ] `ui` BoardChat, proposal/approval/decision UI, live client
- [ ] OpenAPI
- [ ] Instance experimental settings
- [ ] Tests: company isolation, permissions, immutable decisions, no silent agent work
- [ ] Docs: philosophy litmus test (think vs execute)

## 16. Risks

| Risk | Mitigation |
|------|------------|
| MVP too large | R1 = humans + proposals + approval + decision + assign only |
| Vote-centric product | Approval workflows; vote is one type |
| Agent noise / cost | No auto-join; invite only (R2) |
| Auto-invite on dependencies | Prompt only; human invites |
| Agents create work | Assignment is Owner/Admin only |
| `local_trusted` unsafe for multiplayer | Multiplayer requires `authenticated` |
| Plugin owns room | Non-goal; Phantom extends acting only |
| User tied to one company | Tenet: identity ≠ membership; use existing `company_memberships` |
| Cross-company agent leak | Agent picker scoped to current company only |
| Rewriting CEO/tasks/agents | Non-goal; Assign to CEO creates normal issues only |
| Execution logic in room | Company Execution Policy + Phantom; room stops at Decision |

## 17. Success metrics

- ≥2 human authors in a room / week
- Proposals → decisions / week
- Assignments → CEO tasks / week
- (R2) Agent invite events / week; zero agent posts without seat + invoke
- Decision timeline views (replay) / month
- p95 message fan-out &lt; 500ms on private network

## 18. Open questions

**R1 answers are frozen in §0 (CTO handoff).** Deferred:

1. Vote / multi-approver / chain workflows — R2+
2. Freeform assign without Decision — not in R1
3. Per-room vs per-proposal workflow overrides — later
4. Migrate solo concierge to invited agent — R2 decision
5. Guest identity — R3
6. First-class `advisor` membership role — R2 (R1 uses existing roles + grants)
7. Combined “invite to company + room” UX — later; R1 is room-only for existing members

## 19. Smallest vertical slice (Release 1)

1. `rooms` + `room_messages` + live fan-out (product: Conference Room)  
2. Invite second company member into the room  
3. Create **Proposal** → **single-approver Approval** → immutable **Decision** + timeline events  
4. Owner **Assign to CEO** → **normal Paperclip issue** (CEO/org/agents unchanged from there)

No agents, no Phantom, no templates. Does not rewrite the company execution model.

## 20. Reference files (current)

| File | Role |
|------|------|
| `ui/src/pages/BoardChat.tsx` | Conference Room UI |
| `server/src/routes/board-chat.ts` | Solo concierge SSE + `claude` spawn |
| `skills/paperclip-board/SKILL.md` | Legacy board skill |
| `ui/src/hooks/useConferenceRoomChatEnabled.ts` | Feature flag |
| `packages/shared/src/constants.ts` | Membership roles, permissions |
| `~/repos/phantom/integrations/packages/plugin-paperclip` | Optional acting extension |

---

## Appendix A — Release 1 happy path

```text
Founder (Owner @ Phantom Agent) invites partner
  → partner accepts company membership (Advisor or Operator)
  → Founder invites partner into Executive Conference Room
  → discuss in transcript
  → partner creates Proposal "Ship v2 in Q3"
  → dependencies: Security (prompt only)
  → Founder approves (single-approver workflow)
  → Decision recorded (immutable) + timeline
  → Founder Assign to CEO (Advisor cannot)
  → normal Paperclip issue created (linked decision + context)
  → CEO plans tasks / departments / agents as today
  → if CEO agent is Phantom-backed: Phantom Execution Policy + receipts
  → progress visible in activity feed / issues (unchanged surfaces)

Partner switches company dropdown → "My Consulting LLC"
  → different membership, different rooms, no Phantom Agent data
```

## Appendix B — Release 2 invite-agent path

```text
Proposal requires Security review (banner)
  → Owner invites Security agent (existing company agent)
  → Owner: "@Security review this proposal"
  → agent reply in room (advisory)
  → Owner dismisses seat
  → timeline: security_reviewed
  → approval completes → Decision → Assign to CEO
```

## Appendix C — Phantom extension (Release 3, non-blocking)

When seated agent uses a Phantom-backed adapter:

1. Core invoke/assign path unchanged.
2. Adapter `run-task` metadata: `{ conferenceRoomId, proposalId, decisionId, initiatingUserId }`.
3. Receipt IDs stored on timeline / decision metadata.
4. Plugin may surface receipt UI in a room slot.

Core must not require the plugin for proposals, decisions, invites, or human multiplayer.

## Appendix D — Review notes incorporated

| Feedback | Plan change |
|----------|-------------|
| Motion → Proposal | Renamed everywhere |
| Votes not always | Approval workflows; vote is one type |
| Missing Decision | First-class immutable Decision + timeline |
| Department rooms | Schema multi-room day one; product R2 |
| Dependencies | Prompt, never auto-invite |
| Decision templates | Release 3 |
| Decision timeline | Core concept; basic events in R1 |
| Slimmer MVP | Three releases; R1 humans-only (kept) |
| Summon → Invite | Unified **invite** for humans and agents |
| Multi-company identity | Core tenet; build on existing `company_memberships` |
| Product philosophy | Think vs execute; decisions understandable months later |
| Execution pipeline unchanged | Assign to CEO = normal issue; CEO/org/agents unchanged |
| Company Execution Policy | Company-level; Phantom applies; not in Conference Room |
| Proposals not forever room-bound | `company_id` required, `room_id` nullable |
| Testing & QA | See §21 for QA checklist driving [PHA-747](/PHA/issues/PHA-747) |

## 21. Release 1 QA (issue [PHA-747](/PHA/issues/PHA-747))

Release 1 is gated on QA proving the multiplayer + proposal → decision → assign path works for real companies. This section is the QA guardrail to confirm we meet the acceptance criteria before marking [PHA-747](/PHA/issues/PHA-747) done.

### Focus areas

1. **Flag gating** – `enableConferenceRoomMultiplayer` must unlock the Conference Room surface and realtime APIs; the `enableConferenceRoomChat` solo concierge continues to work when the multiplayer flag is off.
2. **Company rooms & members** – each company should have a default room; invites/removals only on company members using `conference_room_members` + existing membership APIs.
3. **Proposals, approvals, decisions** – humans can create proposals, run the single-approver workflow, record an immutable decision, and append timeline events.
4. **Assign to CEO** – Owner/Admin must be the only membership group that can create a CEO issue tied to the decision; the issue must contain decision/context links and activity log entries while respecting company isolation.
5. **Activity log & audit** – all mutations (invite, proposal updates, decision recording, assignment) are traced in the activity log with company scoping preserved.
6. **Contracts + docs** – `packages/db`, `packages/shared`, `server`, `ui`, OpenAPI, and flags/docs all updated; docs explain R2/R3 out-of-scope.
7. **Tests** – automated coverage for membership authz, immutable decisions, assign-to-CEO flow, and company-scoped proposals.

### QA checklist (manual + automated)

- [ ] Confirm the multiplayer flag gate is hidden unless `enableConferenceRoomMultiplayer` is true and that the solo concierge still renders when only `enableConferenceRoomChat` is enabled.
- [ ] Add a second company member, invite them into the default room, and verify live fan-out: both members see posted messages via `/api/conference-rooms/:roomId/live`.
- [ ] Create a proposal in the room, approve it through the single-approver workflow, record a decision, and inspect the timeline events (proposal created, approval recorded, decision created).
- [ ] Assign the decision to the CEO (Owner/Admin only); confirm the created issue links the decision, records the timeline snippet, and is scoped to the same company without leaking data to other companies.
- [ ] Hit the activity-log endpoints or UI to verify every mutation mentioned above emits an entry scoped to the company.
- [ ] Run the regression suite (`pnpm test` or targeted suites) that covers company isolation, immutable decisions, assignment, and invitation guards. Document the specific tests exercised in the QA issue comment.
- [ ] Update docs/flag references to call out the multiplayer flag, note R2/R3 exclusions, and reference this QA checklist for boarding.

### Next actions

- Owner: QA (issue [PHA-747](/PHA/issues/PHA-747)) – mark each checklist item in this section with evidence (videos, screenshots, test results).
- CTO: ensure dependencies (schema, services, UI, docs, flag) stay synced until the checklist is fully green; escalate blockers immediately via first-class blockers.
- CEO: once checklist is complete, verify assignment issues look identical to other Paperclip initiatives and accept [PHA-747](/PHA/issues/PHA-747) for release.
