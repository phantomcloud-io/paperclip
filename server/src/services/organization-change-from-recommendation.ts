/**
 * Room Accept → create or reuse a project (organization_change recommendations).
 */

import { and, eq, ilike } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { projects } from "@paperclipai/db";
import type { RoomRecommendationPayload } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { projectService } from "./projects.js";
import { buildInitialProjectMemory } from "./project-memory.js";

export type CreateProjectFromOrganizationRecommendationResult = {
  projectId: string;
  projectName: string;
  created: boolean;
};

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
  const purpose =
    [input.recommendation.reason?.trim(), input.recommendation.benefit?.trim()]
      .filter(Boolean)
      .join(" — ") ||
    input.recommendation.description?.trim() ||
    null;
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

  return {
    projectId: created.id,
    projectName: created.name,
    created: true,
  };
}

export function formatOrganizationChangeReceiptBody(input: { projectName: string }): string {
  return `Done — **${input.projectName}** is set up. I'll keep related work there.`;
}
