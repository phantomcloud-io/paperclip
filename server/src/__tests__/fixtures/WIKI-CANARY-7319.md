# WIKI-CANARY-7319 — inline wiki grounding dogfood

Internal procedure for verifying architecture D (sufficiently-relevant wiki → inline answer, no owned-work enqueue).

## Setup

1. Enable **Enhanced Memory** for the test company.
2. Insert a canary wiki page (via Enhanced Memory UI or API sync) containing:
   - Title or path including `WIKI-CANARY-7319`
   - Body text with a distinctive excerpt, e.g. `The canary token for inline grounding is WIKI-CANARY-7319.`
3. Wait for index sync to complete.

## Direct retrieve check

```http
POST /api/companies/{companyId}/knowledge/retrieve
{ "query": "WIKI-CANARY-7319 inline grounding canary" }
```

Expect `chunks[0].score >= 0.1` (default `DEFAULT_MIN_KNOWLEDGE_TOP_SCORE`) and path/title mentioning the canary.

## Conference room check

Ask in a conference room:

> What is the canary token for inline grounding?

If the facilitator model defers (e.g. "Would you like me to proceed?") but retrieval is **adequate**, the finalize path should:

- Rewrite to an inline cited answer containing the canary excerpt/path
- **Not** enqueue owned-work investigation
- Stamp `metadata.knowledgeReceipt.disposition = "answered_inline"`

If retrieval is **inadequate** (no chunks or `topScore < 0.1`), deferral should still enqueue owned-work as before.

## Cleanup

Remove or archive the canary page after dogfood.
