import type { Db } from "@paperclipai/db";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";
import {
  buildFacilitatorKnowledgeQuery,
  formatKnowledgeContextForPrompt,
  retrieveFacilitatorKnowledge,
} from "./conference-room-knowledge-context.js";

const MAX_DESCRIPTION_QUERY_CHARS = 400;

export function buildAgentKnowledgeQuery(issue: {
  title: string;
  description?: string | null;
}): string {
  const title = issue.title.trim();
  const description = issue.description
    ?.replace(/@\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION_QUERY_CHARS);
  const combined = description ? `${title} ${description}` : title;
  return buildFacilitatorKnowledgeQuery(combined, null);
}

export async function retrieveAgentKnowledge(
  db: Db,
  companyId: string,
  agentId: string,
  issue: { title: string; description?: string | null },
  opts: { limit?: number } = {},
): Promise<CompanyKnowledgeRetrieveResult | null> {
  const query = buildAgentKnowledgeQuery(issue);
  if (!query.trim()) return null;
  return retrieveFacilitatorKnowledge(db, companyId, query, {
    ...opts,
    agentId,
  });
}

export { formatKnowledgeContextForPrompt };
