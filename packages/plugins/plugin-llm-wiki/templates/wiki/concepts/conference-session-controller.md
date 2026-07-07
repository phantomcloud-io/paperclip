---
title: Conference Session Controller
type: concept
tags: [conference-room, architecture, meeting-runtime, orchestration]
created: 2026-07-07
updated: 2026-07-07
---

# Conference Session Controller

> **ConferenceSessionController** — the deterministic meeting runtime that governs AI discussion according to the active room mode.

The Conference Room is a **UI into this runtime**, not the orchestrator. Agents contribute intelligence; humans govern via Accept, Force Stop, and End Meeting; the workflow engine executes accepted work.

## Stack position

```text
Human governance
    ↓
Conference Room (UI + transcript)
    ↓
ConferenceSessionController
    ↓
Mode policies (DiscussionPolicy, BrainstormPolicy, …)
    ↓
CEO / advisor model streams (bounded concurrency)
    ↓
Recommendations → Human Accept → Workflow Engine → Workers → Knowledge Base
```

## Paperclip runtimes

| Runtime | Role |
|---------|------|
| Execution | Phantom, Hermes, Cursor — worker runs |
| **Meeting** | ConferenceSessionController — discussion flow |
| Workflow | Task dispatch, approvals |
| Knowledge | Retrieve, sync, Maintainer writes |
| Human | Governance, Accept, Force Stop |

## MeetingPolicy (plugin model)

One controller; mode-specific policies implement scheduling, rec rules, and stop conditions:

- `canSpeak`, `nextSpeaker` — **deterministic**; no LLM chooses who speaks next
- `shouldContinue` — from meeting state (round, timer, unresolved disagreements), not “CEO, continue?”
- `canRecommendTask` / `canRecommendKnowledge` — mode-gated
- `onHumanInterrupt` — pause, ingest message, resume (brainstorm does not end because a human spoke)

**BrainstormPolicy** is the first implementation; Decision, Incident, Review follow as plugins.

## Meeting state (controller-owned)

Structured state injected each turn — not “re-read 40 chat messages”:

objective, phase, round, current topic, open questions, assumptions, disagreements, consensus, risks, candidate decisions/tasks/KB updates, remaining time.

## Phases vs rounds

**Phases** define facilitator intent (Opening → Exploration → Challenge → Convergence → Summary). **Rounds** are iterations within a phase.

## Implementation status (2026-07-07)

**Planned — not fully built.** Shipped today: Discussion/Brainstorm modes, human routing, @mention chain prototype (depth 6). **Not shipped:** controller service, MeetingState, Force Stop, round scheduler, meeting sidebar.

See repo plan: `doc/plans/2026-07-07-conference-session-controller.md`.

## Related

- [[wiki/concepts/conference-room-modes]] — mode semantics and recommendation policy
- Conference Room does not execute work or call Phantom directly
