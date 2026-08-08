# Execution integrity: why Proxy promised to create a project and nothing happened

**Written:** 2026-08-06, against verified repo state. Base `origin/main` = `022637032`. Deployed image at time of writing = `phantomagent.azurecr.io/paperclip:3660571bb` (SSM `docker ps` on `i-0084b5e08bf294cf5`), which is behind main but carries byte-identical gate logic at the same line numbers, so the incident reproduces against what actually ran.

**Scope:** the chat-side execution path only. The delegated-run finalizer (founder decision 5 = 5A) is a separate component in the same branch.

## Symptom

The founder asked Proxy to create a project. Proxy replied (real hosted text, captured by the P2b lane):

> "Absolutely, Benjamin. I'll create the new project titled \"Phantom Agent\" and ensure we approach it with the mindset of treating it like a standalone company. I'll proceed to create the project with this framework in mind. Please hold on for a moment."

No project was created. No recommendation card was rendered. Nothing was tracked. The turn produced a promise and no execution record of any kind.

## The chain

The facilitator is tool-less by design. Its only structural path to real work is an `organization_change` recommendation card that the human accepts, which routes to `organization-change-from-recommendation.ts`. That path works. The defect is that the card is destroyed before the human can ever see it.

1. `services/conference-room-facilitator-stream.ts:426,431` makes the structured responsibility block **mandatory on every reply**: "Structured responsibility (required on every reply)" and "Every reply MUST include this block."
2. `:434` directs the model to classify project-structure work as `organization_judgment`, "pair with organization_change (create, rename, or archive) when appropriate", and `:329-337` gives the exact `organization_change` / `create_project` grammar. So a compliant reply to this ask carries a valid responsibility block **and** an `organization_change` recommendation.
3. `services/conference-room-responsibility-policy.ts:269-277` resolves that block. For any non-`knowledge_retrieval` kind it returns `{ treatAsInvestigation: false, source: "responsibility" }`. The policy is explicit: **this is not an investigation turn.**
4. `routes/conference-rooms.ts:1057-1060` then computes the gate input from `source` **alone**, discarding `treatAsInvestigation`:

   ```ts
   forceInvestigation:
     investigationResolution.source === "responsibility" ||
     investigationResolution.source === "synthesized_default" ||
     investigationResolution.source === "theater_rescue",
   ```

   `source === "responsibility"` is true whenever a valid block exists, including every `treatAsInvestigation: false` case. The same expression is duplicated at `services/conference-room-facilitator-handoff.ts:303-306`.
5. `services/conference-room-investigation-gate.ts:358` accepts `forceInvestigation` as a bypass of the legacy intent check, and `:337-346` `shouldDropRecommendationForInvestigation` then drops the card. Its branches cover the **entire** `RoomRecommendationKind` vocabulary (`packages/shared/src/conference-room-recommendations.ts:6-13`): `isExecutionRecommendation` catches `task`, `staff_team`, and `undefined`; the next two branches catch `organization_change`, `knowledge_update`, `brainstorm_summary`. The `return false` at `:345` is unreachable.

Net: on any turn where the model obeys the mandatory-block instruction, **every recommendation of every kind is destroyed**, and the only structural path Proxy has is unreachable.

## Evidence

Probed against the real founder text and the real parsers (temporary probe, not committed):

| Probe | Result |
|---|---|
| `isInvestigationIntent(founder 16:39 text)` | `false` |
| `isInvestigationIntent("Can you create a phantom agent project?")` | `false` |
| Gate with `forceInvestigation: false` | card **survives** |
| Gate with `forceInvestigation: true`, kinds `task` / `staff_team` / `knowledge_update` / `brainstorm_summary` / `organization_change` / `undefined` | **all six dropped** |
| Compliant reply: valid `organization_judgment` block + valid `organization_change` card | block `blockValid: true`; card parses clean; resolution `{ treatAsInvestigation: false, source: "responsibility" }`; **card after gate = `null`** |
| `stripTaskTheaterProse(real assistant text)` | **unchanged** |

The last row matters: the theater regexes at `:100-157` target "create a task", not "create the project", so the promise prose passes through intact while the card behind it is deleted. The founder receives maximum confidence and zero mechanism.

## Was a recommendation generated and suppressed, or never generated?

Honestly: **not determinable from retained evidence**, and that is itself the second defect.

The fork is sharp and proven. With no valid responsibility block, `source` resolves to `"none"` for this exact founder text (`treatAsInvestigation: false`, no `theater_rescue`), `forceInvestigation` is false, and the card survives to render. So one of two things happened:

- (a) the model emitted the mandatory block **and** a card, and the card was deterministically destroyed at `conference-rooms.ts:1057`; or
- (b) the model emitted no card at all and the promise was pure prose.

Neither the raw model output nor the resolved responsibility classification is persisted. `conference-rooms.ts:1107` passes `responsibility` only into the owned-work enqueue; it never reaches message metadata, and there is no log line recording that a recommendation was dropped. A read-only hosted DB query would only confirm the message carries no `metadata.recommendation`, which is true under both branches. (Two attempts to run that query via SSM were blocked by this environment's permission classifier; not worked around.)

Both branches require the same fix, and (a) is the more likely given the block is mandatory and the prompt explicitly pairs `organization_judgment` with `organization_change`. But the correct engineering conclusion is that **the system cannot currently tell you which happened**, and that gap is what the observability lint closes.

## Fix

1. **Suppression (minimal).** Force the investigation gate from the classification, not from its provenance: replace the three-way `source` test with `forceInvestigation: investigationResolution.treatAsInvestigation` at both call sites. This is provably equivalent on every path except the defect: `synthesized_default` and `theater_rescue` only ever resolve with `treatAsInvestigation: true`; `legacy_heuristic` and `none` reach the gate's own `isInvestigationIntent(humanText)` with the same input and the same verdict. Only `source === "responsibility"` with `treatAsInvestigation: false` changes behavior, which is exactly the case the policy already labels "not an investigation".
2. **Honest-commitment rule** in the facilitator prompt assets: Proxy never states future-tense execution unless the same turn emits a recommendation card, an execution record, or an explicit cannot-do statement. Every promise resolves to done, tracked, awaiting-accept, or cannot.
3. **Observability lint, log-only:** flag assistant turns carrying execution-promise language with no card and no action record in that turn. Observe first, never block.

## Residual risk

- **Product tradeoff, founder veto:** after the fix, cards survive on `produce_work`, `organization_judgment`, `capability_gap`, and `general` turns. Investigation turns still strip cards, so recall questions keep their quiet-competence behavior. If suppression during **all** responsibility turns was intended, this fix is wrong and should be vetoed at the PR.
- **Prose theater is untouched.** `stripTaskTheaterProse` still does not recognize project-creation promises. The lint observes this but does not rewrite it. A model that promises without emitting a card still misleads; only the lint will surface it.
- **The lint is log-only by instruction.** It changes nothing a user sees, and will under-report if promise phrasing drifts away from its patterns.
- **No classification receipt.** Even after this change, the responsibility classification and any card drop are not persisted per message. The lint logs the symptom, not the decision. A per-turn execution receipt is the durable fix and is not in this branch.
- **Deploy lag.** Production trails main; the fix is inert until merged and deployed, and merge is held behind the User Model proof window.

---

## Delegated-run terminal finalizer (founder decision 5 = 5A)

Same failure family, other end of the loop: a delegated run reaches a terminal state and the issue never moves. S2.5 traced the cause: success finalization clears execution-lock columns only, so correctness depended on the agent self-reporting mid-run, and phantom-routed executors did not receive the runtime env/skills to do that. The existing corrective path (`recovery/successful-run-handoff.ts`) enqueues a wake asking **the agent** to set a disposition, which is precisely the actor that cannot answer.

5A moves finalization to the Paperclip side, in `services/recovery/delegated-run-finalizer.ts` (pure decision) plus wiring in `services/heartbeat.ts`.

**Where the success half runs matters more than what it does.** It sits inside `handleSuccessfulRunHandoff`, at the exact point where `decideSuccessfulRunHandoff` returns `enqueue`. That means every one of that decision's guards has already passed (active execution path, queued wake, pending interaction or approval, explicit blocker, open recovery issue, pause hold, routine continuation, budget block, agent invokability, productive progress). 5A only redirects the action from a futile agent wake to a human; it never decides whether the issue may be touched. An earlier revision of this branch ran the finalizer in the terminal block ahead of that function and thereby bypassed all of those guards while taking a stronger action (a real status write). The independent review caught it as a blocker, and it was rebuilt.

- **Terminal SUCCESS with no self-report**: post the run summary on the issue, then move the issue to `in_review` and hand ownership to the responsible human. The comment must land first; if nothing can be posted, the transition is skipped rather than moving the issue in silence.
- **The reviewer path is real.** `in_review` with an agent assignee and no user owner is exactly `in_review_without_action_path` in `recovery/issue-graph-liveness.ts:461-474`, which would launder a stalled `in_progress` issue into a stalled `in_review` issue and spawn a liveness recovery issue. So the finalizer assigns the responsible human, and because the single-assignee invariant forbids holding both, the agent assignee is cleared. The human must hold an active company membership (`isAssignableUser`); if no assignable human exists, the finalizer fails closed and falls back to the existing corrective wake rather than manufacturing a review state with no reviewer.
- **FAILURE or CANCEL**: post the run-summary comment. Previously only success produced one, so terminal failures were invisible on the issue. This never changes issue status.
- **Transient vs terminal classification**: phantom failures carried no error family, so the existing transient-retry contract never matched and they never retried. `classifyPhantomFailure` maps known infrastructure and upstream-capacity failures to a retry and defaults everything unknown to terminal so nothing loops. Only a retry that was actually **scheduled** suppresses the failure comment: an exhausted or unschedulable retry still gets reported, because that is the moment the run becomes permanently terminal.
- The whole branch is wrapped so a finalizer failure can never break run finalization; it falls back to the pre-existing corrective wake.

Proven end to end (real heartbeat service, real issues service, embedded postgres, adapter mocked as a dependency): with the wiring disabled, an unreported successful phantom run leaves the issue at `in_progress` and a terminal failure posts zero comments; with it enabled, the issue reaches `in_review` owned by the responsible human with a summary comment. Negatives covered: no assignable human means no transition, and a non-phantom run is left entirely to the existing paths.

### Documented gaps, deliberately not fixed here

These are recorded, not addressed. Each needs its own lane and its own proof:

| Gap | Why it is out of scope here |
|---|---|
| Cancel never propagates to Phantom (Nest keeps running and billing) | Requires a Phantom-side API call and its own failure semantics; 5A only makes the Paperclip-side record honest. |
| `heartbeat_runs.external_run_id` is read but never written | Backfill plus a write path at submit time; unrelated to terminal handling. |
| Silence watchdog blind to stuck Phantom runs (the 3s poll log keeps `lastOutputAt` fresh) | Needs a liveness signal distinct from log output; a detection change, not a finalization change. |
| Server restart orphans in-flight Phantom runs as `process_lost` with no retry | Restart recovery owns run adoption; `process_lost` is classified transient here, but adoption itself is unbuilt. |
