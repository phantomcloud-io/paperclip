Status: **Approved next slice**  
Date: 2026-07-07  
Scope: Conference Room message routing + brainstorm safeguards  
Depends on: [Advisor access](./2026-07-07-conference-room-advisor-access.md), [Conversation modes](./2026-07-07-conference-room-conversation-modes.md)

---

## Context

Raise-hand was removed. Facilitator follow-up after `@advisor` is explicit: human types `@CEO` or a new message.

The pricing brainstorm test case exposed a routing bug:

```text
@CEO guide @CTO @CMO brainstorm pricing…
```

Today: seated advisor mentions win → CEO is **skipped**. That breaks facilitated brainstorm.

---

## Routing precedence (P0)

- [x] Shared routing helpers (`conference-room-message-routing.ts`)
- [x] `@CEO` + advisors in same message → CEO first, then advisors (discussion or brainstorm)
- [x] `@CEO work with @CTO` and similar collaboration phrasing
- [x] Agent `@CEO` in advisor reply → CEO facilitator stream (`replyToAgentMessageId`)
- [x] Agent `@advisor` in CEO/advisor reply → chained advisor stream (depth cap)
- [x] `@advisor` only → advisor lane (CEO silent)
- [x] Facilitator prompt override when guiding seated advisors
- [ ] Server-enforced routing (client-only for now)

---

## Force Stop (P0)

Human-only (Owner/Admin/Operator), confirmation dialog.

On Force Stop:

1. `PATCH` room → `discussion`
2. Abort in-flight facilitator + advisor SSE streams
3. Post transcript event: `brainstorm_force_stopped` (audit)
4. **No** auto-summary unless human requests End Brainstorm separately
5. Transcript retained; nothing promoted to Knowledge Base

Distinct from **End Brainstorm** (normal path → CEO summary).

---

## Expiry UX (P1)

- 5-minute warning on brainstorm banner (yellow)
- At expiry: hard return to Discussion + optional auto-summary (TBD — start with remind + one-click End)
- +15m extend remains near threshold

---

## ConferenceSessionController (P2)

**Approved direction.** See [Conference Session Controller](./2026-07-07-conference-session-controller.md) for full architecture.

Brainstorm is not “Discussion with more AI” — it is the first **MeetingPolicy** (`BrainstormPolicy`) on a shared deterministic orchestrator. Agents participate; they never acquire scheduling authority.

> **The controller owns the meeting. The agents don't.**

> **ConferenceSessionController** — the deterministic meeting runtime that governs AI discussion according to the active room mode.

Aligned with Paperclip layers: Phantom → execution; Workflow Engine → tasks; Humans → governance; **ConferenceSessionController → meeting flow** (mode-specific policies).

### Discussion vs Brainstorm (execution models)

| | Discussion | Brainstorm |
|---|------------|------------|
| Driver | Human every turn | Human sets objective; controller iterates |
| AI | Responds to human; stops | Facilitates/advises within session |
| Stop | After each human message | Round limit, timer, Force Stop, End, or human interrupt-handoff |
| Authority | Human message routing | **Controller** schedules speakers |

### Controller owns everything

Not the CEO. CEO is a participant with facilitator personality.

```text
ConferenceSessionController
  ├── mode policy (BrainstormPolicy first)
  ├── meeting state (objective, phase, round, open questions, …)
  ├── time (mode_expires_at, warnings, hard end)
  ├── participants (seated advisors + facilitator slot)
  ├── concurrency (who streams when — no parallel chaos)
  ├── interruptions (human speaks → pause → ingest → resume)
  ├── force stop (abort streams, audit event, mode → discussion)
  ├── summary (End Brainstorm → structured output)
  └── capture recs (human Accept only — no auto KB/tasks)
```

### Speaker schedule (no agent wakes agent)

```text
Controller → CEO (facilitate / frame)
Controller → CTO
Controller → CMO
Controller → CEO (synthesis)
Controller evaluates (deterministic, no LLM):
  round < maxRounds AND timer active AND not force-stopped?
    → next round
  else → End / summary prompt
```

**No AI decides who speaks next.** Advisor prose (“CEO — what do you think?”) is transcript only until the controller schedules the facilitator slot.

Deterministic finish rules (examples):

- `round >= maxRounds`
- `mode_expires_at` reached
- Force Stop or End Brainstorm clicked
- Human interrupt handled → controller may finish or continue per policy
- Optional later: `all seated participants responded this round` (still deterministic)

### Human interrupt without ending session

```text
CEO → CTO → [Human: "Wait — assume 100 employees"] → controller pauses
  → human message processed (objective patch optional)
  → controller resumes (e.g. continue Round 3)
```

Brainstorm does **not** terminate because the human spoke. Interrupt pauses the loop; human input is first-class.

### “Energy” UI (P1/P2)

Banner as meeting clock, not chat chrome:

```text
💡 Brainstorm · Round 3 of 6 · 18:22 remaining
[██████████░░░░]  green → yellow (5m) → red (1m) → ended
```

Force Stop always visible next to End Brainstorm.

### Implementation sketch

1. **Server-side** `ConferenceSessionController` + `BrainstormPolicy` (state machine, not client-only)
   - Controller phases: `idle` | `facilitator` | `advisor` | `synthesis` | `paused_human` | `ending`
   - Meeting phases (policy): Opening → Exploration → Challenge → Convergence → Summary
   - Persist meeting state + round in session metadata or room row extension
2. Reuse facilitator + advisor SSE lanes; controller invokes them in sequence
3. SSE/live events: `brainstorm.round_started`, `brainstorm.speaker`, `brainstorm.paused`, `brainstorm.ended`
4. Force Stop calls `controller.abort()` — first P0 before multi-round loop goes live
5. Discussion mode unchanged: human → route once → stop

Test prompt: Phantom hosted pricing (`@CEO guide @CTO @CMO …`).

### Explicitly not building

- CEO or advisor deciding next speaker
- Direct agent→agent wake chains as primary brainstorm flow (mention chain is prototype only)
- LLM “should we have another round?” (deterministic rules only for v1)
- Raise-hand / Approve bar

---

## Explicitly not building

- CEO "Invite CTO/CMO?" chip (advisors seated via rail — sufficient for v1)
- Raise-hand / Approve bar
- Lock Room (humans-only nuclear option) — defer unless Force Stop insufficient

---

## Verification

1. `@Finance what's runway?` → Finance only; `@CEO` gets facilitator reply with Finance in history
2. `@CEO guide @CTO @CMO` + `/brainstorm pricing` → CEO streams; advisors participate per routing rules
3. Force Stop during active advisor stream → streams cancel, mode discussion, audit event in thread
4. Brainstorm expiry banner transitions green → yellow → ended
