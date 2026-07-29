import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import {
  createCompanyIntegrationSchema,
  githubInstallCompleteSchema,
  githubManifestCallbackSchema,
  githubManifestStartSchema,
  githubManualConfigureSchema,
  githubPatConfigureSchema,
  googleDriveOAuthCallbackSchema,
  googleDriveOAuthStartSchema,
  issueIntegrationCredentialTokenSchema,
  setAgentIntegrationGrantsSchema,
  updateCompanyIntegrationSchema,
  githubConnectionTestSchema,
  type DeploymentMode,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import {
  companyIntegrationService,
  type CompanyIntegrationActor,
  type CredentialTokenIssueActor,
} from "../services/company-integrations.js";
import { logActivity } from "../services/activity-log.js";
import { HttpError, forbidden, unauthorized } from "../errors.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";
import { logger } from "../middleware/logger.js";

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

/** Read-only integration metadata for board users or run-scoped agents in the same company. */
function resolveReadActor(req: Parameters<typeof getActorInfo>[0], companyId: string): CompanyIntegrationActor {
  assertBoardOrAgent(req);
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

/** Path B token-issue: run-scoped agent credential only (PaperclipCredentialProvider). */
function resolveCredentialTokenActor(
  req: Parameters<typeof getActorInfo>[0],
  companyId: string,
): CredentialTokenIssueActor {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type !== "agent") {
    throw forbidden("Run-scoped agent credential required");
  }
  assertCompanyAccess(req, companyId);
  const info = getActorInfo(req);
  if (!info.agentId) {
    throw unauthorized("Run-scoped agent credential required");
  }
  return {
    agentId: info.agentId,
    companyId,
    runId: info.runId,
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

/** In-app browser GitHub flows lack board cookies; state/code gates the callback instead. */
function resolveActorOrGitHubBrowserFlow(
  req: Parameters<typeof getActorInfo>[0],
  companyId: string,
  state?: string,
): CompanyIntegrationActor {
  if (req.actor.type === "board") {
    return resolveActor(req, companyId);
  }
  if (state?.trim()) {
    return {
      actorType: "user",
      actorId: "github-browser-flow",
      userId: null,
      membershipRole: "owner",
      isLocalImplicit: false,
      isInstanceAdmin: false,
    };
  }
  throw unauthorized();
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderGitHubManifestLaunchHtml(
  githubManifestUrl: string,
  manifest: Record<string, unknown>,
): string {
  const manifestJson = escapeHtmlAttr(JSON.stringify(manifest));
  const action = escapeHtmlAttr(githubManifestUrl);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Connecting GitHub…</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0b0c11; color: #f2f3f8; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    p { opacity: 0.7; font-size: 14px; }
  </style>
</head>
<body>
  <p>Redirecting to GitHub…</p>
  <form id="github-manifest" method="POST" action="${action}">
    <input type="hidden" name="manifest" value="${manifestJson}" />
  </form>
  <script>document.getElementById("github-manifest").submit();</script>
</body>
</html>`;
}

/** Board UI routes are company-prefixed (`/PHA/company/settings/...`). */
async function integrationsSettingsPath(db: Db, companyId: string): Promise<string> {
  const company = await db
    .select({ issuePrefix: companies.issuePrefix })
    .from(companies)
    .where(eq(companies.id, companyId))
    .then((rows) => rows[0] ?? null);
  const prefix = company?.issuePrefix?.trim();
  if (prefix) return `/${prefix}/company/settings/integrations`;
  return "/company/settings/integrations";
}

export function companyIntegrationRoutes(
  db: Db,
  opts: { deploymentMode?: DeploymentMode } = {},
) {
  const router = Router();
  const svc = companyIntegrationService(db, { deploymentMode: opts.deploymentMode });

  /** Public GitHub App webhook ingress (signature verified in service layer). */
  router.post("/integrations/github/webhook", async (req, res) => {
    const rawBody = (req as { rawBody?: Buffer }).rawBody;
    if (!rawBody || rawBody.length === 0) {
      res.status(400).json({ error: "Missing webhook body" });
      return;
    }

    try {
      const result = await svc.handleGitHubWebhook({
        hubSignatureHeader: req.header("x-hub-signature-256") ?? null,
        githubEvent: req.header("x-github-event") ?? null,
        deliveryId: req.header("x-github-delivery") ?? null,
        rawBody,
      });

      logger.info(
        {
          event: result.event,
          action: result.action ?? null,
          integrationId: result.integrationId,
          companyId: result.companyId,
          deliveryId: result.deliveryId ?? null,
        },
        "Processed GitHub integration webhook",
      );

      await logActivity(db, {
        companyId: result.companyId,
        actorType: "system",
        actorId: "github_webhook",
        action: "company_integration.github_webhook_received",
        entityType: "company_integration",
        entityId: result.integrationId,
        details: {
          event: result.event,
          action: result.action ?? null,
          deliveryId: result.deliveryId ?? null,
        },
      });

      res.status(200).json(result);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        logger.warn(
          {
            githubEvent: req.header("x-github-event") ?? null,
            deliveryId: req.header("x-github-delivery") ?? null,
          },
          "Rejected GitHub integration webhook",
        );
      }
      throw err;
    }
  });

  router.get("/companies/:companyId/integrations", async (req, res) => {
    const companyId = req.params.companyId as string;
    resolveReadActor(req, companyId);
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

  /** Auto-submit manifest form for mobile / in-app browsers (no session cookie). */
  router.get("/companies/:companyId/integrations/github/manifest/launch", async (req, res) => {
    const companyId = req.params.companyId as string;
    const state = String(req.query.state ?? "").trim();
    if (!state) {
      res.status(400).send("Missing state");
      return;
    }
    try {
      const launch = await svc.getGitHubManifestLaunch(
        companyId,
        state,
        resolveRequestPublicBaseUrl(req),
      );
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(renderGitHubManifestLaunchHtml(launch.githubManifestUrl, launch.manifest));
    } catch (err) {
      const message = err instanceof HttpError ? err.message : "Failed to launch GitHub manifest";
      res.status(err instanceof HttpError ? err.status : 500).send(message);
    }
  });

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

    const actor = resolveActorOrGitHubBrowserFlow(req, companyId, parsed.data.state);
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

    const actor = resolveActorOrGitHubBrowserFlow(req, companyId, parsed.data.state);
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

    const config = (result.integration.config ?? {}) as { returnUrl?: string };
    const returnUrl = config.returnUrl?.trim();
    if (returnUrl) {
      res.redirect(302, returnUrl);
      return;
    }

    const settingsPath = await integrationsSettingsPath(db, companyId);
    res.redirect(302, `${settingsPath}?github=connected`);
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

  router.post(
    "/companies/:companyId/integrations/github/pat",
    validate(githubPatConfigureSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.configureGitHubPat(companyId, req.body, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_pat_configured",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "github",
          flow: "pat",
          status: result.integration.status,
          hasSecretId: Boolean(result.integration.secretId),
        },
      });

      res.status(201).json(result);
    },
  );

  router.post(
    "/companies/:companyId/integrations/github/test",
    validate(githubConnectionTestSchema),
    async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = resolveActor(req, companyId);
    res.json(await svc.testGitHubConnection(companyId, actor, req.body));
    },
  );

  router.post(
    "/companies/:companyId/integrations/:integrationId/github/sync-actions-permissions",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.syncGitHubAppActionsPermissions(companyId, integrationId, actor);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.github_actions_permissions_synced",
        entityType: "company_integration",
        entityId: integrationId,
        details: {
          ok: result.ok,
          requiresInstallationApproval: result.requiresInstallationApproval,
          previousActionsPermission: result.previousPermissions.actions ?? null,
          actionsPermission: result.permissions.actions ?? null,
          error: result.error ?? null,
        },
      });

      res.json(result);
    },
  );

  router.post(
    "/companies/:companyId/integrations/google/oauth/start",
    validate(googleDriveOAuthStartSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.startGoogleDriveOAuth(
        companyId,
        req.body,
        actor,
        resolveRequestPublicBaseUrl(req),
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.google_drive_oauth_started",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "google",
          phase: "awaiting_oauth_callback",
          driveAccess: req.body.driveAccess ?? "read",
          hasRootFolderId: Boolean(req.body.rootFolderId),
        },
      });

      res.status(201).json(result);
    },
  );

  router.post(
    "/companies/:companyId/integrations/google/oauth/callback",
    validate(googleDriveOAuthCallbackSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const actor = resolveActor(req, companyId);
      const result = await svc.completeGoogleDriveOAuthCallback(
        companyId,
        req.body,
        actor,
        resolveRequestPublicBaseUrl(req),
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: actor.actorId,
        action: "company_integration.google_drive_oauth_completed",
        entityType: "company_integration",
        entityId: result.integration.id,
        details: {
          provider: "google",
          status: result.integration.status,
          connectedEmail: (result.integration.config as { connectedEmail?: string }).connectedEmail ?? null,
          driveAccess: (result.integration.config as { driveAccess?: string }).driveAccess ?? null,
        },
      });

      res.json(result);
    },
  );

  /** Browser redirect from Google OAuth consent screen. */
  router.get("/companies/:companyId/integrations/google/oauth/callback", async (req, res) => {
    const companyId = req.params.companyId as string;
    const actor = resolveActor(req, companyId);
    const code = String(req.query.code ?? "");
    const state = String(req.query.state ?? "");
    const parsed = googleDriveOAuthCallbackSchema.safeParse({ code, state });
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid Google OAuth callback parameters" });
      return;
    }

    if (req.query.error) {
      const settingsPath = await integrationsSettingsPath(db, companyId);
      res.redirect(
        302,
        `${settingsPath}?google=error&reason=${encodeURIComponent(String(req.query.error))}`,
      );
      return;
    }

    const result = await svc.completeGoogleDriveOAuthCallback(
      companyId,
      parsed.data,
      actor,
      resolveRequestPublicBaseUrl(req),
    );

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: actor.actorId,
      action: "company_integration.google_drive_oauth_completed",
      entityType: "company_integration",
      entityId: result.integration.id,
      details: {
        provider: "google",
        status: result.integration.status,
        via: "oauth_redirect",
      },
    });

    const settingsPath = await integrationsSettingsPath(db, companyId);
    res.redirect(302, `${settingsPath}?google=connected`);
  });

  router.get("/companies/:companyId/integrations/:integrationId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const integrationId = req.params.integrationId as string;
    resolveReadActor(req, companyId);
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

  /**
   * Path B token-issue (run-scoped agent only).
   * Phantom PaperclipCredentialProvider is the intended caller.
   * Audit logs never include token material.
   */
  router.post(
    "/companies/:companyId/integrations/:integrationId/credentials/token",
    validate(issueIntegrationCredentialTokenSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const integrationId = req.params.integrationId as string;
      const caller = resolveCredentialTokenActor(req, companyId);

      const auditBase = {
        companyId,
        actorType: "agent" as const,
        actorId: caller.agentId,
        agentId: caller.agentId,
        runId: caller.runId,
        action: "company_integration.credential_token_issued",
        entityType: "company_integration",
        entityId: integrationId,
      };

      try {
        const issued = await svc.issueCredentialToken(companyId, integrationId, req.body, caller);

        await logActivity(db, {
          ...auditBase,
          details: {
            purpose: req.body.purpose,
            requestedAccess: req.body.requestedAccess ?? "read",
            outcome: "issued",
            scopes: issued.scopes,
            provider: issued.provider,
            integrationId: issued.integrationId,
            externalRef: issued.externalRef,
            expiresAt: issued.expiresAt,
            tokenType: issued.tokenType,
            // Never log token / PEM / client_secret.
          },
        });

        res.json(issued);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : "Token issue failed";
        await logActivity(db, {
          ...auditBase,
          action: "company_integration.credential_token_denied",
          details: {
            purpose: req.body.purpose,
            requestedAccess: req.body.requestedAccess ?? "read",
            outcome: "denied",
            status,
            reason: message,
          },
        });
        throw err;
      }
    },
  );

  return router;
}
