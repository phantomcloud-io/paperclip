import { Router } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyRuntimeProviders } from "@paperclipai/db";
import {
  connectRuntimeProviderSchema,
  updateRuntimeProviderSchema,
} from "@paperclipai/shared";
import { runtimeProviderService, type RuntimeProviderActor } from "../services/runtime-providers.js";
import { syncPhantomRuntimeProviderPolicyForCompany } from "../services/phantom-runtime-provider-policy-sync.js";
import { secretService } from "../services/secrets.js";
import { testRuntimeProviderKey } from "../services/runtime-provider-test.js";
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

function resolveActor(req: Parameters<typeof getActorInfo>[0], companyId: string): RuntimeProviderActor {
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
    .from(companyRuntimeProviders)
    .where(eq(companyRuntimeProviders.id, id))
    .then((rows) => rows[0] ?? null);
  if (!row) throw notFound("Runtime provider not found");
  return row;
}

async function syncPhantomPolicyBestEffort(
  db: Db,
  companyId: string,
  context: { route: string; providerId?: string },
): Promise<void> {
  try {
    await syncPhantomRuntimeProviderPolicyForCompany(db, companyId);
  } catch (err) {
    // Policy sync is best-effort; connect/disconnect UX must not fail if Phantom is unavailable.
    // Still log so policy drift between Paperclip and Phantom is observable.
    logger.warn(
      { err, companyId, providerId: context.providerId, route: context.route },
      "Phantom runtime provider policy sync failed",
    );
  }
}

export function runtimeProviderRoutes(db: Db) {
  const router = Router();
  const service = runtimeProviderService(db);
  const secrets = secretService(db);

  router.get("/companies/:companyId/runtime-providers", async (req, res, next) => {
    try {
      const companyId = String(req.params.companyId);
      const actor = resolveActor(req, companyId);
      res.json(await service.list(companyId, actor));
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/companies/:companyId/runtime-providers",
    validate(connectRuntimeProviderSchema),
    async (req, res, next) => {
      try {
        const companyId = String(req.params.companyId);
        const actor = resolveActor(req, companyId);
        const provider = await service.connect(companyId, req.body, actor);
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          action: "runtime_provider.connected",
          entityType: "runtime_provider",
          entityId: provider.id,
          details: { provider: provider.provider },
        });
        await syncPhantomPolicyBestEffort(db, companyId, {
          route: "POST /companies/:companyId/runtime-providers",
          providerId: provider.id,
        });
        res.status(201).json(provider);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    "/runtime-providers/:id",
    validate(updateRuntimeProviderSchema),
    async (req, res, next) => {
      try {
        const row = await getProviderRow(db, String(req.params.id));
        const actor = resolveActor(req, row.companyId);
        const provider = await service.update(String(req.params.id), req.body, actor);
        await syncPhantomPolicyBestEffort(db, row.companyId, {
          route: "PATCH /runtime-providers/:id",
          providerId: row.id,
        });
        res.json(provider);
      } catch (err) {
        next(err);
      }
    },
  );

  // Live "test connection": validate the stored (or a just-typed) BYOK key against
  // the vendor. Reads the key server-side only; never returns it.
  router.post("/runtime-providers/:id/test", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      resolveActor(req, row.companyId);
      const provided = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
      let key = provided;
      if (!key) {
        if (row.status !== "connected" || !row.secretId) {
          res.json({ ok: false, message: "No API key is configured for this provider." });
          return;
        }
        key = await secrets.resolveSecretValue(row.companyId, row.secretId, "latest");
      }
      res.json(await testRuntimeProviderKey(row.provider, key));
    } catch (err) {
      next(err);
    }
  });

  router.post("/runtime-providers/:id/default", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      const actor = resolveActor(req, row.companyId);
      const provider = await service.setDefault(String(req.params.id), actor);
      await syncPhantomPolicyBestEffort(db, row.companyId, {
        route: "POST /runtime-providers/:id/default",
        providerId: row.id,
      });
      res.json(provider);
    } catch (err) {
      next(err);
    }
  });

  router.post("/runtime-providers/:id/disconnect", async (req, res, next) => {
    try {
      const row = await getProviderRow(db, String(req.params.id));
      const actor = resolveActor(req, row.companyId);
      const provider = await service.disconnect(String(req.params.id), actor);
      await logActivity(db, {
        companyId: row.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        action: "runtime_provider.disconnected",
        entityType: "runtime_provider",
        entityId: provider.id,
        details: { provider: provider.provider },
      });
      await syncPhantomPolicyBestEffort(db, row.companyId, {
        route: "POST /runtime-providers/:id/disconnect",
        providerId: row.id,
      });
      res.json(provider);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
