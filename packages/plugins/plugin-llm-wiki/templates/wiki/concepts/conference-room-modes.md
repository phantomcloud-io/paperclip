---
title: Conference Room Modes
type: concept
tags: [conference-room, brainstorm, discussion, governance]
created: 2026-07-07
updated: 2026-07-07
---

# Conference Room Modes

Room-level mode changes **how AI reasons** and **what recommendations are allowed** — not only what gets saved.

> Conversations create ideas. Humans decide which ideas become company knowledge.

## Modes (north star)

| Mode | Purpose | Execution recs | Capture recs |
|------|---------|----------------|--------------|
| **Discussion** | Normal collaboration | yes | yes |
| **Brainstorm** | Explore possibilities | **no** | summary / knowledge capture |
| **Decision** | Reach a conclusion | yes | aggressive decision log |
| **Incident** | Production response | mitigation tasks | postmortem at end |
| **Review** | Reflect on completed work | optional | lessons learned |

## Discussion vs Brainstorm (execution model)

| | Discussion | Brainstorm |
|---|------------|------------|
| Driver | Human every turn | Human sets objective; **controller iterates** (planned) |
| Stop | After each human message | Phase/round limit, timer, Force Stop, End |
| Today (prototype) | Human @mention routing | Same + agent @mention chain (depth 6) until [[wiki/concepts/conference-session-controller]] ships |

Brainstorm suppresses **execution** recommendations (assign engineer, create migration). Capture recommendations (brainstorm summary, knowledge_update) still allowed — human Accept required.

## Brainstorm lifecycle

1. Human starts brainstorm (objective optional)
2. Exploration in transcript (session start/end markers)
3. **End Brainstorm** → structured CEO summary
4. Accept → Wiki Maintainer synthesis (`wiki/synthesis/brainstorms/…`) or tasks — never automatic

## Governance invariant

Nothing assigns work or writes wiki until human **Accept** in the Proposals rail. Conference Room chat is conversational; the workflow engine dispatches after Accept.

## Related

- [[wiki/concepts/fork-core-extension-hooks]] — keep CR logic out of core heartbeat/issues for upstream merges
- [[wiki/concepts/conference-session-controller]] — meeting runtime (planned P2)
- Knowledge Base retrieve is mode-aware; brainstorm exploration should not auto-poison indexed memory
