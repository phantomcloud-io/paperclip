# Executive Office & Human Executive Assistants

Status: **Approved direction**  
Date: 2026-07-07  
Scope: Board-level Executive Office, human-attached EA agents, private principal rooms, personal context vs company knowledge, delegated task routing with external approval gates  
Depends on: [CEO operating model](./2026-07-05-ceo-operating-model.md), [Conference Room multiplayer](./2026-07-03-conference-room-multiplayer.md), [Conversation modes](./2026-07-07-conference-room-conversation-modes.md), [Knowledge Base hosted integrations](./2026-07-06-llm-wiki-hosted-integrations.md)  
Blocks: Private room creation UX, multi-principal human governance (Ryan EA scope)

---

## Core principle

> **Executive Assistants serve human principals. They may coordinate work through Paperclip, but external actions and authority remain human-approved.**

Corollary (unchanged platform invariant):

> **AI assists. Workflow dispatches. Humans decide.**

EAs are **not** line employees under the CEO. They sit in the **Executive Office** — board-level orchestration for human principals, parallel to the company operating org.

---

## Problem

Humans on the board need agent help that is **personal and operational**, not company-strategy-only:

- Personal brand posts (LinkedIn, X) that must still respect company messaging
- Calendar and email awareness (meetings, partner outreach)
- Meeting prep and draft routing to functional agents (Creative, LinkedIn, email)
- Context that must **not** live in the company war room or company wiki

Today:

- Every *employee* in Paperclip is an agent; humans are board operators, not org nodes
- Conference Room is company-scoped; one default room is the daily driver
- Knowledge Base is company-scoped; no first-class personal context store
- Task routing flows through CEO / proposals / Assign to CEO — too heavy for “draft my post and send it to LinkedIn Agent”

We need a governed lane for **human ↔ EA** work that can **read** company knowledge and **dispatch** internal tasks without treating the EA as reporting to the CEO Agent.

---

## Architecture — two org trees

```text
Board / Human Principals
│
├── Executive Office                    ← board-level, not inside CEO tree
│   ├── EA — Benjamin                   ← serves Benjamin
│   └── EA — Ryan                       ← serves Ryan (scope TBD)
│
└── Company Operating Org
    └── CEO Agent
        ├── CTO
        │   ├── System Architect
        │   └── Engineering
        ├── VP Platform Reliability
        │   ├── PRE
        │   └── QA
        ├── CMO
        │   ├── Communications (Narrative Riders, Twitter/X Agent)
        │   ├── Digital (SEO, LinkedIn Agents)
        │   └── Creative (UX, Brand System, Design System)
        └── CFO
```

**Reporting rule:** EA agents have `reportsTo: null` (or a synthetic Executive Office node in UI only). They **do not** report to CEO.

**Service rule:** Each EA is linked to exactly one **human principal** (`servesUserId` or equivalent).

---

## EA capabilities & hard rules

| Capability | Allowed | Notes |
|------------|---------|-------|
| Read company Knowledge Base | ✓ | Brand voice, messaging, campaigns, product facts |
| Read personal context | ✓ | Voice profile, prefs, calendar norms — principal-scoped |
| Draft posts, emails, briefs | ✓ | In private room or as issue drafts |
| Create internal tasks | ✓ | Assign to LinkedIn Agent, Creative, etc. within delegation policy |
| Modify company wiki | ✗ | Propose only; human Accept in rail / Maintainer path |
| Publish / send externally | ✗ | Requires typed human approval |
| Assign without audit trail | ✗ | All routing via issues + activity log |

```text
EA reads company knowledge
EA reads personal context
EA can draft and route work
EA cannot publish/send externally without approval
EA lives in a private room with the human
```

---

## Private rooms — primary EA surface

Private principal rooms keep personal work out of the company war room:

```text
Ben ↔ EA — Benjamin     (persistent private room)
Ryan ↔ EA — Ryan       (persistent private room)

Executive / default Conference Room   ← company collaboration
Engineering Room (future)             ← department-scoped
```

| Room type | Members | Purpose |
|-----------|---------|---------|
| **Default / Executive** | Company members + seated advisors | Daily company discussion, proposals, decisions |
| **Private principal** | One human + their EA (+ optional invite) | Personal brand, calendar prep, email drafts, social routing |
| **Department** (deferred) | Domain subset | Functional isolation (eng, finance) |
| **Temp private** (v1 sketch) | Creator + invitees | Ad-hoc sensitive thread; optional expiry |

**UX:** Room switcher in nav (not bottom bar). Mobile home for a principal may be their private EA room, not the executive room.

Schema direction (incremental):

- `rooms.kind`: `conference | private_principal | private_temp | department`
- `rooms.ownerUserId` — for private rooms, the human principal
- `rooms.visibility` or metadata flag — hide from company-wide room list except for members
- Enforce membership: only `ownerUserId`, linked EA agent, and explicit invites

**v1 limit (board feedback):** one **persistent** private principal room per human; temp private rooms optional with expiry (separate quota).

---

## Knowledge — two layers

| Layer | Contents | Writers | Retrieval |
|-------|----------|---------|-----------|
| **Company KB** | Brand, positioning, campaigns, product truth | Wiki Maintainer + human Accept | CEO, workers, EAs, Conference Room |
| **Personal context** | Voice, tone, “don’t mention X”, scheduling prefs | Principal + EA only | EA for that principal only |

Personal context must **not** sync into company wiki or default retrieval indexes.

Implementation options (pick one in Phase B):

1. **Agent-scoped memory file** in EA adapter config (SOUL.md / HEARTBEAT.md pattern)
2. **`principal_context` table** — `companyId`, `userId`, encrypted or access-controlled blob
3. **Private wiki space** — KB space bound to principal, excluded from company-wide retrieve

Non-goal: mixing personal voice into brainstorm or company distillation pipelines.

---

## Delegation policy

EAs route work by creating **issues** with clear parentage (personal-brand goal or company goal). Delegation is policy-driven, not implicit trust.

Example policy for **EA — Benjamin**:

```text
May assign (no CMO pre-approval):
  - LinkedIn Agents
  - Twitter/X Agent
  - Creative Director team (asset requests only)

Requires principal approval before execution:
  - Any external publish (post, email send, calendar invite to prospect)
  - Paid spend / boost

CMO visibility (audit, not gate):
  - Feed of EA-routed social tasks on CMO dashboard
  - Override / pause if off-brand
```

Store delegation scopes on the EA agent (`permissions` / `metadata.delegation`) and enforce in task-create API when `createdByAgentId` is an EA.

---

## Approval gates

New approval types (or issue-thread interaction kinds) for external-facing work:

| Action | Approval | Approver |
|--------|----------|----------|
| Social post publish | `approve_external_publish` | Serving principal |
| Email send (partner/prospect) | `approve_external_email` | Serving principal |
| Calendar invite (external) | `approve_calendar_invite` | Serving principal |
| New EA hire / scope change | `hire_agent` (existing) | Board |

UX: low-friction card in private room or notifications — **Approve / Edit / Decline** with audit trail in activity log.

---

## Ryan EA scope

Ryan’s EA capabilities depend on **operational role**, not template:

| Ryan role | EA scope |
|-----------|----------|
| Board-only (governance, capital) | Board prep, investor comms, selective external voice; no daily ops routing |
| Operational co-founder | Parity with Benjamin: calendar, email triage, full delegation profile |

Same EA **product**; different `delegation` config and integration hooks.

---

## Implementation phases

### Phase 1 — Private rooms (foundation)

- [ ] Plan doc (this file)
- [ ] `POST /conference-rooms` — create private room (`kind: private_principal | private_temp`)
- [ ] `ownerUserId`, optional `expiresAt` for temp rooms
- [ ] Membership enforcement — non-members cannot read/post
- [ ] Room picker / switcher in UI (minimal)
- [ ] Quota: one persistent private room per principal (configurable)

### Phase 2 — Executive Office & EA agents

- [ ] Org chart: Executive Office visual group (board-level, outside CEO subtree)
- [ ] Agent field: `servesUserId` (nullable; set for EA role)
- [ ] EA template on hire — adapter config, capabilities, default delegation
- [ ] Auto-provision: private principal room + room membership (human + EA)
- [ ] Link EA as `room_participants` facilitator in that room

### Phase 3 — Personal context

- [ ] Principal context store (table or private KB space)
- [ ] EA retrieve path: company KB + personal context; never cross principals
- [ ] UI for principal to edit voice/prefs (minimal form or markdown editor)

### Phase 4 — Task routing & approvals

- [ ] EA API path: create draft issue assigned to delegated agents
- [ ] Enforce delegation policy on assignee allowlist
- [ ] External action approvals (`approve_external_publish`, etc.)
- [ ] CMO audit feed for EA-routed marketing tasks (read-only v1)

### Phase 5 — Integrations (later)

- [ ] Calendar read (Google / Outlook plugin)
- [ ] Email read/draft/send with approval
- [ ] EA heartbeat: daily brief (“3 meetings; 1 needs prep”)

---

## Schema sketch (non-binding)

```text
agents
  + serves_user_id        text nullable   -- human principal for EA agents
  + office                text nullable   -- "executive_office" | null
  metadata.delegation     json            -- assignee allowlist, approval rules

rooms
  + kind                  text            -- conference | private_principal | private_temp | department
  + owner_user_id         text nullable
  + expires_at            timestamptz nullable

principal_context (new, Phase 3)
  company_id, user_id, content / blob, updated_at
```

Use existing `issues` + `approvals` for routing and gates where possible; avoid parallel workflow systems.

---

## Explicit non-goals (v1)

- EA reporting to CEO or CMO in `reportsTo`
- Auto-publish to social without approval
- Company-wide visibility of private room transcripts
- Full multi-board RBAC (single deployment board operator remains baseline; expand with company membership roles)
- Calendar/email in Phase 1–4

---

## Related docs

- `doc/plans/2026-07-05-ceo-operating-model.md` — four-layer governance (Discussion → Recommendations → Human Authority → Workflow)
- `doc/plans/2026-07-06-conference-room-rail-focus.md` — default room vs department rooms (deferred)
- `doc/plans/2026-07-07-conference-room-conversation-modes.md` — modes; personal/EA rooms likely default to **Discussion**
- `doc/PRODUCT.md` — company goal, org structure, task parentage
- `packages/db/src/schema/rooms.ts` — room schema extension point
- `packages/db/src/schema/agents.ts` — `reportsTo`, `permissions`, `metadata`
