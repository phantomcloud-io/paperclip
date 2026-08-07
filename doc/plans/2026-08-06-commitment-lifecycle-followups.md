# Commitment lifecycle: tracked follow-ups after PR #230

**Written:** 2026-08-06. Parent diagnosis: [`2026-08-06-execution-integrity-diagnosis.md`](./2026-08-06-execution-integrity-diagnosis.md). Merge of PR #230 is HELD.

PR #230 makes Proxy's words honest at the moment they are spoken, and makes a delegated run's terminal state honest on the issue. It does not yet make the full loop honest. These are the tracked gaps, in priority order.

## P1 · Question-phrased structural asks still lose the card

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

## P1 · The completion half of the contract does not exist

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
