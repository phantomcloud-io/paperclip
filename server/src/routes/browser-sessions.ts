/**
 * Browser session grant-store — Proxy Connected Accounts / Access Browser V1.
 */

import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest, HttpError } from "../errors.js";
import { logActivity } from "../services/index.js";
import { browserSessionService } from "../services/browser-sessions.js";
import { browserSessionViewerService } from "../services/browser-session-viewer.js";
import { attemptPhantomBrowserProfileRevoke } from "../services/phantom-browser-profile-revoke.js";
import { attemptPhantomBrowserProfilePark } from "../services/phantom-browser-profile-park.js";
import { attemptPhantomLiveSessionsList } from "../services/phantom-browser-live-sessions.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

export function browserSessionRoutes(db: Db) {
  const router = Router();
  const svc = browserSessionService(db);
  const viewerSvc = browserSessionViewerService(db);

  function actorUserId(req: Request): string | null {
    if (req.actor.type === "board" && typeof req.actor.userId === "string") {
      return req.actor.userId;
    }
    return null;
  }

  /** List active/revoking sessions for a company — membership required. */
  router.get("/browser-sessions", async (req, res) => {
    assertBoard(req);
    const companyId =
      typeof req.query.companyId === "string" ? req.query.companyId.trim() : "";
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccess(req, companyId);

    const profileId =
      typeof req.query.profileId === "string" ? req.query.profileId.trim() : undefined;
    const host = typeof req.query.host === "string" ? req.query.host.trim() : undefined;
    const siteLabel =
      typeof req.query.siteLabel === "string" ? req.query.siteLabel.trim() : undefined;
    const siteBindingId =
      typeof req.query.siteBindingId === "string" ? req.query.siteBindingId.trim() : undefined;

    if (profileId || host || siteLabel || siteBindingId) {
      const hit = await svc.findBySite({
        companyId,
        profileId,
        host,
        siteLabel,
        siteBindingIds: siteBindingId ? [siteBindingId] : undefined,
      });
      res.json(hit ? [hit] : []);
      return;
    }

    res.json(await svc.listForCompany(companyId));
  });

  /**
   * Nest LiveSessionSummary inventory (Option 2 Live Sessions).
   * Application JWT mint stays server-side; Proxy never holds applicationClientSecret
   * and never dials supervisor. Register before /:sessionId to avoid path shadowing.
   */
  router.get("/browser-sessions/live", async (req, res) => {
    assertBoard(req);
    const companyId =
      typeof req.query.companyId === "string" ? req.query.companyId.trim() : "";
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccess(req, companyId);

    const profileId =
      typeof req.query.profileId === "string" ? req.query.profileId.trim() : undefined;
    const siteBindingId =
      typeof req.query.siteBindingId === "string" ? req.query.siteBindingId.trim() : undefined;

    const result = await attemptPhantomLiveSessionsList({
      db,
      profileId: profileId || undefined,
      siteBindingId: siteBindingId || undefined,
    });
    if (!result.ok && result.reason === "phantom_not_configured") {
      res.json({
        status: "skipped",
        reason: "phantom_not_configured",
        sessions: [],
        listedAt: new Date().toISOString(),
      });
      return;
    }
    if (!result.ok) {
      throw new HttpError(
        result.status && result.status >= 400 && result.status < 600 ? result.status : 502,
        result.detail ?? "Control-plane live sessions inventory failed",
      );
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      status: "ok",
      sessions: result.sessions,
      listedAt: result.listedAt,
    });
  });

  /**
   * Paperclip-origin stream probe (non-WS). Upgrade handler dials Nest byte-relay.
   * Register before /:sessionId to avoid path shadowing.
   */
  router.get("/browser-sessions/viewer/:relayToken/stream", async (req, res) => {
    assertBoard(req);
    const relayToken = req.params.relayToken as string;
    const { status, body } = await viewerSvc.viewerStreamHttpProbe(relayToken, "stream");
    if (status === 426) {
      res.setHeader("Connection", "Upgrade");
      res.setHeader("Upgrade", "websocket");
      res.setHeader("Cache-Control", "no-store");
    }
    res.status(status).json(body);
  });

  /** Steel cast hop (D2) — same custody as stream; mutual exclusion at supervisor. */
  router.get("/browser-sessions/viewer/:relayToken/cast", async (req, res) => {
    assertBoard(req);
    const relayToken = req.params.relayToken as string;
    const { status, body } = await viewerSvc.viewerStreamHttpProbe(relayToken, "cast");
    if (status === 426) {
      res.setHeader("Connection", "Upgrade");
      res.setHeader("Upgrade", "websocket");
      res.setHeader("Cache-Control", "no-store");
    }
    res.status(status).json(body);
  });

  router.get("/browser-sessions/:sessionId", async (req, res) => {
    assertBoard(req);
    const row = await svc.getOrThrow(req.params.sessionId as string);
    assertCompanyAccess(req, row.companyId);
    if (row.status === "revoked") {
      res.status(404).json({ error: "Browser session not found" });
      return;
    }
    res.json(svc.toDto(row));
  });

  /**
   * Board-only Connected Accounts upsert (after human Access Browser sign-in).
   * WHY: Agents must NOT spend a HydrationGrant here — Nest run-task admit
   * spends + hydrates; agents then call browser_navigate_read_title on
   * tool:phantom.browser. assertBoard rejects agent JWTs (403 Board access).
   */
  router.post("/browser-sessions", async (req, res) => {
    assertBoard(req);
    const body = req.body ?? {};
    const companyId = typeof body.companyId === "string" ? body.companyId.trim() : "";
    const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
    const siteLabel = typeof body.siteLabel === "string" ? body.siteLabel.trim() : "";
    const host = typeof body.host === "string" ? body.host.trim() : "";
    const siteBindingIds = Array.isArray(body.siteBindingIds)
      ? body.siteBindingIds.filter((s: unknown) => typeof s === "string")
      : [];
    if (!companyId || !profileId || !siteLabel || !host || siteBindingIds.length === 0) {
      throw badRequest("companyId, profileId, siteLabel, host, and siteBindingIds are required");
    }
    assertCompanyAccess(req, companyId);

    const userId = actorUserId(req);
    if (!userId) throw badRequest("Board user required");

    const session = await svc.upsert({
      id: typeof body.id === "string" ? body.id.trim() : undefined,
      companyId,
      userId,
      profileId,
      siteBindingIds,
      siteLabel,
      host,
      contextLabel: typeof body.contextLabel === "string" ? body.contextLabel.trim() : null,
      expiresAt:
        typeof body.expiresAt === "string" && body.expiresAt.trim()
          ? new Date(body.expiresAt)
          : undefined,
    });

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "browser_session.upserted",
      entityType: "browser_session",
      entityId: session.id,
      details: { siteLabel: session.siteLabel, host: session.host, profileId: session.profileId },
    });

    res.status(201).json(session);
  });

  router.post("/browser-sessions/:sessionId/revoke", async (req, res) => {
    assertBoard(req);
    const existing = await svc.getOrThrow(req.params.sessionId as string);
    assertCompanyAccess(req, existing.companyId);

    const session = await svc.revokeSession({
      sessionId: existing.id,
      companyId: existing.companyId,
    });

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "browser_session.revoked",
      entityType: "browser_session",
      entityId: session.id,
      details: { siteLabel: session.siteLabel, host: session.host },
    });

    res.json(session);
  });

  /**
   * Mint Access Browser viewer — Phantom gateway server-side; returns Paperclip-origin
   * streamUrl or null with an honest reason when pixels are not ready yet.
   */
  router.post("/browser-sessions/:sessionId/viewer", async (req, res) => {
    assertBoard(req);
    const body = req.body ?? {};
    const companyId = typeof body.companyId === "string" ? body.companyId.trim() : "";
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccess(req, companyId);

    const sessionId = req.params.sessionId as string;
    const publicBaseUrl =
      typeof body.publicBaseUrl === "string" ? body.publicBaseUrl.trim() : undefined;
    const startUrl =
      typeof body.startUrl === "string" ? body.startUrl.trim() : undefined;
    const viewport =
      body.viewport && typeof body.viewport === "object" && !Array.isArray(body.viewport)
        ? body.viewport
        : undefined;

    const result = await viewerSvc.mintViewer({
      sessionId,
      companyId,
      publicBaseUrl,
      startUrl,
      viewport,
    });
    res.json(result);
  });

  router.post("/browser-sessions/revoke-profile", async (req, res) => {
    assertBoard(req);
    const body = req.body ?? {};
    const companyId = typeof body.companyId === "string" ? body.companyId.trim() : "";
    const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
    if (!companyId || !profileId) throw badRequest("companyId and profileId are required");
    assertCompanyAccess(req, companyId);

    const result = await svc.revokeProfile({ companyId, profileId });

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "browser_session.profile_revoked",
      entityType: "browser_session",
      entityId: profileId,
      details: { profileId, revokedCount: result.revokedCount },
    });

    res.json(result);
  });

  /**
   * Nest park-after-login for Access Browser Continue.
   * Bind like nest-profile-revoke: sessionId → grant-store row →
   * assertCompanyAccess(row.companyId) → Nest park row.profileId (never client profileId).
   * Application JWT mint stays server-side; skipped when Phantom not configured; fail closed.
   * ≠ revoke · ≠ readyForRealSite.
   */
  router.post("/browser-sessions/nest-profile-park", async (req, res) => {
    assertBoard(req);
    const body = req.body ?? {};
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId) throw badRequest("sessionId is required");

    const row = await svc.getOrThrow(sessionId);
    assertCompanyAccess(req, row.companyId);
    if (row.status === "revoked") {
      res.status(404).json({ error: "Browser session not found" });
      return;
    }

    const profileId = row.profileId;
    const companyId = row.companyId;

    const result = await attemptPhantomBrowserProfilePark({ db, profileId });
    if (!result.ok && result.reason === "phantom_not_configured") {
      res.json({ status: "skipped", reason: "phantom_not_configured", profileId });
      return;
    }
    if (!result.ok) {
      throw new HttpError(
        result.status && result.status >= 400 && result.status < 600 ? result.status : 502,
        result.detail ?? "Control-plane profile park failed",
      );
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "browser_session.nest_profile_parked",
      entityType: "browser_session",
      entityId: result.profileId,
      details: {
        sessionId: row.id,
        profileId: result.profileId,
        parked: result.parked,
        persistenceMode: result.persistenceMode ?? null,
        generationId: result.generationId ?? null,
        supervisorSessionStopped: result.supervisorSessionStopped,
      },
    });

    res.json({
      status: "parked",
      sessionId: row.id,
      profileId: result.profileId,
      customerId: result.customerId,
      parked: result.parked,
      supervisorSessionStopped: result.supervisorSessionStopped,
      supervisorStopNotNeeded: result.supervisorStopNotNeeded,
      ...(result.persistenceMode ? { persistenceMode: result.persistenceMode } : {}),
      ...(result.generationId ? { generationId: result.generationId } : {}),
      ...(result.blobStorageTargetId != null
        ? { blobStorageTargetId: result.blobStorageTargetId }
        : {}),
    });
  });

  /**
   * Nest Lane D profile revoke (SEC-DEC-703 first slice) for Proxy Mobile.
   * Bind target like Access Browser viewer mint: sessionId → grant-store row →
   * assertCompanyAccess(row.companyId) → Nest revoke row.profileId (never client profileId).
   * Application JWT mint stays server-side; skipped when Phantom not configured; fail closed.
   */
  router.post("/browser-sessions/nest-profile-revoke", async (req, res) => {
    assertBoard(req);
    const body = req.body ?? {};
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId) throw badRequest("sessionId is required");

    const row = await svc.getOrThrow(sessionId);
    assertCompanyAccess(req, row.companyId);
    if (row.status === "revoked") {
      res.status(404).json({ error: "Browser session not found" });
      return;
    }

    const profileId = row.profileId;
    const companyId = row.companyId;

    const result = await attemptPhantomBrowserProfileRevoke({ db, profileId });
    if (!result.ok && result.reason === "phantom_not_configured") {
      res.json({ status: "skipped", reason: "phantom_not_configured", profileId });
      return;
    }
    if (!result.ok) {
      throw new HttpError(
        result.status && result.status >= 400 && result.status < 600 ? result.status : 502,
        result.detail ?? "Control-plane profile revoke failed",
      );
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "browser_session.nest_profile_revoked",
      entityType: "browser_session",
      entityId: result.profileId,
      details: {
        sessionId: row.id,
        profileId: result.profileId,
        blobDeleted: result.blobDeleted ?? null,
        supervisorSessionStopped: result.supervisorSessionStopped,
      },
    });

    res.json({
      status: "revoked",
      sessionId: row.id,
      profileId: result.profileId,
      customerId: result.customerId,
      revoked: true as const,
      hadLatestIndex: result.hadLatestIndex,
      blobDeleted: result.blobDeleted,
      materialsCleared: result.materialsCleared,
      viewerGrantsInvalidated: result.viewerGrantsInvalidated,
      supervisorSessionStopped: result.supervisorSessionStopped,
      ...(result.result ? { result: result.result } : {}),
    });
  });

  return router;
}
