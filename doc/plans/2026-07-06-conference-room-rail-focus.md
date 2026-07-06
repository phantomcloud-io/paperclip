# Conference Room Right Rail — Room Focus & In Motion

Status: **Shipped (v1 UI)**  
Date: 2026-07-06  
Scope: Single default Conference Room per company; right-rail context panel  
Deferred: Department rooms (see §4)

---

## 1. Decision

**One Conference Room per company** is the daily-driver surface. Topic changes are expressed by **`standingIssueId`**, not by creating another room.

| Mechanism | Role |
|-----------|------|
| `standingIssueId` | Room focus — what this conversation is in service of; CEO facilitator wakes here |
| Proposals → Decisions | Governance — what the org commits to |
| In motion | Active child work under the standing issue |

**Agent feed removed** from the right rail. Company-wide activity remains on Dashboard / Activity; the rail is room-scoped only.

---

## 2. Right rail layout (v1)

```text
┌─────────────────────────────┐
│ In this room        Invite  │
├─────────────────────────────┤
│ Room focus                  │  standing issue (link + status)
├─────────────────────────────┤
│ Proposals (N open)          │
│ [composer + cards]          │
├─────────────────────────────┤
│ In motion                   │  child issues of standing issue
└─────────────────────────────┘
```

### Room focus

- Reads `room.standingIssueId` (already on `Room` / `RoomDetail`)
- Fetches issue detail + shows identifier, title, status
- Default standing issue title is `{room.title} facilitator` with `originKind: conference_room_standing` — CEO wake anchor until Owner relinks to an epic (v2)

### In motion

- Lists non-terminal **child issues** of the standing issue (`parentId` filter), up to 8, sorted by `updated` desc
- Live-run indicator when issue has an active heartbeat
- Empty state: “No active sub-tasks under room focus”

### Proposals

- Unchanged workflow (create → approve → assign to CEO)
- Header shows open count (`open` + `in_approval`)

---

## 3. Follow-ups (not in v1)

| Item | Notes |
|------|-------|
| **Relink standing issue** | `PATCH /conference-rooms/:id` with `standingIssueId`; Owner/Admin issue picker in rail |
| **Decision-linked issues in In motion** | Surface issues created via Assign to CEO without duplicating proposal cards |
| **Goals link** | Optional `goalId` on room or via standing issue’s `goalId` |

---

## 4. Department rooms (deferred)

Planned in `doc/plans/2026-07-03-conference-room-multiplayer.md` §6.10 as **Release 2+**. Schema already supports multiple `rooms` per company; UI today uses the first/default room only.

**When to build departments**

- Different **participant sets** per domain (e.g. consultants only in Finance)
- Institutional memory that must not share one transcript
- Not for topic separation alone — use `standingIssueId` for that

**Sketch (future)**

```text
Executive Room (default)     ← daily driver, Ben's mobile home
Engineering Room             ← optional, eng members + CTO advisor
Finance Room                   ← optional, finance advisor + CFO seat
```

Each department room would have its own `standingIssueId`, proposals scoped by `room_id`, and a room switcher in nav (not bottom bar — too many tabs).

**Explicit non-goal for now:** room picker, department CRUD, per-department routes.

---

## 5. Related docs

- `doc/plans/2026-07-03-conference-room-multiplayer.md` — governance loop, multi-room schema
- `doc/plans/2026-07-05-ceo-operating-model.md` — facilitator lane, recommendations
- `packages/db/src/schema/rooms.ts` — `standing_issue_id`
