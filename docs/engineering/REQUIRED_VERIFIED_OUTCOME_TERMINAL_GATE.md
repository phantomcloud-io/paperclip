# Required verified-outcome terminal success gate

## Invariant (agnostic)

> If a task declares a required verified outcome, execution cannot report
> successful completion until that required outcome has been independently verified.

Not: “no Git push → failed.”

Git / `repository_pushed` is today’s **specialization** of this invariant (VAN-241).
Email, documents, CRM, calendar, deploy, artifacts, and novel kinds attach the same
generic seam with different policies and evidence producers.

## Layers

| Layer | Owner | Role |
|-------|--------|------|
| Completion policy | Paperclip (`VerifiedOutcomeCompletionPolicy`) | Declares what “done enough to succeed” means for this work |
| Evidence | Phantom / observers (`VerifiedOutcomeEvidenceRow`) | Independently verified external facts |
| Terminal gate | `applyRequiredVerifiedOutcomeSuccessGate` | Demotes provisional `succeeded` when policy unmet |
| Lifecycle / Done | Paperclip accept path (`evidenceSatisfiesVerifiedOutcomePolicy`) | Unchanged — founder Done still requires trusted evidence |

## Coding specialization (VAN-241)

- Contract attachment signal today: `RepositoryDeliverySpec` on the run.
- Policy: `CODING_COMPLETION_POLICY` → require `repository_pushed`.
- Evidence producer: `evaluateRepositoryDeliveryReceipt` → mapped to VerifiedOutcome rows.
- Lane errorCodes for recovery UX: `repository_delivery_uncommitted`,
  `repository_delivery_not_pushed`, `repository_delivery_incomplete`.

Standing production fixtures:

- `van241-uncommitted-delivery-production-fixture.test.ts` (a12d9dc9)
- `van241-committed-not-pushed-production-fixture.test.ts` (c61b9fe3)

## What not to build

- Part 4d-email / Part 4e-calendar terminal forks
- Making repository delivery the universal success model
- Weakening the Done / approve gate to paper over missing verification
