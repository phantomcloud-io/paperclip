import { createHash } from "node:crypto";

export const DEFAULT_MAX_CHUNK_CHARS = 4096;

export interface KnowledgeChunkDraft {
  path: string;
  chunkIndex: number;
  title: string | null;
  content: string;
  contentHash: string;
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function splitOversizedChunk(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    parts.push(text.slice(cursor, cursor + maxChars));
    cursor += maxChars;
  }
  return parts;
}

function extractTitle(markdown: string, fallbackPath: string): string | null {
  const heading = markdown.match(/^#\s+(.+)$/m);
  if (heading?.[1]) return heading[1].trim();
  const base = fallbackPath.split("/").pop() ?? fallbackPath;
  return base.replace(/\.md$/i, "").replace(/-/g, " ") || null;
}

export function chunkMarkdownDocument(input: {
  path: string;
  contents: string;
  maxChunkChars?: number;
}): KnowledgeChunkDraft[] {
  const maxChunkChars = input.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const normalized = input.contents.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const title = extractTitle(normalized, input.path);
  const sections = normalized.split(/\n(?=##\s+)/);
  const drafts: KnowledgeChunkDraft[] = [];
  let chunkIndex = 0;

  for (const section of sections) {
    const trimmed = section.trim();
    if (!trimmed) continue;
    for (const part of splitOversizedChunk(trimmed, maxChunkChars)) {
      const content = part.trim();
      if (!content) continue;
      drafts.push({
        path: input.path,
        chunkIndex,
        title,
        content,
        contentHash: hashContent(content),
      });
      chunkIndex += 1;
    }
  }

  return drafts;
}
