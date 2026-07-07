# Conference Room Conversation Modes

Status: **Approved direction**  
Date: 2026-07-07  
Scope: Room-level mode that changes AI reasoning, recommendation policy, and memory promotion — without mixing exploration into company knowledge

Depends on: [Knowledge Base hosted integrations](./2026-07-06-llm-wiki-hosted-integrations.md), [Knowledge update recommendations](./2026-07-06-knowledge-update-recommendations.md), [Conference Room R2 facilitators](./2026-07-04-conference-room-r2-facilitators.md), [Conference Session Controller](./2026-07-07-conference-session-controller.md)

---

## Design principle

> **Conversations create ideas. Humans decide which ideas become company knowledge.**

Modes govern **when** the platform may suggest memory. Accept gates govern **what** gets written. Wiki Maintainer + git sync govern **how** it persists.

Long-term, **ConferenceSessionController** (meeting runtime) governs *how* multi-agent discussion flows in Brainstorm and other modes — see [Conference Session Controller](./2026-07-07-conference-session-controller.md). That controller is **planned (P2), not built yet**; today Discussion/Brainstorm use human routing + @mention chain prototype.

---

## Product architecture (integrations vs knowledge)

**Knowledge Base is not an integration.** It is a company-scoped knowledge system that **uses** integrations.

```text
Integrations (access)
├── GitHub
├── S3 / Blob storage (future)
├── Azure Blob (future)
└── Google Drive (future)

Knowledge Base (meaning + retrieval)
└── Source: binds to one integration-backed source
    → sync → wiki_chunks index
    → retrieve() for CEO, workers, Conference Room
```

- **Integrations** provide credentials and storage access.
- **Knowledge Base** provides indexing, search, citations, and agent retrieval.
- **`plugin-llm-wiki`** remains the provider package (tools, Wiki Maintainer, distillation) — not a duplicate GitHub connect flow.

Do not model LLM Wiki as a credential provider sibling to GitHub.

---

## Problem

Today every Conference Room turn can retrieve wiki chunks and propose knowledge or task recommendations. That is correct for **Discussion** and **Decision**, but wrong for **Brainstorm** (exploration should not auto-promote) and risky for **Incident** until postmortem time.

Consultant bad takes, half-baked ideas, and speculative alternatives should not poison indexed company memory.

---

## Solution: Conversation Modes

Room state carries mode + optional objective:

```text
rooms.conversation_mode
rooms.mode_objective (optional)
rooms.mode_started_at
rooms.mode_expires_at (optional — defer timers in v1)
```

### Five modes

| Mode | Icon | Purpose | Retrieve wiki | Execution recs | Capture recs |
|------|------|---------|---------------|----------------|--------------|
| **Discussion** | 💬 | Normal collaboration | full | yes | yes (knowledge + tasks) |
| **Brainstorm** | 💡 | Explore possibilities | light / optional | **no** | yes (summary, not tasks) |
| **Decision** | ✅ | Reach a conclusion | full | yes | aggressive decision log |
| **Incident** | 🚨 | Production response | runbooks + state | yes (mitigation) | postmortem at end |
| **Review** | 📚 | Reflect on completed work | full | optional | lessons learned |

Mode changes **how the AI thinks**, not only what gets saved.

### Room header (target UX)

```text
Conference Room

Mode: 💡 Brainstorm
Objective: Design the LLM Knowledge Layer
```

---

## Brainstorm semantics (important nuance)

**Do not suppress all recommendations in Brainstorm.**

Suppress **execution** recommendations (assign engineer, create migration task).

Allow **capture** recommendations:

```text
This session produced three promising ideas. I don't recommend work items yet.

[Capture Brainstorm Summary]
```

**End Brainstorm** (explicit button, not silent timeout) produces:

```text
Brainstorm Summary
- Ideas discussed
- Open questions
- Potential decisions
- Discarded ideas (with reasons)
```

Summary actions (reuse existing Accept flow):

```text
[Capture Decision]  [Create Tasks]  [Discard Session]
```

Nothing becomes institutional memory until a human chooses.

---

## Lifecycle (north star)

```text
Discussion → Brainstorm → Decision → Execution (issues) → Knowledge (wiki) → retrieve
```

Paperclip already has the bottom half (retrieve, recommend, Accept, Maintainer, sync). Modes complete the top.

---

## Confidence (later — do not block v1)

Future chunk metadata:

```text
decision     → confidence: high
architecture → confidence: high
brainstorm archive → confidence: low (excluded from default retrieve)
discarded idea → archived synthesis, retrievable on explicit ask
```

Promote low → high when a decision references a brainstorm or implementation ships.

---

## Implementation phases

### Phase 1 — Agent heartbeat retrieval ✅ (this slice)

Before worker runs, `buildAgentKnowledgeQuery(issue title + description)` → `retrieve()` → inject into `paperclipTaskMarkdown`. Same hot path as CEO: Postgres only, no git on heartbeat.

### Phase 2 — Conversation Modes v1

```text
✅ Schema: conversation_mode on rooms (default: discussion)
✅ API: GET/PATCH room mode + objective
✅ UI: mode pill + switcher in Conference Room header
✅ Prompt policy: mode-aware CEO/advisor system prompts
✅ Brainstorm: suppress execution recs; allow capture/summary recs
✅ End Brainstorm → structured summary message
✅ Summary recommendation kind: brainstorm_summary
```

Ship **Discussion + Brainstorm** first. Add Decision, Incident, Review once pattern is proven.

**Defer v1:** auto-expire timers, confidence filters, archived brainstorm browse UI.

### Phase 2b — ConferenceSessionController (after Force Stop + expiry UI)

Brainstorm = **bounded executive workshop**, not faster chat. **`BrainstormPolicy`** on the shared `ConferenceSessionController` schedules facilitator + seated advisor turns (phase/round/time caps, human interrupt without ending session, Force Stop). Agents never choose the next speaker. See [Conference Session Controller](./2026-07-07-conference-session-controller.md) and [routing safeguards](./2026-07-07-conference-room-routing-safeguards.md) § ConferenceSessionController.


Accepted summaries → `wiki/synthesis/brainstorms/YYYY-MM-DD-slug.md` via Wiki Maintainer. Excluded from default retrieve; CEO can retrieve on explicit historical questions ("why didn't we use MongoDB?").

### Phase 4 — Search quality + credentialRefs

OR/fallback on retrieve API; LLM Provider `credentialRefs` for hosted agents.

---

## Recommendation kinds (extend existing block)

| kind | Mode | Accept creates |
|------|------|----------------|
| `task` | Discussion, Decision, Incident | Engineer issue |
| `knowledge_update` | Discussion, Decision, Review | Wiki Maintainer decision/concept page |
| `brainstorm_summary` | Brainstorm | Wiki Maintainer synthesis page (low confidence) |

Reuse `%%RECOMMENDATION%%` parser and Proposals rail — no parallel card system.

---

## Acceptance (Modes v1)

```text
□ Mode visible in Conference Room header
□ Brainstorm suppresses execution recommendations
□ Brainstorm allows Capture Brainstorm Summary
□ End Brainstorm produces structured summary
□ Accept on summary can create Maintainer task or decision capture
□ Discussion mode behavior unchanged from today
□ No automatic wiki writes from any mode
```

---

## Related docs

- `doc/plans/2026-07-06-llm-wiki-hosted-integrations.md` — §0 frozen naming (Knowledge Base ≠ integration)
- `doc/plans/2026-07-06-knowledge-update-recommendations.md` — governed write path
- `doc/plans/2026-07-05-ceo-operating-model.md` — CEO facilitator model
- `doc/plans/2026-07-07-conference-session-controller.md` — meeting runtime, MeetingPolicy, meeting state
- `doc/plans/2026-07-07-conference-room-advisor-access.md` — membership auto-join, consultant expiry, advisor governance
