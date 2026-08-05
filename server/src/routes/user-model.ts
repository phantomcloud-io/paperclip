/**
 * Person-Private user-model approval routes (S4).
 *
 * The subject user reviews what Proxy has noticed about them: approve (keep),
 * edit, dismiss, or remove insights. Doctrine (proxy-mobile
 * docs/PROXY_USER_MODEL.md): activation always requires the subject user's
 * explicit approval; the acting user only ever sees or mutates their OWN
 * rows (userId always comes from the authenticated actor, never from the
 * request); agents can never call these routes, whatever key they hold: an
 * insight is a write into every future prompt, and the approval gate is a
 * human gate.
 *
 * All mutations go through services/user-model.ts (the approval-gate seam).
 * The only direct DB reads here are read-only listings and the
 * expected-company pre-check, both scoped to (companyId, actor userId).
 *
 * Deliberately NO logActivity in this file: the activity feed is
 * company-visible and these rows are Person-Private. Server logs carry
 * opaque ids only (enforced in the service).
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { userModelItems } from "@paperclipai/db";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { assertAuthenticated } from "./authz.js";
import {
  UserModelAuthorizationError,
  UserModelValidationError,
  activateInsight,
  editAndActivateInsight,
  rejectInsight,
  removeInsight,
  type UserModelItemRow,
} from "../services/user-model.js";

/** Doctrine cap: proposals surface one at a time; nobody needs more than a page. */
const PROPOSALS_CAP = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const editSchema = z.object({
  statement: z.string().trim().min(1),
});

/**
 * Plain response shape. Never the internal payload dump: evidence ids,
 * implication, falsifier, approval timestamps and suppression windows stay
 * server-side.
 */
function serializeInsight(row: UserModelItemRow) {
  const payload = row.payload as Record<string, unknown>;
  return {
    id: row.id,
    statement: typeof payload.statement === "string" ? payload.statement : "",
    category: typeof payload.category === "string" ? payload.category : "fact",
    tier: typeof payload.tier === "string" ? payload.tier : "tentative",
    status: row.status,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
  };
}

/**
 * Authenticated USER actor gate + expected-company binding. Agents (and any
 * non-user actor) are rejected outright, including delegated agent calls
 * acting on behalf of the subject; the subject id is always the authenticated
 * actor's userId, never anything from the request body.
 *
 * Deliberately NOT assertCompanyAccess: that helper applies the company
 * write-role gate (viewer membership is read-only for company resources),
 * which is the wrong authority here. These routes touch subject-owned
 * Person-Private rows (doctrine: proxy-mobile docs/PROXY_USER_MODEL.md), so
 * the approval gate belongs to the subject, not to a company role, and the
 * subject's right to remove rows about themselves beats retention hygiene.
 * A viewer-role member must therefore still be able to keep, edit, dismiss,
 * and delete their OWN rows. What this gate requires instead: an
 * authenticated user actor with an ACTIVE membership in the path company,
 * any role. Flagged for founder veto in the PR.
 */
function requireSubjectUser(req: Request, companyId: string): string {
  assertAuthenticated(req);
  if (req.actor.type !== "board") {
    throw forbidden("User authentication required");
  }
  if (!req.actor.userId) {
    throw forbidden("User context required");
  }
  if (req.actor.source !== "local_implicit") {
    const membership = (req.actor.memberships ?? []).find(
      (item) => item.companyId === companyId && item.status === "active",
    );
    if (!membership) {
      throw forbidden("User does not have active company access");
    }
  }
  return req.actor.userId;
}

/** Read-only listing, always scoped to (companyId, subject userId). */
async function listSubjectInsights(
  db: Db,
  companyId: string,
  userId: string,
  status: string,
): Promise<UserModelItemRow[]> {
  return db
    .select()
    .from(userModelItems)
    .where(
      and(
        eq(userModelItems.companyId, companyId),
        eq(userModelItems.userId, userId),
        eq(userModelItems.kind, "insight"),
        eq(userModelItems.status, status),
      ),
    );
}

/**
 * Expected-company binding pre-check (S1 review finding: the service mutates
 * by id without a company binding). The row must exist under the path
 * companyId AND the acting user's own userId; anything else is a plain 404,
 * which also avoids confirming that someone else's row exists.
 */
async function loadSubjectInsight(
  db: Db,
  companyId: string,
  userId: string,
  id: string,
): Promise<UserModelItemRow> {
  if (!UUID_RE.test(id)) {
    throw notFound();
  }
  const rows = await db
    .select()
    .from(userModelItems)
    .where(
      and(
        eq(userModelItems.id, id),
        eq(userModelItems.companyId, companyId),
        eq(userModelItems.userId, userId),
        eq(userModelItems.kind, "insight"),
      ),
    );
  const row = rows[0];
  if (!row) {
    throw notFound();
  }
  return row;
}

/**
 * Map service errors onto HTTP without leaking internals. Service messages
 * name internal functions and statuses for server-side debugging; client
 * bodies get plain language only, with the status code carrying the
 * distinction (404 unknown, 409 wrong state, 400 bad content).
 */
function mapServiceError(error: unknown): unknown {
  if (error instanceof UserModelAuthorizationError) {
    return forbidden("You can only manage items about yourself");
  }
  if (error instanceof UserModelValidationError) {
    if (error.code === "not_found" || error.code === "wrong_kind") {
      return notFound();
    }
    if (error.code === "invalid_status") {
      return conflict("This item is not awaiting a decision");
    }
    return badRequest("This item cannot be saved as written");
  }
  return error;
}

export function userModelRoutes(db: Db) {
  const router = Router();

  router.get("/companies/:companyId/user-model/proposals", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireSubjectUser(req, companyId);
    const rows = await listSubjectInsights(db, companyId, userId, "proposed");
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    res.json(rows.slice(0, PROPOSALS_CAP).map(serializeInsight));
  });

  router.get("/companies/:companyId/user-model/insights", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireSubjectUser(req, companyId);
    const rows = await listSubjectInsights(db, companyId, userId, "active");
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    res.json(rows.map(serializeInsight));
  });

  router.post("/companies/:companyId/user-model/insights/:id/keep", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireSubjectUser(req, companyId);
    const row = await loadSubjectInsight(db, companyId, userId, req.params.id as string);
    try {
      const updated = await activateInsight(db, row.id, userId);
      res.json(serializeInsight(updated));
    } catch (error) {
      throw mapServiceError(error);
    }
  });

  router.post("/companies/:companyId/user-model/insights/:id/edit", async (req, res) => {
    const companyId = req.params.companyId as string;
    // Auth first, body validation second: an unauthenticated or non-user
    // caller gets 401/403, never a 400 that confirms the body contract.
    const userId = requireSubjectUser(req, companyId);
    const body = editSchema.parse(req.body);
    const row = await loadSubjectInsight(db, companyId, userId, req.params.id as string);
    try {
      const revision = await editAndActivateInsight(db, row.id, userId, {
        statement: body.statement,
      });
      res.json(serializeInsight(revision));
    } catch (error) {
      throw mapServiceError(error);
    }
  });

  router.post("/companies/:companyId/user-model/insights/:id/dismiss", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireSubjectUser(req, companyId);
    const row = await loadSubjectInsight(db, companyId, userId, req.params.id as string);
    try {
      const rejected = await rejectInsight(db, row.id, userId);
      res.json(serializeInsight(rejected));
    } catch (error) {
      throw mapServiceError(error);
    }
  });

  router.delete("/companies/:companyId/user-model/insights/:id", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = requireSubjectUser(req, companyId);
    const row = await loadSubjectInsight(db, companyId, userId, req.params.id as string);
    try {
      const removedIds = await removeInsight(db, row.id, userId);
      res.json({ removedIds });
    } catch (error) {
      throw mapServiceError(error);
    }
  });

  return router;
}
