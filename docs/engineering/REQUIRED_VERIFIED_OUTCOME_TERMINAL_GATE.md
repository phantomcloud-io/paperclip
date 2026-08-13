# Required verified-outcome terminal success gate

## Product model (locked)

```text
Task declares the outcome(s) it requires in structured form.
  → Phantom verifies whatever external state is relevant.
  → Paperclip decides whether the returned evidence satisfies the task’s completion policy.
```

Three owners, one bus:

| Owner | Owns | Does not own |
|-------|------|----------------|
| **Task / Paperclip** | Structured completion policy (`requireAnyOf` kinds, future multi-outcome) | Executing the action or inventing evidence |
| **Phantom** | Verifying external state; emitting `VerifiedOutcomeEvidenceRow` facts | Interpreting whether the task is “done” |
| **Paperclip lifecycle** | Terminal success demotion + Done/approve against policy | Vendor CLI exit codes as truth |

Not: “no Git remote publish → failed.”  
Git / `repository_pushed` is today’s **specialization** of this model (VAN-241).

## Structured declaration (run context)

Key: `paperclipRequiredVerifiedOutcomes`

```json
{ "version": 1, "requireAnyOf": ["repository_pushed"] }
```

- Attached at dispatch when the task’s completion policy is known.
- Coding specialization today: attaching a `RepositoryDeliverySpec` also attaches
  `CODING_COMPLETION_POLICY`. Delivery spec = materialization *how*; this key =
  required outcomes *what*.
- Terminal gate reads **this policy first**, then specialized evidence producers.

## Layers

| Layer | Module | Role |
|-------|--------|------|
| Policy attach | `attachRequiredVerifiedOutcomesPolicy` | Task declaration on the run |
| Evidence (coding) | `evaluateRepositoryDeliveryReceipt` → VerifiedOutcome rows | Phantom-observed repo facts |
| Terminal gate | `applyRequiredVerifiedOutcomeSuccessGate` | Demote `succeeded` when policy unmet |
| Done / approve | `evidenceSatisfiesVerifiedOutcomePolicy` | Founder Done still requires trusted evidence |

## Coding specialization (VAN-241)

- Policy: `CODING_COMPLETION_POLICY` → require `repository_pushed`.
- Evidence producer: repository delivery receipt.
- Lane errorCodes for recovery UX: `repository_delivery_uncommitted`,
  `repository_delivery_not_pushed`, `repository_delivery_incomplete`.

Standing production fixtures:

- `van241-uncommitted-delivery-production-fixture.test.ts` (a12d9dc9)
- `van241-committed-not-pushed-production-fixture.test.ts` (c61b9fe3)

Generic non-code proof: `required-verified-outcome-gate.test.ts` (`message_sent` policy).

## What not to build

- Part 4d-email / Part 4e-calendar terminal forks
- Inferring completion solely from “a delivery spec exists” without a structured policy
- Making repository delivery the universal success model
- Weakening the Done / approve gate to paper over missing verification

## Next (issue-level declaration)

Persist the same structured policy on the issue/task record so non-coding work
declares `requireAnyOf` without borrowing `RepositoryDeliverySpec`. Run-context
attachment remains the execution-time carrier.
