import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import type { CompanyKnowledgeRetrieveResult } from "@paperclipai/shared";
import { knowledgeContextService } from "./knowledge-context.js";

const DEFAULT_FACILITATOR_CHUNK_LIMIT = 5;
const MAX_EXCERPT_CHARS = 220;
const MAX_QUERY_CHARS = 240;

export function buildFacilitatorKnowledgeQuery(
  latestUserMessage: string,
  roomTitle?: string | null,
): string {
  const cleaned = latestUserMessage
    .replace(/@\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/@(\w[\w-]*)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return roomTitle?.trim() ?? "";
  }
  const withRoom = roomTitle?.trim() ? `${cleaned} ${roomTitle.trim()}` : cleaned;
  return withRoom.slice(0, MAX_QUERY_CHARS);
}

export function hashKnowledgeQuery(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 16);
}

export function truncateKnowledgeExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

export function formatKnowledgeContextForPrompt(
  result: CompanyKnowledgeRetrieveResult,
  opts: { maxChunks?: number; maxExcerptChars?: number } = {},
): string {
  const maxChunks = opts.maxChunks ?? DEFAULT_FACILITATOR_CHUNK_LIMIT;
  const maxExcerptChars = opts.maxExcerptChars ?? MAX_EXCERPT_CHARS;
  const lines = [
    "Relevant Company Knowledge (indexed wiki — cite `path` when using facts below):",
  ];

  for (const chunk of result.chunks.slice(0, maxChunks)) {
    const heading = chunk.title?.trim() || chunk.path.split("/").pop() || chunk.path;
    const excerpt = truncateKnowledgeExcerpt(chunk.text, maxExcerptChars);
    lines.push(`- path: ${chunk.path}`);
    lines.push(`  heading: ${heading}`);
    lines.push(`  excerpt: ${excerpt}`);
  }

  return lines.join("\n");
}

/**
 * When Enhanced Memory is on but FTS returned no chunks — tell the model a search ran
 * and it still owns investigation (prevents helpdesk "create a task?" closers).
 */
export function formatKnowledgeMissForPrompt(query: string): string {
  const trimmed = query.trim().slice(0, MAX_QUERY_CHARS);
  return [
    "Company Knowledge search (Enhanced Memory is connected):",
    `- Query: ${trimmed || "(empty)"}`,
    "- No indexed excerpts matched this turn.",
    "- This is an investigation, not project work. Do not invent wiki facts.",
    "- Do NOT create a task, emit a create-task recommendation, say \"here's the task I'll be creating\", speculate where the answer may be, or ask the founder how to proceed / to clarify with the team.",
    "- Own it: say you will track it down (docs, previous decisions, related work, then specialist if needed) and notify when you have a definitive answer. Report the outcome later — not the machinery.",
  ].join("\n");
}

/** Hits → excerpts; enabled miss → ownership hint; disabled/error → omit. */
export function formatFacilitatorKnowledgeMarkdown(
  result: CompanyKnowledgeRetrieveResult | null,
  query: string,
): string | undefined {
  if (!result) return undefined;
  if (result.chunks.length > 0) {
    return formatKnowledgeContextForPrompt(result);
  }
  if (!query.trim()) return undefined;
  return formatKnowledgeMissForPrompt(query);
}

async function retrieveOnce(
  db: Db,
  companyId: string,
  query: string,
  limit: number,
  agentId?: string,
): Promise<CompanyKnowledgeRetrieveResult | null> {
  const knowledge = knowledgeContextService(db);
  return knowledge.tryRetrieve(companyId, { query, limit, agentId });
}

export async function retrieveFacilitatorKnowledge(
  db: Db,
  companyId: string,
  query: string,
  opts: { limit?: number; agentId?: string } = {},
): Promise<CompanyKnowledgeRetrieveResult | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const limit = opts.limit ?? DEFAULT_FACILITATOR_CHUNK_LIMIT;
  return retrieveOnce(db, companyId, trimmed, limit, opts.agentId);
}
