export type KnowledgeSearchMode = "plain" | "websearch";

export type KnowledgeRetrieveAttempt = {
  searchQuery: string;
  mode: KnowledgeSearchMode;
};

/** Extract alphanumeric terms (>= min length), longest first for fallback ordering. */
export function extractKnowledgeSearchTerms(
  query: string,
  minLength = 3,
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.split(/\s+/)) {
    const term = raw.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase();
    if (term.length < minLength || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms.sort((a, b) => b.length - a.length);
}

export function buildKnowledgeOrSearchQuery(terms: string[]): string | null {
  if (terms.length < 2) return null;
  return terms.join(" | ");
}

/**
 * Tiered retrieval strategy: AND phrase → OR terms → single-term fallback.
 * Keeps query count bounded (max ~2 + term count) and scoped per company.
 */
export function planKnowledgeRetrieveAttempts(query: string): KnowledgeRetrieveAttempt[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const attempts: KnowledgeRetrieveAttempt[] = [{ searchQuery: trimmed, mode: "plain" }];
  if (!trimmed.includes(" ")) return attempts;

  const terms = extractKnowledgeSearchTerms(trimmed);
  const orQuery = buildKnowledgeOrSearchQuery(terms);
  if (orQuery) {
    attempts.push({ searchQuery: orQuery, mode: "websearch" });
  }

  for (const term of terms) {
    attempts.push({ searchQuery: term, mode: "plain" });
  }

  return attempts;
}

export function pathBoostPatternForQuery(query: string): string | null {
  const terms = extractKnowledgeSearchTerms(query);
  if (terms.length === 0) return null;
  return `%${terms[0]}%`;
}
