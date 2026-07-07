# Log

Append-only chronological record of wiki operations.

## [2026-05-03] setup | wiki initialized
- created `AGENTS.md` (schema)
- created `raw/` for source documents
- created `wiki/` skeleton: `index.md`, `log.md`, `sources/`, `projects/`, `entities/`, `concepts/`, `synthesis/`
- created `wiki/projects/` for Paperclip project overviews and standups
- pattern reference: `IDEA.md` (Karpathy "LLM Wiki" gist, https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)

## [2026-07-07] refactor | fork upstream merge strategy
- new pages: [[wiki/concepts/fork-core-extension-hooks]]
- updated pages: [[wiki/index]]
- notes: Document lifecycle-hook pattern to decouple Conference Room from core heartbeat/issues; Phase A global authz mis-scoped vs room Accept; repo plan `doc/plans/2026-07-07-fork-upstream-merge-strategy.md`

## [2026-07-07] shipped | fork hook extraction + Phase A revert
- updated pages: [[wiki/concepts/fork-core-extension-hooks]]
- notes: Slices 1–3 landed in `6f5a3a69b` — lifecycle hooks, CR feature modules, agent assign restored to upstream behavior; next step upstream merge (Slice 5)
