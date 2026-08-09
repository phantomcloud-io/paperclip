/**
 * Dependency-free on purpose: shared by understanding-sufficiency (delegation
 * detection) and conference-room-facilitator-stream (offer settlement).
 * Importing one of those from the other drags its whole dependency subtree
 * into every consumer and creates an ESM init cycle (proven by the
 * conference-rooms-service suite failing with "Cannot access
 * '__vite_ssr_import_12__' before initialization" when facilitator-stream
 * imported understanding-sufficiency directly).
 */

// Base verbs that merely END like participles.
const ING_BASE_ALLOWLIST = /^(?:bring|ping|ring|sing|swing|spring|string|cling|fling|sting|wing)$/i;
const ED_BASE_ALLOWLIST = /^(?:embed|shed|wed|shred|sled|speed|exceed|proceed|succeed|feed|need)$/i;

/**
 * "Have Michael investigate the outage" delegates; "you have Metro running"
 * reports state. Base-form verbs that end in -ing/-ed ("bring", "ping",
 * "embed", "proceed") stay non-participle via the allowlists.
 */
export function isParticipleLike(word: string | undefined): boolean {
  if (!word) return false;
  if (ING_BASE_ALLOWLIST.test(word) || ED_BASE_ALLOWLIST.test(word)) return false;
  return /(?:ing|[^e]ed)$/i.test(word);
}
