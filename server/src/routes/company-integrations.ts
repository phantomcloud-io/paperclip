import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  createCompanyIntegrationSchema,
  setAgentIntegrationGrantsSchema,
  updateCompanyIntegrationSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import {
  companyIntegrationService,
  type CompanyIntegrationActor,
} from "../services/company-integrations.js";
import { logActivity } from "../services/activity-log.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

type MembershipLike = {
  companyId: string;
  membershipRole?: string | null;
  status?: string;
};

function resolveActor(req: Parameters<typeof getActorInfo>[0], companyId: string): CompanyIntegrationActor {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  const info = getActorInfo(req);
  const memberships = (req.actor.type === "board" ? req.actor.memberships : null) as
    | MembershipLike[]
    | null
    | undefined;
  const membership = memberships?.find((item) => item.companyId === companyId) ?? null;
  const isLocalImplicit = req.actor.type === "board" && req.actor.source === "local_implicit";
  const isInstanceAdmin = req.actor.type === "board" && req.actor.isInstanceAdmin === true;

  return {
    actorType: info.actorType === "agent" ? ("agent" as const) : ("user" as const),
    actorId: info.actorId,
    userId: info.actorType === "user" ? info.actorId : null,
    membershipRole: membership?.membershipRole ?? null,
    isLocalImplicit,
    isInstanceAdmin,
  };
}

export function companyIntegrationRoutes(db: Db) {
  const router = Router();
  const svc = companyIntegrationService(db);

  router.get("/companies/:companyId/integrations", async (req, res) => {
    const companyId = req.params.companyId as string;
    resolveActor(req, companyId);
    res.json(await svc.list(companyId));
  });

  router.post(
    "/companies/:companyId/integrations",
    validate(createCompanyIntegrationSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const created = await svc.create(companyId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.created",
        entityType: "company_integration",
        entityId: created.id,
        details: {
          provider: created.provider,
          status: created.status,
          hasSecretId: Boolean(created.secretId),
          hasExternalRef: Boolean(created.externalRef),
        },
      });

      res.status(201).json(created);
    },
  );

  router.get("/companies/:companyId/integrations/:integrationId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const integrationId = req.params.integrationId as string;
    resolveActor(req, companyId);
    res.json(await svc.get(companyId, integrationId));
  });

  router.patch(
    "/companies/:companyId/integrations/:integrationId",
    validate(updateCompanyIntegrationSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      const actor = resolveActor(req, companyId);
      const updated = await svc.update(companyId, integrationId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.updated",
        entityType: "company_integration",
        entityId: updated.id,
        details: {
          provider: updated.provider,
          status: updated.status,
          hasSecretId: Boolean(updated.secretId),
          hasExternalRef: Boolean(updated.externalRef),
        },
      });

      res.json(updated);
    },
  );

  router.post(
    "/companies/:companyId/integrations/:integrationId/disconnect",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      const actor = resolveActor(req, companyId);
      const disconnected = await svc.disconnect(companyId, integrationId, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.disconnected",
        entityType: "company_integration",
        entityId: disconnected.id,
        details: {
          provider: disconnected.provider,
          status: disconnected.status,
        },
      });

      res.json(disconnected);
    },
  );

  router.get(
    "/companies/:companyId/integrations/:integrationId/grants",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      resolveActor(req, companyId);
      res.json(await svc.listGrants(companyId, integrationId));
    },
  );

  router.put(
    "/companies/:companyId/integrations/:integrationId/grants",
    validate(setAgentIntegrationGrantsSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      const actor = resolveActor(req, companyId);
      const grants = await svc.setGrants(companyId, integrationId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.grants_set",
        entityType: "company_integration",
        entityId: integrationId,
        details: {
          grantCount: grants.length,
          agentIds: req.body.grants.map((grant: { agentId: string }) => grant.agentId),
        },
      });

      res.json(grants);
    },
  );

  return router;
}
