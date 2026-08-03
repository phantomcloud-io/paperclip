import { and, eq, ilike } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projects } from "@paperclipai/db";
import {
  formatWorkingContextForPrompt,
  resolveFreshWorkingContextProjectId,
} from "./conference-room-working-context.js";

/** Keep in sync with DEFAULT_PERSONAL_PROJECT_NAME in company-day0-defaults.ts */
const PERSONAL_PROJECT_NAME = "Personal";

export type ProjectMajorDecision = {
  summary: string;
  decidedAt?: string;
  sourceMessageId?: string;
};

export type ProjectMemory = {
  purpose?: string;
  goals?: string[];
  openQuestions?: string[];
  majorDecisions?: ProjectMajorDecision[];
  updatedAt?: string;
};

export const PROJECT_MAJOR_DECISIONS_MAX = 25;

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function trimStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseMajorDecisions(
  value: unknown,
): ProjectMemory["majorDecisions"] {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const row = item as Record<string, unknown>;
      const summary = trimString(row.summary);
      if (!summary) return null;
      return {
        summary,
        decidedAt: trimString(row.decidedAt),
        sourceMessageId: trimString(row.sourceMessageId),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item != null);
  return items.length > 0 ? items : undefined;
}

export function parseProjectMemory(raw: unknown): ProjectMemory {
  if (!raw || typeof raw !== "object") return {};
  const row = raw as Record<string, unknown>;
  return {
    purpose: trimString(row.purpose),
    goals: trimStringArray(row.goals),
    openQuestions: trimStringArray(row.openQuestions),
    majorDecisions: parseMajorDecisions(row.majorDecisions),
    updatedAt: trimString(row.updatedAt),
  };
}

function parsePurposeFromDescription(description: string | null | undefined): string | undefined {
  if (!description?.trim()) return undefined;
  for (const line of description.split("\n")) {
    const match = line.match(/^Purpose:\s*(.+)$/i);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return undefined;
}

export function readProjectMemory(project: {
  memory?: unknown;
  description?: string | null;
}): ProjectMemory {
  const parsed = parseProjectMemory(project.memory);
  if (parsed.purpose || parsed.goals || parsed.openQuestions || parsed.majorDecisions) {
    return parsed;
  }
  const purpose = parsePurposeFromDescription(project.description);
  return purpose ? { purpose } : {};
}

export function buildInitialProjectMemory(input: {
  purpose?: string | null;
  sourceMessageId?: string;
}): ProjectMemory {
  const purpose = trimString(input.purpose);
  const memory: ProjectMemory = {};
  if (purpose) memory.purpose = purpose;
  if (input.sourceMessageId?.trim() || purpose) {
    memory.updatedAt = new Date().toISOString();
  }
  return memory;
}

function hasProjectMemoryContent(memory: ProjectMemory): boolean {
  return Boolean(
    memory.purpose?.trim() ||
      (memory.goals?.length ?? 0) > 0 ||
      (memory.openQuestions?.length ?? 0) > 0 ||
      (memory.majorDecisions?.length ?? 0) > 0,
  );
}

export function formatProjectMemoryForPrompt(
  memory: ProjectMemory,
  projectName?: string,
): string | null {
  if (!hasProjectMemoryContent(memory)) return null;

  const lines = ["Project Memory (authoritative for this project's intent):"];
  if (projectName?.trim()) {
    lines.push(`## ${projectName.trim()}`);
  }
  if (memory.purpose?.trim()) {
    lines.push(`**Purpose:** ${memory.purpose.trim()}`);
  }
  if (memory.goals?.length) {
    lines.push("**Goals:**", ...memory.goals.map((goal) => `- ${goal}`));
  }
  if (memory.openQuestions?.length) {
    lines.push("**Open questions:**", ...memory.openQuestions.map((question) => `- ${question}`));
  }
  if (memory.majorDecisions?.length) {
    lines.push(
      "**Major decisions:**",
      ...memory.majorDecisions.map((decision) => {
        const when = decision.decidedAt?.trim();
        return when ? `- ${decision.summary} (${when})` : `- ${decision.summary}`;
      }),
    );
  }
  return lines.join("\n");
}

export function formatProjectMemoryForFounder(
  memory: ProjectMemory,
  projectName?: string,
): string | null {
  if (!hasProjectMemoryContent(memory)) return null;

  const label = projectName?.trim() ? `For this project (${projectName.trim()}):` : "For this project:";
  const lines = [label];
  if (memory.purpose?.trim()) {
    lines.push(`Purpose: ${memory.purpose.trim()}`);
  }
  if (memory.goals?.length) {
    lines.push(`Goals: ${memory.goals.join("; ")}`);
  }
  if (memory.openQuestions?.length) {
    lines.push(`Open questions: ${memory.openQuestions.join("; ")}`);
  }
  if (memory.majorDecisions?.length) {
    lines.push(
      `Decisions so far: ${memory.majorDecisions.map((decision) => decision.summary).join("; ")}`,
    );
  }
  return lines.join("\n");
}

function normalizeMajorDecisionSummary(summary: string): string {
  return summary.trim().toLowerCase().replace(/\s+/g, " ");
}

export function mergeMajorDecisions(
  existing: ProjectMemory["majorDecisions"],
  incoming: ProjectMajorDecision,
  max = PROJECT_MAJOR_DECISIONS_MAX,
): ProjectMemory["majorDecisions"] {
  const summary = trimString(incoming.summary);
  if (!summary) return existing;

  const current = existing ?? [];
  const normalized = normalizeMajorDecisionSummary(summary);
  if (current.some((decision) => normalizeMajorDecisionSummary(decision.summary) === normalized)) {
    return current.length > 0 ? current : undefined;
  }

  const decidedAt = trimString(incoming.decidedAt) ?? new Date().toISOString();
  const next: ProjectMajorDecision[] = [
    ...current,
    {
      summary,
      decidedAt,
      sourceMessageId: trimString(incoming.sourceMessageId),
    },
  ];
  return next.length > max ? next.slice(next.length - max) : next;
}

export async function appendProjectMajorDecision(
  db: Db,
  input: {
    companyId: string;
    projectId: string;
    summary: string;
    sourceMessageId?: string;
    decidedAt?: string;
  },
): Promise<ProjectMemory | null> {
  const summary = trimString(input.summary);
  if (!summary) return null;

  const row = await db
    .select({ memory: projects.memory, description: projects.description })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!row) return null;

  const current = readProjectMemory(row);
  const majorDecisions = mergeMajorDecisions(current.majorDecisions, {
    summary,
    decidedAt: input.decidedAt,
    sourceMessageId: input.sourceMessageId,
  });
  if (majorDecisions === current.majorDecisions) return current;

  return patchProjectMemory(db, input.projectId, input.companyId, { majorDecisions });
}

export async function patchProjectMemory(
  db: Db,
  projectId: string,
  companyId: string,
  patch: Partial<ProjectMemory>,
): Promise<ProjectMemory> {
  const row = await db
    .select({ memory: projects.memory, description: projects.description })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
  if (!row) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const current = readProjectMemory(row);
  const merged: ProjectMemory = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };

  await db
    .update(projects)
    .set({ memory: merged, updatedAt: new Date() })
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));

  return merged;
}

export function buildKnowledgeDecisionSummary(input: {
  title?: string;
  description?: string;
  sourceExcerpt?: string;
}): string | undefined {
  return (
    input.sourceExcerpt?.trim() ||
    input.description?.trim() ||
    input.title?.trim() ||
    undefined
  );
}

export type TurnHomeProjectSource = "working_context" | "room_project" | "personal_default";

/** Resolved home for a room turn — Working Context, else room project, else Personal. */
export type TurnHomeProject = {
  projectId: string;
  projectName: string;
  source: TurnHomeProjectSource;
  memory: ProjectMemory;
};

async function loadProjectRow(
  db: Db,
  companyId: string,
  projectId: string,
): Promise<{ id: string; name: string; memory: unknown; description: string | null } | null> {
  return db
    .select({
      id: projects.id,
      name: projects.name,
      memory: projects.memory,
      description: projects.description,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
}

function toTurnHome(
  row: { id: string; name: string; memory: unknown; description: string | null },
  source: TurnHomeProjectSource,
): TurnHomeProject {
  return {
    projectId: row.id,
    projectName: row.name?.trim() || row.id,
    source,
    memory: readProjectMemory(row),
  };
}

/** Read-only Personal project lookup (does not create). */
export async function findPersonalProject(
  db: Db,
  companyId: string,
): Promise<{ id: string; name: string } | null> {
  const row = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.companyId, companyId), ilike(projects.name, PERSONAL_PROJECT_NAME)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return row ?? null;
}

/**
 * Every turn resolves a home project id: fresh Working Context, else room.projectId, else Personal.
 * Session-open brief builders should reuse this rather than inventing a parallel path.
 */
export async function resolveTurnHomeProject(
  db: Db,
  input: {
    companyId: string;
    roomMetadata?: Record<string, unknown> | null;
    roomProjectId?: string | null;
  },
): Promise<TurnHomeProject | null> {
  const workingProjectId = resolveFreshWorkingContextProjectId(input.roomMetadata);
  if (workingProjectId) {
    const row = await loadProjectRow(db, input.companyId, workingProjectId);
    if (row) return toTurnHome(row, "working_context");
  }

  const roomProjectId = input.roomProjectId?.trim();
  if (roomProjectId) {
    const row = await loadProjectRow(db, input.companyId, roomProjectId);
    if (row) return toTurnHome(row, "room_project");
  }

  const personalRow = await db
    .select({
      id: projects.id,
      name: projects.name,
      memory: projects.memory,
      description: projects.description,
    })
    .from(projects)
    .where(and(eq(projects.companyId, input.companyId), ilike(projects.name, PERSONAL_PROJECT_NAME)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!personalRow) return null;
  return toTurnHome(personalRow, "personal_default");
}

export async function loadFacilitatorProjectPromptBlocks(
  db: Db,
  input: {
    companyId: string;
    roomMetadata?: Record<string, unknown> | null;
    roomProjectId?: string | null;
  },
): Promise<{
  turnHome: TurnHomeProject | null;
  workingContextMarkdown?: string;
  projectMemoryMarkdown?: string;
}> {
  const turnHome = await resolveTurnHomeProject(db, input);
  if (!turnHome) {
    return { turnHome: null };
  }

  return {
    turnHome,
    workingContextMarkdown: formatWorkingContextForPrompt({
      projectId: turnHome.projectId,
      projectName: turnHome.projectName,
    }),
    projectMemoryMarkdown:
      formatProjectMemoryForPrompt(turnHome.memory, turnHome.projectName) ?? undefined,
  };
}
