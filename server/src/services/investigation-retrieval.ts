/**
 * Multi-source retrieval for owned-work investigation jobs.
 */

import { and, desc, eq, ilike } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projects, roomMessages } from "@paperclipai/db";
import type { CompanyKnowledgeChunk } from "@paperclipai/shared";
import {
  retrieveFacilitatorKnowledge,
  truncateKnowledgeExcerpt,
} from "./conference-room-knowledge-context.js";
import { issueService } from "./issues.js";
import {
  readProjectMemory,
  type ProjectMemory,
} from "./project-memory.js";

const DEFAULT_SEARCH_LIMIT = 5;
const DEFAULT_ROOM_EXCERPT_CHARS = 180;
const DEFAULT_RELATED_WORK_SNIPPET_CHARS = 160;

export function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export type RoomMessageHit = {
  id: string;
  body: string;
  createdAt: Date;
  authorType?: string;
};

export type RelatedWorkHit = {
  identifier: string;
  title: string;
  snippet: string;
};

export type InvestigationEvidence = {
  wikiChunks: ReadonlyArray<CompanyKnowledgeChunk>;
  relatedWork: ReadonlyArray<RelatedWorkHit>;
  roomMessages: ReadonlyArray<RoomMessageHit>;
  projectMemory?: ProjectMemory | null;
  projectName?: string | null;
};

export async function searchRoomMessages(
  db: Db,
  input: {
    companyId: string;
    query: string;
    roomId: string;
    limit?: number;
  },
): Promise<RoomMessageHit[]> {
  const query = input.query.trim();
  if (!query) return [];

  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
  const pattern = `%${escapeLikePattern(query)}%`;

  const rows = await db
    .select({
      id: roomMessages.id,
      body: roomMessages.body,
      createdAt: roomMessages.createdAt,
      authorType: roomMessages.authorType,
    })
    .from(roomMessages)
    .where(
      and(
        eq(roomMessages.companyId, input.companyId),
        eq(roomMessages.roomId, input.roomId),
        ilike(roomMessages.body, pattern),
      ),
    )
    .orderBy(desc(roomMessages.createdAt))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    body: row.body,
    createdAt: row.createdAt,
    authorType: row.authorType ?? undefined,
  }));
}

function buildRelatedWorkSnippet(title: string, description: string | null | undefined): string {
  const fromDescription = description?.trim();
  if (fromDescription) {
    return truncateKnowledgeExcerpt(fromDescription, DEFAULT_RELATED_WORK_SNIPPET_CHARS);
  }
  return truncateKnowledgeExcerpt(title, DEFAULT_RELATED_WORK_SNIPPET_CHARS);
}

export async function searchRelatedWork(
  db: Db,
  input: {
    companyId: string;
    query: string;
    projectId?: string;
    limit?: number;
  },
): Promise<RelatedWorkHit[]> {
  const query = input.query.trim();
  if (!query) return [];

  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
  const issues = await issueService(db).list(input.companyId, {
    q: query,
    projectId: input.projectId,
    limit,
  });

  return issues.flatMap((issue) => {
    const identifier = issue.identifier ?? issue.id;
    if (!identifier) return [];
    return [
      {
        identifier,
        title: issue.title,
        snippet: buildRelatedWorkSnippet(issue.title, issue.description),
      },
    ];
  });
}

async function loadProjectMemoryForInvestigation(
  db: Db,
  input: { companyId: string; projectId: string },
): Promise<{ memory: ProjectMemory; projectName: string | null } | null> {
  const row = await db
    .select({
      name: projects.name,
      memory: projects.memory,
      description: projects.description,
    })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);

  if (!row) return null;
  return {
    memory: readProjectMemory(row),
    projectName: row.name?.trim() || null,
  };
}

export async function retrieveInvestigationEvidence(
  db: Db,
  input: {
    companyId: string;
    query: string;
    roomId: string;
    projectId?: string | null;
    limit?: number;
    retrievalLimit?: number;
  },
): Promise<InvestigationEvidence> {
  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
  const retrievalLimit = input.retrievalLimit ?? 15;
  const projectId = input.projectId?.trim() || undefined;

  const [knowledge, relatedWork, roomMessageHits, projectContext] = await Promise.all([
    retrieveFacilitatorKnowledge(db, input.companyId, input.query, { limit: retrievalLimit }),
    searchRelatedWork(db, {
      companyId: input.companyId,
      query: input.query,
      projectId,
      limit,
    }),
    searchRoomMessages(db, {
      companyId: input.companyId,
      query: input.query,
      roomId: input.roomId,
      limit,
    }),
    projectId
      ? loadProjectMemoryForInvestigation(db, { companyId: input.companyId, projectId })
      : Promise.resolve(null),
  ]);

  return {
    wikiChunks: knowledge?.chunks ?? [],
    relatedWork,
    roomMessages: roomMessageHits,
    projectMemory: projectContext?.memory ?? null,
    projectName: projectContext?.projectName ?? null,
  };
}

export function truncateRoomMessageExcerpt(body: string, maxChars = DEFAULT_ROOM_EXCERPT_CHARS): string {
  return truncateKnowledgeExcerpt(body.replace(/\s+/g, " ").trim(), maxChars);
}
