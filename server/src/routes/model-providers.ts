import { Router } from "express";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies, companyModelProviders } from "@paperclipai/db";
import {
  connectModelProviderSchema,
  updateModelProviderSchema,
} from "@paperclipai/shared";
import { modelProviderService, type ModelProviderActor } from "../services/model-providers.js";
import { syncPhantomModelProviderPolicyForCompany } from "../services/phantom-model-provider-policy-sync.js";
import { secretService } from "../services/secrets.js";
import { testModelProviderKey } from "../services/model-provider-test.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { logger } from "../middleware/logger.js";
import { notFound } from "../errors.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

type MembershipLike = {
  companyId: string;
  membershipRole?: string | null;
  status?: string;
};

function resolveActor(req: Parameters<typeof getActorInfo>[0], companyId: string): ModelProviderActor {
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

async function getProviderRow(db: Db, id: string) {
  const row = await db
    .select()
    .from(companyModelProviders)
    .where(eq(companyModelProviders.id, id))
    .then((rows) => rows[0] ?? null);
  if (!row) throw notFound("Model provider not found");
  return row;
}

async function clearTrialExhaustedPauseIfNeeded(db: Db, companyId: string): Promise<void> {
  await db
    .update(companies)
    .set({ status: "active", pauseReason: null, pausedAt: null, updatedAt: new Date() })
    .where(and(eq(companies.id, companyId), eq(companies.pauseReason, "trial_exhausted")));
}

async function syncPhantomPolicyBestEffort(
  db: Db,
  companyId: string,
  context: { route: string; providerId?: string },
): Promise<void> {
  try {
    await syncPhantomModelProviderPolicyForCompany(db, companyId);
  } catch (err) {
    // Policy sync is best-effort; connect/disconnect UX must not fail if Phantom is unavailable.
    // Still log so policy drift between Paperclip and Phantom is observable.
    logger.warn(
      { err, companyId, providerId: context.providerId, route: context.route },
      "Phantom model provider policy sync failed",
    );
  }
}

export function modelProviderRoutes(db: Db) {
  const router = Router();
  const service = modelProviderService(db);
  const secrets = secretService(db);

  router.get("/companies/:companyId/model-providers", async (req, res, next) => {
    try {
      const companyId = String(req.params.companyId);
      const actor = resolveActor(req, companyId);
      res.json(await service.list(companyId, actor));
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/companies/:companyId/model-providers",
    validate(connectModelProviderSchema),
    async (req, res, next) => {
      try {
        const companyId = String(req.params.companyId);
        const actor = resolveActor(req, companyId);
        const provider = await service.connect(companyId, req.body, actor);
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "model_provider.connected",
          entityType: "model_provider",
          entityId: provider.id,
          details: { provider: provider.provider },
        });
        await clearTrialExhaustedPauseIfNeeded(db, companyId);
        await syncPhantomPolicyBestEffort(db, companyId, {
          route: "POST /companies/:companyId/model-providers",
          providerId: provider.id,
        });
        res.status(201).json(provider);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    "/model-providers/:id",
    validate(updateModelProviderSchema),
    async (req, res, next) => {
      try {
        const row = await getProviderRow(db, String(req.params.id));
        const actor = resolveActor(req, row.companyId);
        const provider = await service.update(String(req.params.id), req.body, actor);
        await clearTrialExhaustedPauseIfNeeded(db, row.companyId);
        await syncPhantomPolicyBestEffort(db, row.companyId, {
          route: "PATCH /model-providers/:id",
          providerId: row.id,
        });
        res.json(provider);
      } catch (err) {
        next(err);
      }
    },
  );

  // Live "test connection": validate the stored (or a just-typed) key against the vendor.
  router.post("/model-providers/:id/test", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      resolveActor(req, row.companyId);
      const provided = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
      let key = provided;
      if (!key) {
        if (!row.secretId) {
          res.json({ ok: false, message: "No API key is configured for this provider." });
          return;
        }
        key = await secrets.resolveSecretValue(row.companyId, row.secretId, "latest");
      }
      res.json(await testModelProviderKey(row.provider, key));
    } catch (err) {
      next(err);
    }
  });

  router.post("/model-providers/:id/default", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      const actor = resolveActor(req, row.companyId);
      const provider = await service.setDefault(String(req.params.id), actor);
      await syncPhantomPolicyBestEffort(db, row.companyId, {
        route: "POST /model-providers/:id/default",
        providerId: row.id,
      });
      res.json(provider);
    } catch (err) {
      next(err);
    }
  });

  router.post("/model-providers/:id/disconnect", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      const actor = resolveActor(req, row.companyId);
      const provider = await service.disconnect(String(req.params.id), actor);
        await logActivity(db, {
          companyId: row.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "model_provider.disconnected",
          entityType: "model_provider",
          entityId: provider.id,
          details: { provider: provider.provider },
        });
        await syncPhantomPolicyBestEffort(db, row.companyId, {
          route: "POST /model-providers/:id/disconnect",
          providerId: row.id,
        });
        res.json(provider);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
