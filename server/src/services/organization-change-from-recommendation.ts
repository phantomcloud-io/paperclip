/**
 * Room Accept → create, rename, or archive a project (organization_change recommendations).
 */

import { and, eq, ilike } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projects } from "@paperclipai/db";
import type {
  OrganizationChangeAction,
  RoomRecommendationPayload,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { projectService } from "./projects.js";
import {
  appendProjectMajorDecision,
  buildInitialProjectMemory,
} from "./project-memory.js";

export function buildOrganizationChangeDecisionSummary(input: {
  reason?: string;
  benefit?: string;
  description?: string;
}): string | undefined {
  return (
    [input.reason?.trim(), input.benefit?.trim()].filter(Boolean).join(" — ") ||
    input.description?.trim() ||
    undefined
  );
}

async function recordOrganizationChangeMajorDecision(
  db: Db,
  input: {
    companyId: string;
    projectId: string;
    recommendation: RoomRecommendationPayload;
    sourceMessageId: string;
  },
): Promise<void> {
  const summary = buildOrganizationChangeDecisionSummary(input.recommendation);
  if (!summary) return;

  try {
    await appendProjectMajorDecision(db, {
      companyId: input.companyId,
      projectId: input.projectId,
      summary,
      sourceMessageId: input.sourceMessageId,
    });
  } catch (error) {
    console.warn(
      "[organization-change] failed to append project major decision",
      input.projectId,
      error,
    );
  }
}

export type OrganizationChangeResult = {
  action: OrganizationChangeAction;
  projectId: string;
  projectName: string;
  previousProjectName?: string;
  changed: boolean;
};

export type CreateProjectFromOrganizationRecommendationResult = {
  projectId: string;
  projectName: string;
  created: boolean;
};

type ResolvedOrganizationProject = {
  id: string;
  name: string;
  archivedAt: Date | null;
};

async function resolveOrganizationChangeProject(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
  },
): Promise<ResolvedOrganizationProject> {
  const targetProjectId = input.recommendation.targetProjectId?.trim();
  if (targetProjectId) {
    const byId = await db
      .select({
        id: projects.id,
        name: projects.name,
        archivedAt: projects.archivedAt,
      })
      .from(projects)
      .where(and(eq(projects.companyId, input.companyId), eq(projects.id, targetProjectId)))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!byId) {
      throw unprocessable("Organization change could not find the target project");
    }
    return byId;
  }

  const projectName = input.recommendation.projectName?.trim();
  if (!projectName) {
    throw unprocessable("Organization change needs a project name or project id");
  }

  const byName = await db
    .select({
      id: projects.id,
      name: projects.name,
      archivedAt: projects.archivedAt,
    })
    .from(projects)
    .where(and(eq(projects.companyId, input.companyId), ilike(projects.name, projectName)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!byName) {
    throw unprocessable("Organization change could not find the target project");
  }
  return byName;
}

function buildOrganizationProjectDescription(input: {
  reason?: string;
  benefit?: string;
  description?: string;
  sourceMessageId: string;
}): string {
  const purpose =
    [input.reason?.trim(), input.benefit?.trim()].filter(Boolean).join(" — ") ||
    input.description?.trim() ||
    null;
  const lines = [
    ...(purpose ? [`Purpose: ${purpose}`] : []),
    "Status: active",
    `Created From: ${input.sourceMessageId}`,
  ];
  return lines.join("\n");
}

export async function createProjectFromOrganizationRecommendation(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
    roomId: string;
    sourceMessageId: string;
    actorUserId: string | null;
  },
): Promise<CreateProjectFromOrganizationRecommendationResult> {
  if (input.recommendation.action !== "create_project") {
    throw unprocessable("Organization change must use create_project action");
  }

  const projectName = input.recommendation.projectName?.trim();
  if (!projectName) {
    throw unprocessable("Organization change needs a project name");
  }

  const existing = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.companyId, input.companyId), ilike(projects.name, projectName)))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (existing) {
    await recordOrganizationChangeMajorDecision(db, {
      companyId: input.companyId,
      projectId: existing.id,
      recommendation: input.recommendation,
      sourceMessageId: input.sourceMessageId,
    });
    return {
      projectId: existing.id,
      projectName: existing.name,
      created: false,
    };
  }

  const projectsSvc = projectService(db);
  const description = buildOrganizationProjectDescription({
    reason: input.recommendation.reason,
    benefit: input.recommendation.benefit,
    description: input.recommendation.description,
    sourceMessageId: input.sourceMessageId,
  });
  const purpose = buildOrganizationChangeDecisionSummary(input.recommendation) ?? null;
  const memory = buildInitialProjectMemory({
    purpose,
    sourceMessageId: input.sourceMessageId,
  });

  const created = await projectsSvc.create(input.companyId, {
    name: projectName,
    description,
    status: "active",
    memory,
  });

  await logActivity(db, {
    companyId: input.companyId,
    actorType: "user",
    actorId: input.actorUserId ?? "board",
    action: "project.created",
    entityType: "project",
    entityId: created.id,
    details: {
      name: created.name,
      source: "conference_room.organization_change.accept",
      roomId: input.roomId,
      sourceMessageId: input.sourceMessageId,
      recommendationTitle: input.recommendation.title,
    },
  });

  await recordOrganizationChangeMajorDecision(db, {
    companyId: input.companyId,
    projectId: created.id,
    recommendation: input.recommendation,
    sourceMessageId: input.sourceMessageId,
  });

  return {
    projectId: created.id,
    projectName: created.name,
    created: true,
  };
}

export async function renameProjectFromOrganizationRecommendation(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
    roomId: string;
    sourceMessageId: string;
    actorUserId: string | null;
  },
): Promise<OrganizationChangeResult> {
  if (input.recommendation.action !== "rename_project") {
    throw unprocessable("Organization change must use rename_project action");
  }

  const newName =
    input.recommendation.newProjectName?.trim() || input.recommendation.title?.trim();
  if (!newName) {
    throw unprocessable("Organization change rename needs a new project name");
  }

  const existing = await resolveOrganizationChangeProject(db, input);
  if (existing.name.localeCompare(newName, undefined, { sensitivity: "accent" }) === 0) {
    return {
      action: "rename_project",
      projectId: existing.id,
      projectName: existing.name,
      previousProjectName: existing.name,
      changed: false,
    };
  }

  const projectsSvc = projectService(db);
  const updated = await projectsSvc.update(existing.id, { name: newName });
  if (!updated) {
    throw unprocessable("Organization change could not rename the project");
  }

  await logActivity(db, {
    companyId: input.companyId,
    actorType: "user",
    actorId: input.actorUserId ?? "board",
    action: "project.updated",
    entityType: "project",
    entityId: updated.id,
    details: {
      previousName: existing.name,
      name: updated.name,
      source: "conference_room.organization_change.accept",
      roomId: input.roomId,
      sourceMessageId: input.sourceMessageId,
      recommendationTitle: input.recommendation.title,
    },
  });

  return {
    action: "rename_project",
    projectId: updated.id,
    projectName: updated.name,
    previousProjectName: existing.name,
    changed: true,
  };
}

export async function archiveProjectFromOrganizationRecommendation(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
    roomId: string;
    sourceMessageId: string;
    actorUserId: string | null;
  },
): Promise<OrganizationChangeResult> {
  if (input.recommendation.action !== "archive_project") {
    throw unprocessable("Organization change must use archive_project action");
  }

  const existing = await resolveOrganizationChangeProject(db, input);
  if (existing.archivedAt) {
    return {
      action: "archive_project",
      projectId: existing.id,
      projectName: existing.name,
      changed: false,
    };
  }

  const archivedAt = new Date();
  const projectsSvc = projectService(db);
  const updated = await projectsSvc.update(existing.id, { archivedAt });
  if (!updated) {
    throw unprocessable("Organization change could not archive the project");
  }

  await logActivity(db, {
    companyId: input.companyId,
    actorType: "user",
    actorId: input.actorUserId ?? "board",
    action: "project.updated",
    entityType: "project",
    entityId: updated.id,
    details: {
      name: updated.name,
      archivedAt: archivedAt.toISOString(),
      source: "conference_room.organization_change.accept",
      roomId: input.roomId,
      sourceMessageId: input.sourceMessageId,
      recommendationTitle: input.recommendation.title,
    },
  });

  return {
    action: "archive_project",
    projectId: updated.id,
    projectName: updated.name,
    changed: true,
  };
}

export async function executeOrganizationChangeFromRecommendation(
  db: Db,
  input: {
    companyId: string;
    recommendation: RoomRecommendationPayload;
    roomId: string;
    sourceMessageId: string;
    actorUserId: string | null;
  },
): Promise<OrganizationChangeResult> {
  const action = input.recommendation.action ?? "create_project";
  switch (action) {
    case "create_project": {
      const result = await createProjectFromOrganizationRecommendation(db, input);
      return {
        action: "create_project",
        projectId: result.projectId,
        projectName: result.projectName,
        changed: result.created,
      };
    }
    case "rename_project":
      return renameProjectFromOrganizationRecommendation(db, input);
    case "archive_project":
      return archiveProjectFromOrganizationRecommendation(db, input);
  }
}

export function formatOrganizationChangeReceiptBody(input: {
  action?: OrganizationChangeAction;
  projectName: string;
  previousProjectName?: string;
}): string {
  const action = input.action ?? "create_project";
  if (action === "rename_project") {
    const previous = input.previousProjectName?.trim() || input.projectName;
    return `Done — **${previous}** is now **${input.projectName}**.`;
  }
  if (action === "archive_project") {
    return `Done — **${input.projectName}** is archived.`;
  }
  return `Done — **${input.projectName}** is set up. I'll keep related work there.`;
}
