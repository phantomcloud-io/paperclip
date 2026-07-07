# Knowledge Update Recommendations

Status: **Approved next slice** (after CEO retrieval verification)  
Date: 2026-07-06  
Scope: Conference Room CEO → governed Knowledge Base writes via Wiki Maintainer

---

## Product rule

```text
CEO does not mutate Knowledge Base directly.
CEO recommends durable knowledge capture.
Human Accepts / Modifies / Dismisses.
Workflow engine creates Wiki Maintainer task.
Worker agent writes via governed git path.
Knowledge sync re-indexes wiki_chunks.
CEO retrieves the new entry later.
```

SSE CEO stream stays **fast** — judgment + recommendation only. No inline write, commit, or sync.

---

## Why not direct CEO writes

| Direct CEO write | Recommendation path |
|------------------|---------------------|
| No audit trail | Issue + activity log + git commit |
| Bypasses governance | Human accept gate |
| Slows SSE | Worker runs async |
| Uncontrolled index drift | Sync refreshes bounded index |

---

## Existing infrastructure (reuse)

Conference Room already ships generic recommendations:

- CEO appends `%%RECOMMENDATION%%` JSON block in facilitator stream
- UI: Accept / Modify / Dismiss in Proposals rail
- Accept → `issues.create()` + assignee wake (`originKind: conference_room_recommendation`)
- Assignee resolution: `assigneeAgentName`, `assigneeRole`, or override on accept

**This slice extends the pattern; it does not invent a parallel card system.**

---

## Flow

```text
Conference Room chat
  CEO detects durable knowledge (decision, runbook fact, architecture choice)
  CEO: "This is worth capturing. Want me to draft a decision log entry?"
  CEO appends recommendation block (kind: knowledge_update)

Ben → Accept (or Modify title/description, then Accept)

Workflow engine
  creates issue: "Capture decision: …"
  assignee: Wiki Maintainer (role knowledge-maintainer)
  description includes: source room message, suggested wiki path, excerpt to capture

Wiki Maintainer (worker)
  drafts wiki/decision-log/… or wiki/concepts/… entry
  commits to git-backed repo via agent_integration_grants + credentialRef
  (PR or direct commit per company policy — out of scope for this slice)

Board or scheduled job
  POST /knowledge/sync → wiki_chunks updated

Later CEO question
  retrieve() returns the new entry with path citation
```

---

## CEO prompt additions (facilitator system prompt)

When conversation surfaces **durable company knowledge** not yet in indexed docs:

1. Say briefly that it is worth capturing (conversational, one sentence).
2. Append **one** recommendation block with:
   - `kind: "knowledge_update"`
   - `title`: short capture title
   - `description`: what to record + suggested target (decision log vs concept page)
   - `assigneeAgentName`: `"Wiki Maintainer"` (or `assigneeRole`: `"knowledge-maintainer"`)
   - optional: `wikiPath`, `entryType` (`decision_log` | `concept` | `runbook`)

Do **not** draft the full wiki page in chat. Do **not** call sync or write tools.

Example block:

```text
%%RECOMMENDATION%%
{"kind":"knowledge_update","title":"Capture decision: Credential Resolver Path B","description":"Record that hosted credential resolution uses Path B (tenant broker + credentialRefs). Target: wiki/decisions/credential-resolver-path-b.md","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/decisions/credential-resolver-path-b.md","entryType":"decision_log"}
%%/RECOMMENDATION%%
```

---

## Schema / contract changes (minimal)

Extend `RoomRecommendationPayload` in `packages/shared`:

```typescript
kind?: "task" | "knowledge_update";  // default "task" for backward compat
wikiPath?: string;
entryType?: "decision_log" | "concept" | "runbook" | "other";
sourceExcerpt?: string;  // short quote from room, not full transcript
```

On accept (`acceptRoomRecommendation`):

- If `kind === "knowledge_update"`:
  - Default assignee resolution → Wiki Maintainer / `knowledge-maintainer`
  - Issue description template adds `## Knowledge capture` section with `wikiPath`, `entryType`, room transcript link
  - Optional: tag issue metadata for plugin-llm-wiki ingest shortcut (future)

No new routes required for v1.

---

## UI changes (minimal)

- Recommendation teaser/detail: label **Knowledge update** when `kind === "knowledge_update"` (vs generic "Recommendation")
- Show suggested `wikiPath` in detail view
- Accept / Modify / Dismiss unchanged

Sync status on Knowledge Base card is a **separate slice** (simple text: last synced, docs, chunks, status).

---

## Acceptance

```text
□ CEO can recommend "capture this in Knowledge Base" from Conference Room
□ Recommendation card shows Accept / Modify / Dismiss (existing rail)
□ Accept creates Wiki Maintainer issue with knowledge capture template
□ Wiki Maintainer completes write through normal governed execution (git)
□ Manual sync refreshes chunks; retrieve returns new entry
□ CEO does not write wiki pages or run sync during SSE stream
□ Logs/activity: issue id + wikiPath — no full secret/context dumps
```

---

## Out of scope (this slice)

- CEO inline wiki_write_page or GitHub commit
- Auto-sync after maintainer commit (manual sync OK for v1)
- Query expansion / search quality
- Agent heartbeat retrieval
- Blob storage source
- New recommendation type beyond extending existing block

---

## Build order (updated)

```text
1. Verify CEO retrieval cites indexed chunks (current)
2. Simple sync status on Knowledge Base card
3. Knowledge Update Recommendations (this doc)
4. Agent heartbeat retrieval
5. Search quality (OR / boosting)
```

---

## Related docs

- `doc/plans/2026-07-06-llm-wiki-hosted-integrations.md` — Knowledge Base architecture
- `doc/plans/2026-07-04-conference-room-r2-facilitators.md` — CEO facilitator
- `packages/shared/src/conference-room-recommendations.ts` — recommendation parser
- `plugin-llm-wiki` — Wiki Maintainer agent + write tools
