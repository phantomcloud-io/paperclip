# CommitmentRecord: tying Proxy's words to the work they create

**Status:** design brief, zero implementation. Founder-directed 2026-08-06. Parent: [`2026-08-06-commitment-lifecycle-followups.md`](./2026-08-06-commitment-lifecycle-followups.md), [`2026-08-06-execution-integrity-diagnosis.md`](./2026-08-06-execution-integrity-diagnosis.md).

**The umbrella is NOT complete.** PR #230 and PR #234 close two specific branches of it. What remains is the generic model, and it is the part that makes the rule hold for every kind of promise instead of the two that happened to get lanes.

## What is done, and what that leaves

| Half | State |
|---|---|
| Promise side, structural work ("I'll create that project") | Done. The card is the record; the lint counts turns that promise without one. |
| Promise side, deferral ("I'll look into that") | Partly. The owned-work job is the record when the host enqueues one, and the lint counts the residual it does not. Nothing links the job back to the sentence that promised it. |
| Completion side, delegated runs | Done in #234, for phantom-routed runs finalized by 5A only. |
| Completion side, everything else | **Missing.** An accepted card, an owned-work investigation, a dispatched issue: none of them can report back to the conversation that created them. |

So today Proxy can say "I'll look into that", the platform can genuinely do it, and the founder will still never hear the answer unless they go looking. The words and the work exist; the thread between them does not.

## The model

One record, written at the moment a commitment is made, linking three things that already exist independently:

```
CommitmentRecord
  id
  companyId
  promisedInRoomId, promisedInMessageId     the sentence
  promisedToUserId                          who is owed the answer
  kind          structural | investigation | delegated_work | knowledge_capture
  state         awaiting_accept | tracked | done | blocked | cannot
  workRef       { type: issue | owned_work_job | project | recommendation, id }
  openedAt, resolvedAt, resolution
```

Three rules make it load-bearing rather than decorative:

1. **Every promise-shaped turn either writes a record or is a defect.** That is the lint's current job, promoted from observation to invariant once the base rate is known.
2. **Terminal transitions of `workRef` resolve the record.** The state machine drives it. Proxy is never asked to remember, because a model that remembers is a model that can forget.
3. **Resolution wakes Proxy toward `promisedToUserId`**, and Proxy reports in the room where the promise was made.

## Delivery is a delivery contract, not a DB write

Founder rule, 2026-08-06, learned the hard way in #234: writing a row is not telling anyone.

The first version of the delegated-run notice created a correct, scoped, idempotent `issue_thread_interactions` row and delivered nothing, because push rides the plugin event behind `issue.thread_interaction_created` and the interaction service never publishes it. The test asserted the row's `notificationCategory` column, which on that path drives nothing: `planPushMessages` reads the category off the event payload. A green test proved the wrong thing.

**Standing rule for this workstream: any change claiming to notify a human must be proven at the actual delivery seam.** Subscribe to the event, or assert the emitted payload, or drive the push planner. A row assertion is not evidence, and neither is a service call that looks like it should publish. This applies to every consumer added under this design.

## Where it plugs in

- The seam that already knows a promise was made: `conference-room-commitment-lint.ts` (it computes exactly the promise/backing pair the record needs).
- The seams that already know work was created: the accept path (`organization-change-from-recommendation.ts`, issue creation), `applyOwnedWorkInvestigationEnqueue`, dispatch.
- The seam that already knows work finished: run finalization in `heartbeat.ts`, the owned-work completion writer, the accept handlers.
- The delivery primitive: `issue_thread_interactions` plus its activity/plugin-event path, which is the only route to the device today.

None of these need new orchestration; they need one shared record and one resolver.

## Open product decisions, not engineering calls

1. **The interaction vocabulary has no outcome-report kind.** All four kinds (`suggest_tasks`, `ask_user_questions`, `request_confirmation`, `request_checkbox_confirmation`) are asks. #234 uses `request_confirmation` to mean "review this finished work", which is a stretch. A `report_outcome` kind with its own notification category is probably the honest modeling, and it is a schema plus mobile change.
2. **Room-scoped delivery.** A promise made in a room should probably resolve in that room, not only on an issue. Today the only notifying primitive is issue-scoped.
3. **Quiet hours and batching.** A record per promise makes it easy to generate too many notifications. Resolution should probably batch.
4. **Retention.** How long a resolved record is kept, and whether it is Person-Private like the user model.

## Non-goals

No new orchestration system. No autonomous execution. The record observes and links what the existing primitives already do; it never creates work on its own.

## Wired proof

The proof is the founder's original failure, run to completion without anyone going looking:

1. Ask Proxy for something it must route. It emits a card and a record is written in `awaiting_accept`.
2. Accept. The record moves to `tracked` with the real `workRef`.
3. The work reaches terminal state.
4. **Proxy reports the outcome unprompted, in the room where the promise was made**, and the report cites the record id.
5. Repeat for an investigation ("I'll look into that") and for a delegated run, so all three kinds prove the same loop.

Step 4 is the whole deliverable. Steps 1 to 3 mostly exist.
