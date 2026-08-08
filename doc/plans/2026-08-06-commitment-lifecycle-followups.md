# Commitment lifecycle: tracked follow-ups after PR #230

> **Status 2026-08-06:** the two P1 items below are BUILT and reviewed ([PR #234](https://github.com/PhantomOrganization/paperclip/pull/234), stacked on [#230](https://github.com/PhantomOrganization/paperclip/pull/230), both merge HELD). Sections retained as the design record and acceptance criteria.
>
> **The generic commitment umbrella is NOT complete, and must not be described as complete.** #230 and #234 close two specific branches of it. The remaining work is a first-class record linking a conversational promise to the durable work it creates, specified in [`2026-08-06-commitment-record-design.md`](./2026-08-06-commitment-record-design.md). Until that ships, a promise like "I'll look into that" still cannot report back, and Proxy's words are only conditionally backed.

**Written:** 2026-08-06. Parent diagnosis: [`2026-08-06-execution-integrity-diagnosis.md`](./2026-08-06-execution-integrity-diagnosis.md). Merge of PR #230 is HELD.

PR #230 makes Proxy's words honest at the moment they are spoken, and makes a delegated run's terminal state honest on the issue. It does not yet make the full loop honest. These are the tracked gaps, in priority order.

## P1 · Question-phrased structural asks still lose the card (BUILT)

**The product must not require imperative wording to be capable of acting.**

The suppression fix forces the investigation gate from `treatAsInvestigation` instead of `source`, which unblocks imperative asks ("Create a project called Phantom Agent."). It defers to the gate's own `isInvestigationIntent`, and that predicate treats a question sentence as discovery (`conference-room-investigation-gate.ts:307-314`, `hasQuestionSentence`). So a structural ask phrased as a question can still be classified as investigation and still lose its `organization_change` card.

Verified against the real predicate: "Can you create a phantom agent project?" returns `false` today only because `hasProduceRequest` catches the "can you + create" form first (`:293`). That is a narrow escape, not a designed answer. Forms like "Where should the Phantom Agent project live?" have no produce-request shape and remain at risk.

The fix is not a bigger regex. The structured `%%RESPONSIBILITY%%` block already carries the model's own classification, and the legacy heuristic exists only as a bridge until emission is reliable (the LEGACY EXIT comments throughout the gate say so). The work is to retire the heuristic for turns that carry a valid block, so classification comes from one place.

**Acceptance, all four phrasings, none may produce an unbacked promise:**

1. "Create a project called Phantom Agent."
2. "Can you create a project called Phantom Agent?"
3. "I want a new Phantom Agent project."
4. "Set up a project for Phantom Agent."

Each must end in a rendered `organization_change` card, or an explicit cannot-do statement. Never "I'll create it" with nothing behind it.

## P1 · The completion half of the contract (FIRST SLICE BUILT)

PR #230 covers `promise -> record`. It does not cover `execution -> completion signal`. Today, when a delegated run finishes, the 5A finalizer posts an issue comment and moves the issue to `in_review` owned by the responsible human. **Neither of those notifies anyone.** `issuesSvc.addComment` has no notification path; the primitive that does is `issue_thread_interactions`, which carries `notificationCategory` (`services/issue-thread-interactions.ts:196,1251-1266`) and is what the mobile app surfaces.

So the founder still has to go looking. The intended shape is that Proxy comes back:

> "The Phantom Agent project has been created."
> "I finished looking into that. Here is what I found."
> "Engineering finished the investigation; I need your decision on one thing."

Design constraint that matters: the completion signal must be driven by the actual Paperclip/Phantom state transition, never by the model remembering it promised something. The state machine wakes Proxy; Proxy does not self-schedule.

Scope for its own lane:
- one commitment record linking a chat turn to the durable work it created (card accept, owned-work job, dispatched issue), so the loop has an identity to close;
- terminal transitions of that work raise a notifying interaction addressed to the promisee;
- Proxy's next turn, or a push, reports the outcome and cites the record;
- the five outcome states (done / awaiting-accept / tracked / blocked / cannot) become observable per commitment, not just asserted in the persona.

This subsumes the existing `proposed_work` notification class rather than adding a parallel one.

## P2 · Observability lint should become a real metric

The lint added in PR #230 is log-only by instruction and now counts two promise classes (`execution`, `deferral`). Once the base rate is known, the natural next steps are a rate metric per surface and, only if the rate is low and the false-positive rate is near zero, a soft product intervention. Do not enforce before observing.

## Out of scope here, tracked separately

Cancel propagation to Phantom, `external_run_id` backfill, the silence watchdog blind spot, and restart orphan recovery. Recorded in the parent diagnosis page.

## Hosted acceptance proof for PR #230, after merge

Run in this order, on a disposable project, and clean up afterwards.

**A. The founder failure, reproduced.** For each of the four phrasings above: Proxy emits a rendered `organization_change` card or an explicit cannot. It never emits an unbacked future-tense promise. Accept the card. Verify the real project record exists, and that the recommendation shows `accepted` with its receipt.

**B. Deferral class.** Ask a recall question with no recorded answer. Proxy must either answer, or the platform must open an owned-work job for the turn.

Read the counter correctly. `applyOwnedWorkInvestigationEnqueue` runs BEFORE the lint and either enqueues a job (setting the action record) or rewrites the reply to `INVESTIGATION_ENQUEUE_GAP_STRING`. Independent review measured that 4 of the 8 canonical deferral phrasings never reach the lint at all. So a `promiseClass: "deferral"` flag does not mean "every deferral promise"; it means **the residual the owned-work path did not already own**: a promise the host failed to back. Zero deferral flags is the expected healthy state, and a non-zero count is a signal about the host's enqueue path, not about the model's wording.

Measured precision on the reachable set at review time: 17 flagged of 41 reachable replies, 2 false positives (88%).

**C. 5A finalizer.** Dispatch a real bounded task to a phantom-routed agent. On terminal success with no self-report: the run summary appears as an issue comment, the issue reaches `in_review` owned by the responsible human, and the agent assignee is cleared. Confirm no liveness recovery issue fires against it (`in_review_without_action_path` must not appear). Then force a terminal failure and confirm the run summary comment still posts.

**D. Blast radius the fix opens (add to the script).** Unblocking cards on responsibility turns also makes PR #226's post-affirmation auto-accept reachable on turns where the card was previously destroyed. Consent still comes from the human's affirmative to a prior prose offer, so this is that feature working as designed, but it is untested in combination. Exercise it once: a prose offer, a verbal "yes", and confirm exactly one accept with a rendered card behind it.

**E. Known inert surface.** The `facilitator_handoff` lint counter can never emit: `runFacilitatorHandoffStream` has had no production caller since `00907bd2a`. Do not read its absence as health.

**Sequencing:** merge behind the User Model proof window. PR #230 changes Proxy conversation behavior on deploy, so it must not land while a persona or User Model experiment is running on production: it would contaminate the result. Finish that proof first, then merge, then run this script.

---

## What was built, 2026-08-06 (branch `fix/execution-integrity-p1`)

**Question-phrased asks.** The gate's input became a tri-state, matching the semantic the owned-work enqueue already used (`owned-work-investigation.ts`: `treatAsInvestigation !== false && isInvestigationIntent(...)`):

- `true`: the structured block says investigation, gate applies.
- `false`: the block says it is not, and the block is authority, so the legacy heuristic is NOT consulted.
- `undefined`: no valid block, fall back to the legacy heuristic bridge.

Measured effect: of the five phrasings in the acceptance list, four already survived only because `hasProduceRequest` catches the "can you + create" shape first. The pure question form, "Where should the Phantom Agent project live?", was the one that lost its card, and it is the one this fixes. That is now a committed route-level test, and it fails without the change.

**No tradeoff, after independent review corrected the design.** The first version keyed the WHOLE gate on the structured block, and the review proved that wrong in both directions. The risk I had documented (a model falsely claiming `answered: true` and then writing "I'll create a task to follow up") is unreachable: `reconcileKnowledgeRetrievalResponsibility` flips those flags when a task offer is present, so the gate still runs. The real blast radius was different and worse: reconcile only ever touches `knowledge_retrieval`, so the four other kinds were unprotected, and route-level probes showed `general` and `capability_gap` turns re-admitting soft helpdesk deferral ("I don't have the specifics. Would you like me to proceed?") that the gate used to strip. `general` is the kind a model defaults to.

The gate is now split along its two real effects. Task-theater prose stripping keeps its original trigger, so no protection is traded away. Only the recommendation drop respects the structured block, because destroying a legitimate card is the failure that made the structural path unreachable. There is nothing here for the founder to veto.

**Completion loop, first slice.** When 5A finalizes a delegated run for human review it now raises a `request_confirmation` issue-thread interaction addressed to the human (idempotent per source run, `sourceRunId` set, best effort so a notification failure cannot undo the recorded disposition). That is the primitive that carries `notificationCategory` (`action_confirmation`, derived server-side from kind) and reaches the app, so the founder is told rather than having to go looking.

**What this slice does NOT do, and the open product questions:**

- The interaction vocabulary has no outcome-report kind: all four kinds (`suggest_tasks`, `ask_user_questions`, `request_confirmation`, `request_checkbox_confirmation`) are asks. `request_confirmation` is being used to mean "review this finished work". A dedicated `report_outcome` kind with its own notification category may be the honest modeling, and that is a schema plus mobile decision, not an engineering call.
- Reject semantics are undefined. "Needs more work" currently records a rejection with a reason and nothing else consumes it. It should probably reopen the issue and re-dispatch, which is its own lane.
- This covers only the delegated-run branch of the lifecycle. Chat-turn commitments (an accepted card, an owned-work job) still have no commitment record tying the promise to the work, so they cannot report back. That record is the remaining piece of the generic design in the section above.

---

## Standing rules and open follow-ups (founder-directed 2026-08-06)

### Delivery is a delivery contract, not a DB-write contract

Any change claiming to notify a human must be proven at the **actual delivery seam**: subscribe to the emitted event, assert the event payload, or drive the push planner. A row assertion is not evidence.

This is not theoretical. The first version of the delegated-run notice wrote a correct, scoped, idempotent interaction row and delivered nothing, because push rides the plugin event behind `issue.thread_interaction_created` and the interaction service never publishes it; and the test asserted the row's `notificationCategory` column, which on that path drives nothing (`planPushMessages` reads the category off the event payload). The test was green and proved the wrong thing. Independent review caught it only on a re-read of its own earlier PASS, and confirmed the fix by wiring a real `PluginEventBus` and capturing the emitted event.

Applies to every consumer added under the CommitmentRecord design.

### Open follow-up: the orphaned "Needs more work" reason

Rejecting the delegated-run review notice records a rejection reason and **nothing consumes it**. Review confirmed the issue correctly stays `in_review` and human-owned, so it is inert rather than harmful, and it ships behind a held merge on that basis.

It stays an explicit open follow-up until a consumer is defined. The obvious candidate is reopening the issue and re-dispatching with the reason as context, which is its own lane. Do not quietly treat the current behavior as the intended design.

### Merge sequencing (founder-directed)

1. Both #230 and #234 stay **merge HELD** until the User Model / persona experiment on production is finished. #230 changes Proxy conversation behavior on deploy and would contaminate that result.
2. Merge **#230 first**, then deploy-verify at host level (image SHA via SSM, health, boot log).
3. Retarget **#234 to `main`**, rerun CI and an independent review as needed for the retargeted diff, then merge.
4. Run the hosted acceptance script above after both are deployed.

**The final proof is product behavior, not a driven API loop (founder, 2026-08-06).** Tell Proxy something that makes it say "I'll look into that", then walk away and do not check on it. The delegated work finishes. Proxy comes back to you on its own. That moment is when this architecture becomes visible as a product, and it is the honest pass condition.

Be precise about what that proof can assert today. The delegated-run branch of it works after #234. The "I'll look into that" branch does **not** close yet: an owned-work investigation has no path back to the conversation that promised it, which is exactly what the CommitmentRecord design exists to build. Until that ships, run this proof against a delegated run, and record the investigation variant as expected-to-fail rather than reporting a pass.

### Out of scope for these PRs: heartbeat teardown CI debt

Tracked separately in [`2026-08-06-heartbeat-teardown-ci-debt.md`](./2026-08-06-heartbeat-teardown-ci-debt.md). Do not fix it inside #230 or #234.
