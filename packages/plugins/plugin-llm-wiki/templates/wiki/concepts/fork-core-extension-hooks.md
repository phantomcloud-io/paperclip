---
title: Fork Core Extension Hooks (Upstream Merge Strategy)
type: concept
tags: [architecture, fork, upstream, conference-room, merge-strategy]
created: 2026-07-07
updated: 2026-07-07T19:15:00
---

# Fork Core Extension Hooks (Upstream Merge Strategy)

Phantom's `production` branch tracks [paperclipai/paperclip](https://github.com/paperclipai/paperclip) `master` while shipping Conference Room, company integrations, adapters/plugins, and hosted deploy. **Upstream mergeability is a first-class constraint.**

## Problem (2026-07-07 audit)

Fork work inlined feature logic into core services upstream also edits:

| Core file | Fork additions | Merge risk |
|-----------|----------------|------------|
| `server/src/services/heartbeat.ts` | Conference Room wake context, knowledge retrieve, Phantom metadata, COGS metrics | **High** |
| `server/src/routes/issues.ts` | `notifyRecommendationIssueCompleted` on terminal status | Medium |
| `packages/shared/src/constants.ts` | Conference Room + integration constants mixed into core export | Medium |
| `server/src/services/authorization.ts` | Phase A: global deny of agent `tasks:assign` and peer `agent:wake` | **High — mis-scoped** |

This is not corruption — it is **feature logic hosted in the wrong layer**. It increases conflict surface on every upstream pull (audit: ~50 dual-touched files, 62 commits behind upstream as of 2026-07-07).

## Decision

**Core owns lifecycle seams; fork features register enrichers.** Do not grow Conference Room, Knowledge Base, or observability logic inside `heartbeat.ts`, `issues.ts`, or `authorization.ts`.

### Pattern (already precedented in repo)

| Precedent | Role |
|-----------|------|
| `server/src/services/hire-hook.ts` | Sidecar module; core calls it; failures non-fatal |
| `server/src/metrics/cogs-metrics-hooks.ts` | Thin hook; core calls one function |
| `ResourceMembershipPolicyHook` | Optional injectable hook at service construction |

### Target layout

```text
server/src/services/lifecycle-hooks/
  wake-context-enrichers.ts     # register + run (stable, small)
  issue-terminal-hooks.ts       # register + run on done/cancelled

server/src/features/conference-room/
  wake-context.ts               # moved from heartbeat inline builder
  issue-completed-hook.ts       # moved from issues route inline calls
  … routes, facilitator, recommendations (existing services)

server/src/features/knowledge/
  wake-context-enricher.ts      # agent knowledge retrieve for heartbeats

server/src/features/observability/
  cogs-heartbeat-hook.ts        # COGS terminal-run recording
```

**Core call sites stay thin:**

```text
heartbeat.ts  → await runWakeContextEnrichers({ db, companyId, contextSnapshot })
issues.ts     → void runIssueTerminalHooks({ issue, previousStatus })
app.ts        → registerWakeContextEnricher(conferenceRoomWakeContextEnricher)
```

### Coupling tiers (fork engineering rule)

| Tier | Rule |
|------|------|
| **A — Preferred** | New module under `server/src/features/<name>/` + register one lifecycle hook |
| **B — Acceptable** | Sidecar `*-hook.ts` called from core (hire-hook style) |
| **C — Avoid** | Inline fork logic in heartbeat/issues/access |
| **D — Never** | Platform authz changes for room UX (see Phase A below) |

### Shared package rule

Conference Room and integration constants live in named modules (`packages/shared/src/conference-room/*`, integrations types), re-exported from `index.ts` — not bulk-appended to `constants.ts`.

## What Conference Room governance is (and is not)

**In scope for Conference Room:**

- Recommendations in transcript (`%%RECOMMENDATION%%`) → human **Accept in rail** → server creates/wakes issue
- Proposals (formal sidebar) → approval → decision → assign
- Advisor streams: discussion + recommend; human Accept dispatches
- UI/UX: composer, speaker gate, mode banner, bubble vs rail

**Out of scope (platform-wide changes mistaken for room governance):**

- Denying all agents `tasks:assign` globally (Phase A, commit `e5cac3e70`)
- Replacing upstream org delegation with `suggest_tasks` / `request_confirmation` on every board issue

Upstream `master` allows agents to assign in simple mode. Phase A was fork-only enforcement of the Jul 5 CEO operating-model doc — **not** upstream Paperclip behavior. It caused approval fatigue and was **reverted** (commit `6f5a3a69b`, 2026-07-07) except peer `agent:wake` deny.

Conference Room dispatch does **not** require Phase A. Accept handler on the server (`acceptRoomRecommendation` → `queueIssueAssignmentWakeup`) is the room-local dispatch lane.

## Allowed fork domains (merge expectations)

| Domain | Expect divergence | Upstream has it? |
|--------|-------------------|------------------|
| Conference Room (full stack) | Yes — large additive feature | No (2026-07-07) |
| Company integrations / model providers | Yes | Partial / different |
| Knowledge Base / llm-wiki plugin | Yes | Plugin ecosystem |
| Adapters / plugin QoL | Yes | Overlap — merge carefully |
| Hosted deploy (Ansible, GHA, SSO) | Yes | No |
| Core authz / issue assignment model | **Minimize** | Yes — stay aligned |

## Upstream pull discipline (fork engineering)

**Goal:** `production` should always be able to `git fetch upstream && git merge upstream/master` without re-litigating architecture.

1. **Weekly upstream merge** while Conference Room is active — do not let drift exceed ~4 weeks.
2. **Before merging:** run targeted tests (`authorization-service`, conference room, hook unit tests).
3. **Conflict resolution rule:** if upstream changed `heartbeat.ts` or `issues.ts`, keep upstream structure; re-apply fork logic only via registered hooks under `server/src/features/`.
4. **Never re-introduce Phase A** global `tasks:assign` deny for room UX — use Conference Room Accept dispatch instead.
5. **Fork-only surfaces stay additive:** new routes in `app.ts`, new files under `features/`, new plugin packages — not edits to upstream authz/assignment model.
6. **Core truths come from upstream docs:** `doc/SPEC.md`, `doc/SPEC-implementation.md`, `doc/DEVELOPING.md` — wiki pages document *Phantom fork deltas*, not replacements for upstream spec.

Plugins (`plugin-llm-wiki`, external adapters) are **allowed fork domains**. Plugin runtime (`plugin-lifecycle`, `plugin-worker-manager`, SDK) should stay byte-identical to upstream unless QoL is intentional and documented.

## Implementation status

| Item | Status |
|------|--------|
| Audit vs upstream (`production` vs `master`) | Done 2026-07-07 |
| Decision: lifecycle hooks + feature modules | **Accepted** |
| Revert Phase A `tasks:assign` deny (keep peer wake deny) | **Done** (`6f5a3a69b`) |
| Extract CR wake context from `heartbeat.ts` | **Done** (`6f5a3a69b`) |
| Extract issue terminal hook from `issues.ts` | **Done** (`6f5a3a69b`) |
| Constants hygiene (`packages/shared`) | Planned (Slice 4) |
| Merge upstream `master` | **Next** (Slice 5 — re-audit commit count before merge) |

Repo plan: `doc/plans/2026-07-07-fork-upstream-merge-strategy.md`.

## Related

- [[wiki/concepts/conference-room-modes]] — mode semantics; Accept gates capture, not platform authz
- [[wiki/concepts/conference-session-controller]] — meeting runtime (P2); separate from fork merge strategy
- Conference Room recommendations: `server/src/services/conference-rooms.ts` (`acceptRoomRecommendation`)
- Do not conflate room Accept with global agent assign deny
