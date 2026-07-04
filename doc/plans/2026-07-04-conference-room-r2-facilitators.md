# Conference Room R2 — AI facilitators

Status: **Approved direction** (post-R1)  
Date: 2026-07-04  
Scope: Paperclip core — participant layer only; **not** an integrations or credentials project

---

## Non-goal

**Conference Room R2 must not become an integrations project.**

Model access uses the **normal agent credential path** (CEO agent config, company secrets, or Phantom tenant default). The room wakes participants; execution and credentials stay in agent infrastructure underneath.

---

## Problem

R1 multiplayer replaced solo CEO concierge when `enableConferenceRoomMultiplayer` is on. User messages persist to `room_messages` but **no agent replies**. Solo mode (`POST /api/board/chat/stream`) only runs in `local_trusted`.

Product need: **human governance room + CEO present by default + invited advisors later**.

---

## Product rule

```text
Conference Room = human governance room (proposals, decisions, assign-to-CEO)
CEO             = default facilitator (auto-seated, replies in thread)
Other agents    = invited advisors (R2b — after CEO feels present)
Humans          = room members (R1 invite flow, unchanged)
```

Do **not** overbuild agent autonomy in the first R2 slice. Make the CEO feel present in multiplayer before general advisor picker.

---

## Schema: `room_participants`

Use **`room_participants`** (not `room_seats`) so marketplace / federation can evolve without rename:

```text
participantType: human | agent | external_human | external_agent | service
```

R2a/R2b only implement `human` + `agent`. R3+ unlocks external types on the same table.

---

## R2a — CEO facilitator (ship first)

**Implementation order (CTO):**

```text
1. room_participants schema
2. seed CEO as agent participant
3. post user message → wake CEO
4. persist CEO reply as room_messages authorType=agent
5. SSE broadcast agent replies
6. regression: two humans + proposals unchanged
```

Do **not** touch in this issue: Integrations, Model Providers, GitHub Path B, marketplace, external participants.

**Goal:** Multiplayer Conference Room feels alive — CEO seated by default; room messages route through normal agent wake path.

| Step | Behavior |
|------|----------|
| 1 | `room_participants` table; types `human` \| `agent` |
| 2 | Seed CEO agent participant in default company room |
| 3 | User posts → persist `room_messages` **and** wake CEO |
| 4 | CEO reply → `room_messages` with `authorType: agent` |
| 5 | SSE broadcasts reply to connected clients |
| 6 | Human invite/remove unchanged from R1 |

**Model access (do not block R2a):**

```text
local dev  → existing CEO adapter/model config
hosted     → company secret or Phantom tenant default
```

The room does not implement a Conference Room–specific LLM key path.

### Out of scope for R2a

- Model Providers UI (future Company Settings sibling of Integrations)
- Integrations changes (GitHub, Drive, Slack)
- General advisor picker
- Agent `@mention` / seat modes beyond CEO seed
- External marketplace / federated consultants
- Agent autonomy / silent approve / assign
- Replacing assign-to-CEO proposal flow
- Solo `board/chat/stream` removal (deprecate after R2a works on hosted)

---

## R2b — Advisor picker (after R2a lands)

**Wait until R2a ships** before scoping R2b in detail. R2a will surface the real hard parts (`room message → wake → reply → room_messages → SSE`); advisor picker is mostly UI + participant selection once that path works. Scoping R2b now risks guessing wrong on wake semantics.

1. UI panel: company agent roster → invite to room.
2. `room_participants` for non-CEO agents; opt-in wake on mention or invite.
3. Agent replies as room participant (`authorType: agent`).
4. Advisory only — no silent approve / assign without grants.

---

## R3+ — external participants & marketplace

External consultants, federated companies, and marketplace listings are **participant types** on `room_participants` — not a separate hierarchy. Do not build in R2.

---

## Credentials UX (related, not R2)

Keep separate from Conference Room work:

```text
Company Settings
├── Secrets           ← manual keys + vault backends
├── Integrations      ← business apps (GitHub, Drive, Slack)
└── Model Providers   ← inference (Anthropic, OpenAI, …) — future
```

Integrations answer *what can agents access*; Model Providers answer *who pays for thinking*. Do not put LLM keys on the GitHub integrations page.

---

## Acceptance (R2a)

- [ ] Multiplayer on + user posts "status update" → CEO responds in `room_messages` within one heartbeat cycle (local + hosted).
- [ ] Two humans still see each other's messages live.
- [ ] Proposals / assign-to-CEO unchanged from R1.
- [ ] Activity log records room message + CEO reply; no secrets in context.
- [ ] No new LLM credential surface in Conference Room code paths.
- [ ] **Agent-authored messages do not re-trigger CEO wake loops** (CEO must not reply to its own messages).

---

## References

- R1 plan: `doc/plans/2026-07-03-conference-room-multiplayer.md`
- Integrations (separate track): `doc/plans/2026-07-03-company-integrations-v1.md`
- Experimental doc: `doc/experimental/conference-room-multiplayer.md`
- UI: `ui/src/pages/ConferenceRoomMultiplayer.tsx`, `ui/src/pages/BoardChat.tsx`
