import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createCompanyIntegrationSchema,
  githubInstallCompleteSchema,
  githubManifestCallbackSchema,
  githubManifestStartSchema,
  githubManualConfigureSchema,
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

function resolveRequestPublicBaseUrl(req: Request): string | undefined {
  // Hosted: explicit public URL wins (must be reachable by the browser after GitHub redirects).
  const fromEnv = process.env.PAPERCLIP_PUBLIC_URL?.trim();
  if (fromEnv) return fromEnv;
  // Local vite-dev / paperclipai run: derive from the request Host (localhost:3100).
  const proto = req.get("x-forwarded-proto")?.split(",")[0]?.trim() || req.protocol || "http";
  const host = req.get("x-forwarded-host")?.split(",")[0]?.trim() || req.get("host");
  if (!host) return undefined;
  return `${proto}://${host}`;
}

function integrationsSettingsPath(): string {
  return "/company/settings/integrations";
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

  // GitHub connect routes must be registered before `/:integrationId` so "github" is not captured.
  router.post(
    "/companies/:companyId/integrations/github/manifest/start",
    validate(githubManifestStartSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.startGitHubManifest(
        companyId,
        req.body,
        actor,
        resolveRequestPublicBaseUrl(req),
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_manifest_started",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "github",
          flow: "manifest",
          phase: "awaiting_manifest_callback",
          orgLogin: req.body.orgLogin ?? null,
        },
      });

      res.status(201).json(result);
    },
  );

  router.post(
    "/companies/:companyId/integrations/github/manifest/callback",
    validate(githubManifestCallbackSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.completeGitHubManifestCallback(companyId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_manifest_converted",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "github",
          flow: "manifest",
          phase: "awaiting_install",
          hasSecretId: Boolean(result.integration.secretId),
          hasInstallUrl: Boolean(result.installUrl),
        },
      });

      res.json(result);
    },
  );

  /** Browser redirect from GitHub after manifest confirmation. */
  router.get("/companies/:companyId/integrations/github/manifest/callback", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = resolveActor(req, companyId);
    // GitHub appends ?code=&state= to redirect_url (no integrationId — manifest forbids query params there).
    const integrationId =
      req.query.integrationId != null && String(req.query.integrationId).trim()
        ? String(req.query.integrationId)
        : undefined;
    const code = String(req.query.code ?? "");
    const state = req.query.state != null ? String(req.query.state) : undefined;
    const parsed = githubManifestCallbackSchema.safeParse({ integrationId, code, state });
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid GitHub manifest callback parameters" });
      return;
    }

    const result = await svc.completeGitHubManifestCallback(companyId, parsed.data, actor);

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: actor.actorId,
      action: "company_integration.github_manifest_converted",
      entityType: "company_integration",
      entityId: result.integration.id,
      details: {
        provider: "github",
        flow: "manifest",
        phase: "awaiting_install",
        hasSecretId: Boolean(result.integration.secretId),
        via: "redirect",
      },
    });

    res.redirect(302, result.installUrl);
  });

  router.post(
    "/companies/:companyId/integrations/github/install/complete",
    validate(githubInstallCompleteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.completeGitHubInstall(companyId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_install_completed",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "github",
          status: result.integration.status,
          hasExternalRef: Boolean(result.integration.externalRef),
          repoCount: Array.isArray((result.integration.config as { repos?: unknown }).repos)
            ? (result.integration.config as { repos: unknown[] }).repos.length
            : 0,
        },
      });

      res.json(result);
    },
  );

  /** Browser redirect from GitHub after install-on-repos (setup_url). */
  router.get("/companies/:companyId/integrations/github/setup", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = resolveActor(req, companyId);
    // setup_url is query-free; GitHub appends installation_id (and state if we passed it on install URL).
    const integrationId =
      req.query.integrationId != null && String(req.query.integrationId).trim()
        ? String(req.query.integrationId)
        : undefined;
    const installationId = String(req.query.installation_id ?? "");
    const state = req.query.state != null ? String(req.query.state) : undefined;
    const parsed = githubInstallCompleteSchema.safeParse({
      integrationId,
      installationId,
      state,
      repos: [],
    });
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid GitHub setup callback parameters" });
      return;
    }

    const result = await svc.completeGitHubInstall(companyId, parsed.data, actor);

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: actor.actorId,
      action: "company_integration.github_install_completed",
      entityType: "company_integration",
      entityId: result.integration.id,
      details: {
        provider: "github",
        status: result.integration.status,
        hasExternalRef: Boolean(result.integration.externalRef),
        via: "setup_redirect",
      },
    });

    res.redirect(302, `${integrationsSettingsPath()}?github=connected`);
  });

  router.post(
    "/companies/:companyId/integrations/github/manual",
    validate(githubManualConfigureSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.configureGitHubManual(companyId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_manual_configured",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "github",
          flow: "manual",
          status: result.integration.status,
          hasSecretId: Boolean(result.integration.secretId),
          hasExternalRef: Boolean(result.integration.externalRef),
          repoCount: Array.isArray((result.integration.config as { repos?: unknown }).repos)
            ? (result.integration.config as { repos: unknown[] }).repos.length
            : 0,
        },
      });

      res.status(201).json(result);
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
