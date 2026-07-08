import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { qaBoardSessionBridgeRequestSchema } from "@paperclipai/shared";
import { HttpError, forbidden, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { logActivity } from "../services/activity-log.js";
import {
  qaBoardSessionBridgeService,
  type QaBoardSessionBridgeCaller,
} from "../services/qa-board-session-bridge.js";

function resolveBridgeCaller(
  req: Parameters<typeof getActorInfo>[0],
): QaBoardSessionBridgeCaller {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type !== "agent") {
    throw forbidden("Run-scoped agent credential required");
  }
  const companyId = req.actor.companyId;
  if (!companyId) {
    throw unauthorized("Run-scoped agent credential required");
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
    source: req.actor.source === "agent_jwt" ? "agent_jwt" : "agent_key",
    keyScopeKind: req.actor.keyScope?.kind,
  };
}

export function qaBoardSessionBridgeRoutes(db: Db) {
  const router = Router();
  const svc = qaBoardSessionBridgeService(db);

  /**
   * Run-scoped QA bridge: exchange a valid agent run JWT for a short-lived
   * board session token scoped to an allowlisted human member identity.
   */
  router.post(
    "/agents/me/qa-board-session-bridge",
    validate(qaBoardSessionBridgeRequestSchema),
    async (req, res) => {
      const caller = resolveBridgeCaller(req);

      const auditBase = {
        companyId: caller.companyId,
        actorType: "agent" as const,
        actorId: caller.agentId,
        agentId: caller.agentId,
        runId: caller.runId,
        action: "qa_board_session_bridge.issued",
        entityType: "user",
        entityId: req.body.memberUserId as string,
      };

      try {
        const issued = await svc.issueBoardSessionToken(req.body, caller);

        await logActivity(db, {
          ...auditBase,
          details: {
            memberUserId: issued.memberUserId,
            expiresAt: issued.expiresAt,
            outcome: "issued",
            // Never log boardSessionToken material.
          },
        });

        res.json(issued);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (status < 500) {
          await logActivity(db, {
            ...auditBase,
            details: {
              memberUserId: req.body.memberUserId,
              outcome: "denied",
              reason: err instanceof Error ? err.message : "denied",
            },
          }).catch(() => undefined);
        }
        throw err;
      }
    },
  );

  return router;
}
