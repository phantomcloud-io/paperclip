import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projects } from "@paperclipai/db";
import {
  formatWorkingContextForPrompt,
  isWorkingContextFresh,
  readWorkingContext,
} from "./conference-room-working-context.js";

export type ProjectMemory = {
  purpose?: string;
  goals?: string[];
  openQuestions?: string[];
  majorDecisions?: Array<{ summary: string; decidedAt?: string; sourceMessageId?: string }>;
  updatedAt?: string;
};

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

export async function loadFacilitatorProjectPromptBlocks(
  db: Db,
  roomMetadata: Record<string, unknown> | null | undefined,
): Promise<{ workingContextMarkdown?: string; projectMemoryMarkdown?: string }> {
  const workingContext = readWorkingContext(roomMetadata);
  if (!isWorkingContextFresh(workingContext) || !workingContext?.projectId) {
    return {};
  }

  const focusedProject = await db
    .select({
      name: projects.name,
      memory: projects.memory,
      description: projects.description,
    })
    .from(projects)
    .where(eq(projects.id, workingContext.projectId))
    .then((rows) => rows[0] ?? null);

  const memory = readProjectMemory(focusedProject ?? {});

  return {
    workingContextMarkdown: formatWorkingContextForPrompt({
      projectId: workingContext.projectId,
      projectName: focusedProject?.name ?? null,
    }),
    projectMemoryMarkdown:
      formatProjectMemoryForPrompt(memory, focusedProject?.name ?? undefined) ?? undefined,
  };
}
