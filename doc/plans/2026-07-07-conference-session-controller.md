# Conference Session Controller

Status: **Approved architecture direction**  
Date: 2026-07-07  
Scope: Deterministic meeting runtime for Conference Room modes  
Depends on: [Conversation modes](./2026-07-07-conference-room-conversation-modes.md), [Routing safeguards](./2026-07-07-conference-room-routing-safeguards.md)

---

## Architecture principle

> **ConferenceSessionController** — the deterministic meeting runtime that governs AI discussion according to the active room mode.

The Conference Room is a UI into this runtime, not the orchestrator itself.

```text
Humans (governance)
    │
    ▼
Conference Room (UI + transcript)
    │
    ▼
ConferenceSessionController
    │
    ├── DiscussionPolicy      (shipped: human-driven routing)
    ├── BrainstormPolicy      (first controller implementation)
    ├── DecisionPolicy        (later)
    ├── IncidentPolicy        (later)
    └── ReviewPolicy          (later)
    │
    ▼
Advisor / facilitator model streams (bounded concurrency)
    │
    ▼
Recommendations (Accept-gated)
    │
    ▼
Workflow Engine → Workers (Phantom) → Knowledge Base
```

Brainstorm is the first **policy**, not a separate controller per mode.

---

## Paperclip runtimes (consistent orchestration model)

| Runtime | Role |
|---------|------|
| **Execution** | Hermes, Claude, Cursor, etc. — worker runs |
| **Meeting** | ConferenceSessionController — discussion flow |
| **Workflow** | Task dispatch, approvals, issue lifecycle |
| **Knowledge** | Retrieve, sync, Maintainer writes |
| **Human** | Governance, Accept, Force Stop, board |

Everything is orchestrated, bounded, and receipted (transcript + activity log).

---

## MeetingPolicy (plugin interface)

Mode-specific behavior implements a shared contract. Sketch:

```typescript
interface MeetingPolicy {
  /** Whether this participant may speak in the current meeting state. */
  canSpeak(ctx: MeetingContext, participantId: string): boolean;

  /** Deterministic next speaker(s); never LLM-chosen. */
  nextSpeaker(ctx: MeetingContext): SpeakerSchedule | null;

  /** Continue another round/phase? Deterministic only. */
  shouldContinue(ctx: MeetingContext): boolean;

  maxRounds(ctx: MeetingContext): number;
  maxDuration(ctx: MeetingContext): number;

  canRecommendTask(ctx: MeetingContext): boolean;
  canRecommendKnowledge(ctx: MeetingContext): boolean;

  onTimeout(ctx: MeetingContext): MeetingTransition;
  onHumanInterrupt(ctx: MeetingContext, message: RoomMessage): MeetingTransition;
}
```

Policies: `DiscussionPolicy`, `BrainstormPolicy`, `DecisionPolicy`, `IncidentPolicy`, `ReviewPolicy`.

**Ship BrainstormPolicy only first.** Dogfood internally before adding Decision/Incident/Review.

---

## Meeting state (controller-owned, not chat memory)

Structured state the controller maintains and injects into each turn (CEO/advisors do not re-infer from 40 transcript messages):

```text
MeetingState
  objective
  agenda / topics
  participants
  currentTopic
  phase                    (see below)
  round                    (iteration within phase)
  openQuestions
  assumptions
  disagreements
  consensus
  risks
  candidateDecisions       (draft — human Accept to promote)
  candidateTasks           (draft)
  candidateKbUpdates       (draft)
  remainingTime
  controllerPhase          idle | facilitator | advisor | synthesis | paused_human | ending
```

Future UX: meeting sidebar / dashboard (not transcript chrome).

---

## Phases vs rounds

**Phases** define moderator intent; **rounds** are iterations within a phase.

Example (BrainstormPolicy):

| Phase | Facilitator intent |
|-------|-------------------|
| Opening | Frame objective |
| Exploration | Generate options |
| Challenge | Attack weak assumptions |
| Convergence | Find common ground |
| Summary | Synthesize; surface capture recs |

`shouldContinue()` uses state (unresolved disagreements, round count, timer) — not “CEO, should we continue?”

---

## Discussion vs Brainstorm (execution models)

| | Discussion | Brainstorm (controller) |
|---|------------|-------------------------|
| Driver | Human every turn | Human sets objective; controller iterates |
| AI | Responds to human; stops | Facilitates/advises within session |
| Stop | After each human message | Phase/round limit, timer, Force Stop, End |
| Authority | Human message routing | **Controller** schedules speakers |
| @mentions | Human routing hint | Optional override; not required for flow |

---

## Speaker schedule

```text
Controller → CEO (phase-appropriate prompt)
Controller → seated advisor(s) (sequential; max 2 concurrent streams)
Controller → CEO (synthesis)
Controller (deterministic): shouldContinue?
```

**No AI decides who speaks next.** Agent prose (“CEO — thoughts?”) is transcript only until the controller schedules the slot.

@mention chaining (depth cap 6) is a **prototype fuse** until BrainstormPolicy ships; retire in brainstorm mode once controller owns scheduling.

---

## Human interrupt

```text
CEO → CTO → [Human: "Wait — assume 100 employees"]
  → controller pauses (paused_human)
  → ingest message; optional objective patch
  → resume same round/phase
```

Brainstorm does **not** end because the human spoke.

---

## Hosted scaling

Controller enforces **sequential turns + bounded concurrency** (e.g. 2 advisor streams max), not N advisors × N simultaneous LLM calls. Predictable cost at scale.

---

## Implementation sequence

```text
Now     @mention chain + server handoff (prototype; discussion + brainstorm)
P0      Force Stop
P1      Timer / energy banner (round, remaining time)
P2      ConferenceSessionController + BrainstormPolicy only
P3      MeetingState (minimal fields) + phase-scoped facilitator prompts
P4      Meeting sidebar UX
Later   DecisionPolicy, IncidentPolicy, ReviewPolicy on same controller
```

### Explicitly not building (v1 controller)

- LLM “should we have another round?”
- Agent→agent wake chains as primary brainstorm flow
- Per-mode controller classes (`BrainstormSessionController`, etc.)
- Full meeting dashboard before dogfooding BrainstormPolicy

---

## Implementation status (2026-07-07)

**This document is architecture + sequencing — not a claim that the controller is built.**

### Shipped (production)

| Area | Status |
|------|--------|
| Discussion + Brainstorm modes | UI pill, API, mode-aware CEO/advisor prompts |
| Brainstorm rec policy | No execution recs; capture/summary recs; End Brainstorm summary |
| Human message routing | `@CEO` / `@advisor` precedence helpers |
| Agent @mention prototype | Depth cap 6; server-side CEO handoff on advisor SSE stream |
| QoL | @mentions, in-room search, stream retry, completion summaries, transcript dividers |

### Not built — do these next

| Priority | Item | Notes |
|----------|------|-------|
| **P0** | Force Stop | Abort streams, audit event, mode → discussion |
| **P1** | Timer / energy banner | Round N of M, countdown, yellow/red warnings |
| **P2** | `ConferenceSessionController` service | Server state machine — **not in codebase yet** |
| **P2** | `BrainstormPolicy` | First `MeetingPolicy` implementation |
| **P2** | `MeetingState` persistence | Objective, phase, round, open questions, disagreements |
| **P3** | Phase-scoped facilitator prompts | Opening → Exploration → … → Summary |
| **P3** | Meeting sidebar UX | Dashboard, not transcript chrome |
| **Later** | `DecisionPolicy`, `IncidentPolicy`, `ReviewPolicy` | Plugins on same controller |

### Retire after P2

- @mention-chaining as primary brainstorm flow (keep for Discussion human routing only)
- Client-only follow-up orchestration (server controller owns schedule)

**No code changes required today** to adopt this doc — next engineering slice is **Force Stop**, then controller scaffold with `MeetingPolicy` interface + `BrainstormPolicy` only.

---

- `doc/plans/2026-07-07-conference-room-routing-safeguards.md` — Force Stop, expiry, routing P0
- `doc/plans/2026-07-07-conference-room-conversation-modes.md` — mode semantics + recommendation policy
