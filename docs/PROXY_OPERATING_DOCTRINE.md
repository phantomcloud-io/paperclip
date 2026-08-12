# Proxy Operating Doctrine

> **LLMs decide; state machines execute; receipts prove; projections present.**
>
> **If the system cannot prove an operational claim from durable state, that claim must not be spoken.**

This document is the load-bearing doctrine behind Proxy. It exists because this
week nearly every Proxy failure reduced to a single root cause: **the LLM was
allowed to own operational truth** — whether a task exists, whether it is done,
whether it was reopened, whether a worker finished, how many approvals are
waiting — when only durable state should own it. The model narrated reality
instead of reading it, and its narration was confidently wrong.

The doctrine is not aspirational. It is enforced, permanently, by the
**Scenario Contract Suite** (`server/src/__tests__/scenario-contract/`), whose
cases are the actual phrases the founder speaks and whose assertions are durable
outcomes — never wording.

---

## The four roles

Every Proxy turn decomposes into four roles with strict, non-overlapping
authority. Confusing them is the bug.

### 1. LLMs decide

The model's job is **judgment under ambiguity**: interpret the founder's intent,
choose an assignee, decide whether a request is a delegation, a question, a
continuation, or small talk. That is all.

The model's output is a **proposal, never a fact**. It may say "this should go to
engineering"; it may not say "this is now assigned to engineering." The moment
the model's prose asserts something operational, that prose is discarded and the
deterministic path speaks instead (see §"The discard rule").

### 2. State machines execute

Durable state transitions are owned by deterministic services, never by the
model. Creating an issue, resuming work, reassigning an executor, transitioning
a review to done, waking a worker, arming an approval — each is a state-machine
transition with defined legal moves, compare-and-set concurrency, and a single
owner. The model can request a transition; it cannot perform one and it cannot
report that one happened.

Examples in the codebase: `commitment-resume.ts` (resume/rerun),
`commitment-records.ts` (the completion/delivery state machines),
`issue-thread-interactions.ts` (review → done / needs-more-work).

### 3. Receipts prove

Every durable action leaves a **receipt**: a row, an evidence ref, or a piece of
message metadata written the same turn (`delegationReceipt`, `resumeReceipt`,
`briefingAnswerReceipt`, a commitment `CommitmentEvidenceRef`, a resolved
interaction row). A receipt is the proof that a state machine — not the model —
authored the turn's operational content.

Receipts carry **trust tiers**. `verified_result` is a platform-observed fact.
`unverified_worker_claim` is what a worker *reported* — spoken as "reported, not
yet verified," never asserted. A claim without a receipt of an adequate tier is
not speakable.

### 4. Projections present

What the founder hears is a **projection of durable state** — a chief-of-staff
rendering of the receipts — not the model's free text. "What happened?" is
answered from the record's evidence; "what's the status of VAN-241?" is answered
from the store; the session-open briefing is rendered from the commitment record.
The projection may be phrased by the model, but its **content is sourced from
durable state**.

---

## The core invariant

> **Every spoken operational claim in a turn must be backed by a durable record
> produced that turn.**

An *operational claim* is prose that asserts an operational fact about the work
object: that something finished / is done / already done, was reopened / resumed
/ rerun / re-dispatched, was created / filed, was reassigned, or a **count** of
durable things ("3 approvals"). A question, a promise ("I'll look into it"), or
small talk asserts no operational fact and needs no backing.

The turn is illegitimate iff it **speaks an operational claim with nothing
durable behind the words**. This is the exact failure the doctrine outlaws —
"it's already done," "I reopened it," "you have N approvals" — spoken by a model
that never checked, or in defiance of a state machine that said otherwise.

This invariant is implemented as a reusable assertion,
`assertNoUnbackedOperationalClaims`, and is itself under test (a guardrail that
cannot fail is worthless).

---

## The discard rule

When a deterministic path recognizes the turn (a delegation, a continuation, an
explicit-ID rerun, a status query, a briefing question, a review disposition),
**the model's prose is discarded** and replaced with prose rendered from the
durable outcome. The model may have improvised card theater ("here's the task
recommendation, please accept") or a false completion; none of it survives. The
receipt on the reply proves which path spoke.

Corollary — **delegation dominance**: once a turn is recognized as delegation,
Proxy self-execution is prohibited for that turn. It must either materialize a
governed card to a real active worker or explicitly surface the one unresolved
decision. It must never quietly open a Proxy-owned self-investigation and narrate
it as progress. ("Have engineering look into X" creates *zero* self-investigation
rows.)

---

## What must never be spoken

- **A completion** ("done," "finished," "shipped") without trusted delivery
  evidence on the record. Founder ruling: acceptance *authorizes* a transition;
  it does not *manufacture* completion. Absent verified delivery, the review is
  recorded and the task stays open — honestly.
- **A reopen / resume / rerun** without the existing work actually advancing
  (status changed, executor re-engaged, wake queued) — and never as a *duplicate*
  of the existing work.
- **A count** ("N approvals / tasks / issues") not read from durable rows that
  same turn.
- **A background-lookup fallback** ("I couldn't start a look-up") in place of a
  durable status. If the store can answer, it answers; if it cannot, Proxy says
  so honestly from the record — it does not invent machinery.
- **A backend name.** Proxy never surfaces the name of the system it talks to in
  any user-facing string (see `AGENTS.md`). Infrastructure is invisible.

---

## How the doctrine is enforced

The **Scenario Contract Suite** (`server/src/__tests__/scenario-contract/`) is a
permanent, language-level acceptance suite. Its cases are the founder's real
phrases, driven through the **real** conference-rooms route and services against
**real** embedded-Postgres rows (only the model transports are faked). Every case
asserts a durable outcome:

| Founder phrase | Durable contract asserted |
| --- | --- |
| "have the engineering team look into X" | exactly one governed card to a real active worker; a commitment record; **zero** self-investigation rows |
| "yes continue" | the existing issue advances (no duplicate); the last real worker is woken; the session closes |
| "what happened" | answered from the record's receipts; nothing minted; the session closes |
| "what's the status of VAN-241" | answered from durable records; **never** a background-lookup fallback |
| "rerun VAN-241" | explicit-ID resume of the existing issue; no card, no duplicate; the session closes |
| clarify → "Yes, that's correct" / "Yes, the thing about …" / "Yeah, rerun that." | resume the clarified issue (incl. one metadata-less re-ask); **never** the background-lookup gap string |
| "reviewed" (with verified delivery) | the task transitions to done; the disposition is durably recorded |
| "needs more work" | the task is re-dispatched to its executor; the disposition is durably recorded |

Cases that depend on in-flight work are kept as **pending** (never deleted), so
the contract is visible and turns green the moment the lane lands:

- **Ambiguous-ID** ("rerun van 2 for 1" → "Did you mean VAN-241?" → "Yes"):
  Proxy must ask and mutate nothing until confirmed.
- **Review → done → upward propagation**: reviewing the last child to done must
  roll the parent up via a durable transition, never by narration.

The suite never asserts on wording. Wording is the model's; **durable state is
the contract.**
