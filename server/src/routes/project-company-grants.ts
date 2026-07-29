/**
 * HTTP surface for project–company grants (Shared Projects Phase 1 writes).
 * Never company_join.
 */

import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { logActivity } from "../services/index.js";
import { conferenceRoomService } from "../services/conference-rooms.js";
import { projectCompanyGrantService } from "../services/project-company-grants.js";
import { assertCanCreateSharedProject } from "../services/proxy-collaboration-gate.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { createCompanySearchRateLimiter, type CompanySearchRateLimiter } from "../services/company-search-rate-limit.js";

/**
 * Exact-email lookup is a PII oracle (200 + name/userId/companyId on a hit,
 * 404 on a miss) reachable by any authenticated board user in any company,
 * same shape as company-search's existing rate-limited surface -- reuse
 * that limiter rather than leaving this one unthrottled.
 */
const defaultProxyUserLookupRateLimiter = createCompanySearchRateLimiter();

export function projectCompanyGrantRoutes(
  db: Db,
  opts: { proxyUserLookupRateLimiter?: CompanySearchRateLimiter } = {},
) {
  const router = Router();
  const svc = projectCompanyGrantService(db);
  const roomsSvc = conferenceRoomService(db);
  const proxyUserLookupRateLimiter = opts.proxyUserLookupRateLimiter ?? defaultProxyUserLookupRateLimiter;

  /**
   * membershipRole must be scoped to `companyId` specifically, not just any
   * active membership: a board user can belong to more than one company,
   * and conference-rooms.ts's resolveActorCompanyMembershipRole prefers a
   * passed-in membershipRole over a fresh per-company DB lookup -- an
   * unscoped pick here would risk leaking an unrelated company's role into
   * an access decision about a room in a different company.
   */
  function roomActor(req: Request, userId: string | null, companyId: string) {
    const actor = getActorInfo(req);
    const memberships = req.actor.type === "board" ? (req.actor.memberships ?? []) : [];
    const membership = memberships.find((item) => item.status === "active" && item.companyId === companyId) ?? null;
    return {
      actorType: "user" as const,
      actorId: actor.actorId,
      userId,
      membershipRole: membership?.membershipRole ?? null,
      isLocalImplicit: req.actor.type === "board" && req.actor.source === "local_implicit",
    };
  }

  async function ensureSharedProjectRoom(req: Request, projectId: string, userId: string | null, companyId: string) {
    await roomsSvc.ensureProjectRoom(projectId, roomActor(req, userId, companyId));
  }

  function actorUserId(req: Request): string | null {
    if (req.actor.type === "board" && typeof req.actor.userId === "string") {
      return req.actor.userId;
    }
    return null;
  }

  /**
   * `companyId` is passed in explicitly (rather than derived generically)
   * so the local_implicit case below can report membership in the one
   * company already established as authorized by assertCompanyAccess just
   * before this is called -- local_implicit's actor object never carries a
   * companyIds array (see middleware/auth.ts), so `.includes(companyId)`
   * would otherwise always fail and this redundant service-level check
   * would undo the route-level bypass assertCompanyAccess already grants
   * local_implicit (the same one authorization.ts grants it for reads).
   */
  function actorCompanyIds(req: Request, companyId: string): string[] {
    if (req.actor.type === "board" && req.actor.source === "local_implicit") return [companyId];
    if (req.actor.type === "board") return req.actor.companyIds ?? [];
    if (req.actor.type === "agent" && req.actor.companyId) return [req.actor.companyId];
    return [];
  }

  /** List grants on a project — owner company or active grant holder. */
  router.get("/projects/:projectId/grants", async (req, res) => {
    assertBoard(req);
    const projectId = req.params.projectId as string;
    const project = await svc.getProjectOrThrow(projectId);
    try {
      assertCompanyAccess(req, project.companyId);
    } catch (err) {
      // Collaborator with a grant may list grants on this project only.
      const userId = actorUserId(req);
      if (!userId) throw err;
      const grants = await svc.listForProject(projectId);
      const mine = grants.find((g) => g.userId === userId && g.status === "active");
      if (!mine) throw err;
      res.json(grants);
      return;
    }
    res.json(await svc.listForProject(projectId));
  });

  /**
   * Invite an existing Proxy user (their personal company) onto a project.
   * Body: { userId, companyId, status?: "active"|"pending" }
   * Owner-company only. Defaults to active (Connections / share pick).
   */
  router.post("/projects/:projectId/grants", async (req, res) => {
    assertBoard(req);
    const projectId = req.params.projectId as string;
    const project = await svc.getProjectOrThrow(projectId);
    assertCompanyAccess(req, project.companyId);
    // Phase 4: create-share requires Collaboration (trial/basic/power/exempt).
    // Accept stays ungated — Personal may join invites.
    await assertCanCreateSharedProject(db, project.companyId);

    const body = req.body ?? {};
    const userId = typeof body.userId === "string" ? body.userId.trim() : "";
    const companyId = typeof body.companyId === "string" ? body.companyId.trim() : "";
    if (!userId || !companyId) {
      throw badRequest("userId and companyId are required");
    }
    // Omitted -> default "active" (Connections/share-pick UX). Present but
    // invalid must reject, not silently upgrade to the more-privileged
    // "active" state -- a typo or bad client value must never grant
    // instant, no-consent access.
    let status: "pending" | "active" = "active";
    if (body.status !== undefined) {
      if (body.status !== "pending" && body.status !== "active") {
        throw badRequest("status must be 'pending' or 'active'");
      }
      status = body.status;
    }

    const grant = await svc.invite({
      projectId,
      userId,
      grantedToCompanyId: companyId,
      invitedByUserId: actorUserId(req),
      status,
    });

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project_company_grant.invited",
      entityType: "project",
      entityId: projectId,
      details: {
        grantId: grant.id,
        grantedToCompanyId: grant.grantedToCompanyId,
        userId: grant.userId,
        status: grant.status,
      },
    });

    if (grant.status === "active") {
      await ensureSharedProjectRoom(req, projectId, actorUserId(req), project.companyId);
    }

    res.status(201).json(grant);
  });

  router.post("/project-company-grants/:grantId/accept", async (req, res) => {
    assertBoard(req);
    const userId = actorUserId(req);
    if (!userId) throw badRequest("Board user required");
    const grant = await svc.accept({
      grantId: req.params.grantId as string,
      actorUserId: userId,
    });

    const project = await svc.getProjectOrThrow(grant.projectId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project_company_grant.accepted",
      entityType: "project",
      entityId: grant.projectId,
      details: { grantId: grant.id, grantedToCompanyId: grant.grantedToCompanyId },
    });

    await ensureSharedProjectRoom(req, grant.projectId, userId, grant.grantedToCompanyId);

    res.json(grant);
  });

  router.post("/project-company-grants/:grantId/revoke", async (req, res) => {
    assertBoard(req);
    const grantId = req.params.grantId as string;
    const existing = await svc.getGrantOrThrow(grantId);
    const project = await svc.getProjectOrThrow(existing.projectId);
    assertCompanyAccess(req, project.companyId);

    const grant = await svc.revoke({
      grantId,
      actorCompanyIds: actorCompanyIds(req, project.companyId),
    });

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project_company_grant.revoked",
      entityType: "project",
      entityId: grant.projectId,
      details: { grantId: grant.id, grantedToCompanyId: grant.grantedToCompanyId },
    });

    res.json(grant);
  });

  router.post("/project-company-grants/:grantId/leave", async (req, res) => {
    assertBoard(req);
    const userId = actorUserId(req);
    if (!userId) throw badRequest("Board user required");
    const grant = await svc.leave({
      grantId: req.params.grantId as string,
      actorUserId: userId,
    });

    const project = await svc.getProjectOrThrow(grant.projectId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: project.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "project_company_grant.left",
      entityType: "project",
      entityId: grant.projectId,
      details: { grantId: grant.id, grantedToCompanyId: grant.grantedToCompanyId },
    });

    res.json(grant);
  });

  /** Connections = distinct counterparties from grants (no social-graph table). */
  router.get("/companies/:companyId/project-connections", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const connections = await svc.listConnections(companyId, actorUserId(req));
    res.json(connections);
  });

  /**
   * Exact-email lookup for first invite (not a browse-all directory).
   * Any authenticated board user with a company may look up.
   */
  router.get("/companies/:companyId/proxy-user-lookup", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const rateLimit = proxyUserLookupRateLimiter.consume({
      companyId,
      actorType: req.actor.type === "agent" ? "agent" : "board",
      actorId: (req.actor.type === "agent" ? req.actor.agentId ?? req.actor.keyId : req.actor.userId) ?? req.actor.source ?? "board",
    });
    res.setHeader("X-RateLimit-Limit", String(rateLimit.limit));
    res.setHeader("X-RateLimit-Remaining", String(rateLimit.remaining));
    if (!rateLimit.allowed) {
      res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
      res.status(429).json({ error: "Lookup rate limit exceeded", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }

    const email = typeof req.query.email === "string" ? req.query.email : "";
    const hit = await svc.lookupByEmail(email);
    if (!hit) {
      res.status(404).json({ error: "No Proxy user found for that email" });
      return;
    }
    if (hit.companyId === companyId) {
      res.status(400).json({ error: "That person is already in this company" });
      return;
    }
    res.json(hit);
  });

  return router;
}
