# Fork Upstream Merge Strategy

Status: **Accepted**  
Date: 2026-07-07  
Scope: Keep Phantom `production` pullable from `paperclipai/paperclip` `master` while shipping Conference Room, integrations, adapters, hosted deploy  
Wiki: `packages/plugins/plugin-llm-wiki/templates/wiki/concepts/fork-core-extension-hooks.md`

---

## Context

Fork audit (2026-07-07): **88 commits ahead**, **62 behind** upstream; **268 files** changed vs merge-base; **50** files touched on both sides.

Original intent for Conference Room was **UI/UX polish** on existing Paperclip execution. Scope drift added:

- Full Conference Room backend (expected for the feature)
- Company integrations, knowledge, model providers, hosted deploy (legitimate fork domains)
- **Phase A authz** — global agent `tasks:assign` / peer wake deny (**mis-scoped**; not upstream; causes approval fatigue)

Conference Room **recommendations + Accept in rail** are the correct room dispatch lane. They do **not** require blocking platform-wide agent assignment.

---

## Decision

1. **Lifecycle hooks in core** — minimal stable seams (`runWakeContextEnrichers`, `runIssueTerminalHooks`).
2. **Feature modules under `server/src/features/`** — Conference Room, knowledge, observability own their logic.
3. **Revert Phase A** — restore upstream agent `tasks:assign` behavior; keep room Accept dispatch.
4. **Split shared constants** — feature modules in `packages/shared`, not bulk edits to `constants.ts`.
5. **Merge upstream regularly** — target weekly while CR is active.

---

## Coupling tiers

| Tier | Rule |
|------|------|
| A | Feature module + register hook |
| B | Sidecar `*-hook.ts` (hire-hook pattern) |
| C | Avoid inline logic in heartbeat/issues |
| D | Never change `authorization.ts` for room UX |

---

## Implementation slices

### Slice 1 — Revert Phase A (small, high value)

- Restore upstream agent `tasks:assign` path in `authorization.ts`
- Remove `decideAgentOrganizationalAuthority` blanket deny (or narrow to peer wake only if desired)
- Update `authorization-service.test.ts`
- **Do not** remove Conference Room `acceptRoomRecommendation`

### Slice 2 — Wake context extraction

- Add `server/src/services/lifecycle-hooks/wake-context-enrichers.ts`
- Move `buildConferenceRoomWakeContext` from `heartbeat.ts` → `server/src/features/conference-room/wake-context.ts`
- Register in `app.ts`
- `heartbeat.ts` calls `runWakeContextEnrichers` only

### Slice 3 — Issue terminal hooks

- Add `issue-terminal-hooks.ts`
- Move `notifyRecommendationIssueCompleted` invocation from `issues.ts` routes → registered hook
- Keep hook implementation in `features/conference-room/issue-completed-hook.ts`

### Slice 4 — Constants hygiene

- Move fork-only exports out of monolithic `constants.ts` growth where practical
- Re-export from `packages/shared/src/index.ts`

### Slice 5 — Upstream merge

- Merge `upstream/master` into `production`
- Resolve ~8 conflict regions (per merge-tree simulation); focus on heartbeat, issues, access, shared index

---

## Explicit non-goals

- Microservice split for Conference Room
- New global event bus
- Re-implementing Phase A via a different mechanism
- ConferenceSessionController (separate P2 plan)

---

## Verification

- [x] Agent CEO can assign in simple mode (upstream behavior restored — `authorization-service.test.ts`)
- [ ] Conference Room Accept still creates/wakes issues including `existingIssueIdentifier` (manual smoke)
- [x] CR wake/issue-done logic extracted to hooks (`features/conference-room/`, `lifecycle-hooks/`)
- [x] Targeted server tests pass (`authorization-service`, `issue-terminal-hooks`, `issue-completed-hook`)
- [ ] Simulated merge with `upstream/master` completes without CR logic conflicts in core files (Slice 5)

---

## References

- Audit conversation: production vs upstream `master` (2026-07-07)
- Phase A commit: `e5cac3e70` — revert target
- CEO operating model: `doc/plans/2026-07-05-ceo-operating-model.md` — Phase A section superseded for authz; room Accept model retained
