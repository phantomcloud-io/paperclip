# Verified External Outcome Contract

**Canonical copy:** `phantom/docs/engineering/VERIFIED_EXTERNAL_OUTCOME_CONTRACT.md`

**Shared helpers:** `packages/shared/src/types/verified-outcome.ts`

Paperclip owns completion policy. Phantom emits verified external outcomes. Coding’s first specialization is `repository_pushed` (VAN-241).

**Kinds are a seed catalog, not a ceiling** — the contract is evidence structure (`provider` / `resourceId` / `verifiedBy` / `resultingState`) plus per-task policy evaluation.
