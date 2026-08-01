import { Router } from "express";
import type { Db } from "@paperclipai/db";
import type { CompanyKnowledgeProbeInput } from "@paperclipai/shared";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { knowledgeContextService } from "../services/knowledge-context.js";
import { logActivity } from "../services/activity-log.js";
import { getActorInfo } from "./authz.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

export function companyKnowledgeRoutes(
  db: Db,
  options: { pluginWorkerManager?: PluginWorkerManager } = {},
) {
  const router = Router({ mergeParams: true });
  const service = knowledgeContextService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });

  router.get("/companies/:companyId/knowledge/status", async (req, res) => {
    assertBoard(req);
    const { companyId } = req.params;
    assertCompanyAccess(req, companyId);
    res.json(await service.getStatus(companyId));
  });

  router.put("/companies/:companyId/knowledge/config", async (req, res) => {
    assertBoard(req);
    const { companyId } = req.params;
    assertCompanyAccess(req, companyId);
    const body = req.body as {
      enabled?: boolean;
      storageType?: "local" | "github";
      storageConfig?: Record<string, unknown>;
    };
    const status = await service.updateConfig(companyId, body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "company_knowledge.config_updated",
      entityType: "company",
      entityId: companyId,
      details: {
        enabled: status.enabled,
        storageType: status.storageType,
        staffingUpkeep: status.staffing?.upkeep ?? null,
      },
    });
    res.json(status);
  });

  router.post("/companies/:companyId/knowledge/sync", async (req, res) => {
    assertBoard(req);
    const { companyId } = req.params;
    assertCompanyAccess(req, companyId);
    const body = req.body as { spaceSlug?: string } | undefined;
    const result = await service.sync(companyId, { spaceSlug: body?.spaceSlug });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "company_knowledge.synced",
      entityType: "company",
      entityId: companyId,
      details: {
        status: result.status,
        chunkCount: result.chunkCount,
        indexVersion: result.indexVersion,
      },
    });
    res.json(result);
  });

  router.post("/companies/:companyId/knowledge/probe", async (req, res) => {
    assertBoard(req);
    const { companyId } = req.params;
    assertCompanyAccess(req, companyId);
    const body = req.body as CompanyKnowledgeProbeInput;
    if (body.storageType !== "github" || !body.storageConfig?.github) {
      res.status(400).json({ error: "GitHub storageConfig is required for probe" });
      return;
    }
    res.json(await service.probe(companyId, body));
  });

  router.post("/companies/:companyId/knowledge/retrieve", async (req, res) => {
    if (req.actor.type === "none") {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const { companyId } = req.params;
    assertCompanyAccess(req, companyId);
    const body = req.body as {
      query?: string;
      spaceSlug?: string;
      limit?: number;
      agentId?: string;
    };
    const result = await service.retrieve(companyId, {
      query: body.query ?? "",
      spaceSlug: body.spaceSlug,
      limit: body.limit,
      agentId: body.agentId,
    });
    res.json(result);
  });

  return router;
}
